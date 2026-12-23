//! Uso: cargo run --release --bin transport_probe -- [mensajes]

use std::net::TcpListener;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use coordinator::Result;
use coordinator::probe::{self, Percentiles};

const PORT: u16 = 7801;
const TARGET: Duration = Duration::from_millis(50);

fn main() -> ExitCode {
    match measure() {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::from(2),
        Err(e) => {
            eprintln!("Error: {e}");
            ExitCode::FAILURE
        }
    }
}

fn measure() -> Result<bool> {
    let messages = match std::env::args().nth(1) {
        Some(arg) => arg.parse()?,
        None => 1000,
    };
    let listener = TcpListener::bind(("127.0.0.1", PORT))?;
    println!("Esperando al EA TransportProbe en 127.0.0.1:{PORT} (Ctrl+C para salir)");
    let (stream, _) = listener.accept()?;
    println!("EA conectado. Midiendo {messages} mensajes...");

    // La misma carpeta que usará el registro: la del usuario suele estar en el
    // disco del sistema. En un disco mecánico cada escritura cuesta unos 24 ms.
    let data = PathBuf::from(std::env::var_os("LOCALAPPDATA").ok_or("falta LOCALAPPDATA")?)
        .join("copiador-mt5");
    std::fs::create_dir_all(&data)?;
    let db = data.join("transport_probe.sqlite");
    println!("Registro en {}", db.display());
    let report = probe::run(stream, &db, messages, Duration::from_secs(5))?;
    print_row("Ida y vuelta", report.round_trip);
    print_row("Solo disco", report.disk);

    let ok = report.round_trip.p95 <= TARGET;
    println!(
        "Percentil 95 {} límite de {} ms: {}",
        if ok { "dentro del" } else { "por encima del" },
        TARGET.as_millis(),
        if ok { "se sigue con TCP" } else { "hay que revisar el transporte" },
    );
    Ok(ok)
}

fn print_row(name: &str, p: Percentiles) {
    let ms = |d: Duration| d.as_secs_f64() * 1000.0;
    println!("{name:<13} p50 {:>7.2} ms   p95 {:>7.2} ms   máx {:>7.2} ms", ms(p.p50), ms(p.p95), ms(p.max));
}
