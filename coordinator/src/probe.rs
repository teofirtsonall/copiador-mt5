//! Prueba de transporte: ida y vuelta con el EA, incluida la escritura en disco.
//!
//! Solo intercambia `ping N` y `pong N`. No existe ningún mensaje de órdenes.

use std::error::Error;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpStream;
use std::path::Path;
use std::thread::sleep;
use std::time::{Duration, Instant};

use rusqlite::Connection;

pub type Result<T> = std::result::Result<T, Box<dyn Error>>;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Percentiles {
    pub p50: Duration,
    pub p95: Duration,
    pub max: Duration,
}

#[derive(Debug)]
pub struct Report {
    pub messages: u32,
    /// Escritura en disco + envío + respuesta del EA.
    pub round_trip: Percentiles,
    /// Solo la escritura en disco.
    pub disk: Percentiles,
}

pub fn run(stream: TcpStream, db: &Path, messages: u32, reply_timeout: Duration) -> Result<Report> {
    if messages == 0 {
        return Err("hace falta al menos un mensaje".into());
    }
    stream.set_nodelay(true)?;
    stream.set_read_timeout(Some(reply_timeout))?;
    let mut writer = stream.try_clone()?;
    let mut reader = BufReader::new(stream);

    let conn = Connection::open(db)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "FULL")?;
    conn.execute("CREATE TABLE IF NOT EXISTS probe (n INTEGER NOT NULL)", ())?;

    let mut round_trips = Vec::new();
    let mut disk_writes = Vec::new();
    let mut line = String::new();
    for n in 1..=messages {
        // Pausa variable: sin ella los envíos se sincronizan con el temporizador del EA.
        sleep(Duration::from_millis(u64::from(n) * 7 % 23));

        let start = Instant::now();
        conn.execute("INSERT INTO probe (n) VALUES (?1)", [n])?;
        disk_writes.push(start.elapsed());
        writeln!(writer, "ping {n}")?;

        line.clear();
        let read = reader
            .read_line(&mut line)
            .map_err(|e| format!("sin respuesta al mensaje {n}: {e}"))?;
        if read == 0 {
            return Err(format!("el EA cerró la conexión en el mensaje {n}").into());
        }
        if line.trim_end() != format!("pong {n}") {
            return Err(format!("respuesta inesperada al mensaje {n}: {:?}", line.trim_end()).into());
        }
        round_trips.push(start.elapsed());
    }

    Ok(Report {
        messages,
        round_trip: percentiles(round_trips),
        disk: percentiles(disk_writes),
    })
}

fn percentiles(mut samples: Vec<Duration>) -> Percentiles {
    samples.sort_unstable();
    let at = |p: usize| samples[(samples.len() * p).div_ceil(100) - 1];
    Percentiles { p50: at(50), p95: at(95), max: at(100) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentiles_use_nearest_rank() {
        let ms = Duration::from_millis;
        let p = percentiles((1..=20).rev().map(ms).collect());
        assert_eq!(p, Percentiles { p50: ms(10), p95: ms(19), max: ms(20) });
    }
}
