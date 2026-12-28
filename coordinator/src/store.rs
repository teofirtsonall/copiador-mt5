//! Registro en SQLite. Una operación está guardada solo cuando llega al disco.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use copier_core::{AccountId, Magic, Trade, TradeId, TradeState};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;

use crate::Result;
use crate::protocol::ClosedPosition;

const SCHEMA_VERSION: i64 = 3;
const NOTICES_KEPT_MS: i64 = 30 * 24 * 3_600_000;

/// `data` es la operación completa, para seguir tras un reinicio; el resto, para consultar.
const SCHEMA: &str = "
CREATE TABLE trade (
    master INTEGER NOT NULL,
    position INTEGER NOT NULL,
    slave INTEGER NOT NULL, -- cero si el motivo de no copiarla es común a todas
    state TEXT NOT NULL,
    magic INTEGER,
    updated_at INTEGER NOT NULL, -- milisegundos desde 1970
    data TEXT NOT NULL,
    PRIMARY KEY (master, position, slave)
);
CREATE TABLE trade_event (
    id INTEGER PRIMARY KEY,
    master INTEGER NOT NULL,
    position INTEGER NOT NULL,
    slave INTEGER NOT NULL,
    at INTEGER NOT NULL, -- milisegundos desde 1970
    state TEXT NOT NULL,
    reason TEXT
);
CREATE TABLE timing ( -- contador de Windows, en milisegundos
    magic INTEGER PRIMARY KEY,
    detected_at INTEGER NOT NULL,
    decided_at INTEGER NOT NULL,
    received_at INTEGER,
    answered_at INTEGER
);";

/// Lo que añade la versión 3, solo para el panel: las reglas no lo leen.
const PANEL_SCHEMA: &str = "
CREATE TABLE result ( -- horas: milisegundos desde 1970, ya corregidas
    account INTEGER,
    position INTEGER,
    magic INTEGER,
    symbol TEXT,
    side TEXT,
    volume REAL,
    price REAL,
    opened_at INTEGER,
    close_price REAL,
    closed_at INTEGER,
    profit INTEGER, -- céntimos
    closed_by TEXT,
    PRIMARY KEY (account, position)
);
CREATE TABLE notice (id INTEGER PRIMARY KEY, at INTEGER, text TEXT);
CREATE TABLE clock (account INTEGER PRIMARY KEY, offset_ms INTEGER); -- hora del bróker menos la del PC
-- Para el historial; el de `trade` ahorra además recorrerla entera al anotar cada respuesta del EA.
CREATE INDEX IF NOT EXISTS trade_magic ON trade (magic);
CREATE INDEX result_magic ON result (magic);
PRAGMA user_version = 3;";

/// En la versión 1 cada operación iba a una sola seguidora.
const FROM_V1: [&str; 2] = [
    "ALTER TABLE trade RENAME TO trade_v1; ALTER TABLE trade_event RENAME TO event_v1; ALTER TABLE timing RENAME TO timing_v1;",
    "INSERT INTO trade SELECT master, position, coalesce(slave, 0), state, magic, updated_at,
         json_set(data, '$.id.slave', slave) FROM trade_v1;
     INSERT INTO trade_event SELECT e.id, e.master, e.position, coalesce(t.slave, 0), e.at, e.state, e.reason
         FROM event_v1 e LEFT JOIN trade_v1 t USING (master, position);
     INSERT INTO timing SELECT * FROM timing_v1;
     DROP TABLE trade_v1; DROP TABLE event_v1; DROP TABLE timing_v1;",
];

pub struct Store {
    db: Connection,
    /// Para lo que solo usa el panel: no espera al disco, y un corte de luz puede perder lo último.
    panel: Connection,
    states: BTreeMap<TradeId, TradeState>,
}

/// Cuándo se vio una operación y cuándo se decidió qué hacer con ella.
#[derive(Clone, Copy)]
pub struct Moment {
    pub detected_at: u64,
    pub decided_at: u64,
}

impl Store {
    pub fn open(path: &Path) -> Result<(Store, Vec<Trade>)> {
        let db = Connection::open(path)?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.pragma_update(None, "synchronous", "FULL")?;
        let version = db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))?;
        match version {
            0 => db.execute_batch(&format!("BEGIN; {SCHEMA} {PANEL_SCHEMA} COMMIT;"))?,
            1 => convert(&db, path, version, &format!("{} {SCHEMA} {} {PANEL_SCHEMA}", FROM_V1[0], FROM_V1[1]))?,
            2 => convert(&db, path, version, PANEL_SCHEMA)?,
            SCHEMA_VERSION => {}
            other => return Err(format!("el registro es de otra versión del programa ({other})").into()),
        }
        let trades = {
            let mut query = db.prepare("SELECT data FROM trade")?;
            let rows = query.query_map((), |row| row.get::<_, String>(0))?;
            rows.map(|data| read(&data?, path)).collect::<Result<Vec<Trade>>>()?
        };
        let states = trades.iter().map(|t| (t.id, t.state)).collect();
        let panel = Connection::open(path)?;
        panel.pragma_update(None, "synchronous", "NORMAL")?;
        panel.busy_timeout(Duration::from_millis(50))?; // si otro programa lo bloquea, la copia no espera
        Ok((Store { db, panel, states }, trades))
    }

    /// Cómo quedó guardada esa operación.
    pub fn state(&self, trade: TradeId) -> Option<TradeState> {
        self.states.get(&trade).copied()
    }

    /// Guarda todas o ninguna. Al volver sin error, están en disco.
    pub fn save(&mut self, trades: &[Trade], moment: Moment) -> Result<()> {
        let at = unix_ms()?;
        let tx = self.db.transaction()?;
        for trade in trades {
            let (master, position) = (trade.id.master.0 as i64, trade.id.position.0 as i64);
            let state = format!("{:?}", trade.state);
            let slave = trade.id.slave.map_or(0, |a| a.0 as i64);
            let magic = trade.copy.as_ref().map(|c| c.magic.0 as i64);
            tx.execute(
                "INSERT OR REPLACE INTO trade VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    master,
                    position,
                    slave,
                    state,
                    magic,
                    at,
                    serde_json::to_string(trade)?
                ],
            )?;
            if self.states.get(&trade.id) != Some(&trade.state) {
                tx.execute(
                    "INSERT INTO trade_event (master, position, slave, at, state, reason) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![master, position, slave, at, state, trade.reason.map(|r| format!("{r:?}"))],
                )?;
            }
            if trade.state == TradeState::Sent {
                tx.execute(
                    "INSERT OR IGNORE INTO timing (magic, detected_at, decided_at) VALUES (?1, ?2, ?3)",
                    params![magic, moment.detected_at as i64, moment.decided_at as i64],
                )?;
            }
        }
        tx.commit()?;
        self.states.extend(trades.iter().map(|t| (t.id, t.state)));
        Ok(())
    }

    /// Cuándo recibió el EA la apertura. Solo cuenta la primera vez.
    pub fn received(&self, account: AccountId, magic: Magic, at: u64) -> Result<()> {
        self.time("received_at", account, magic, at)
    }

    /// Cuándo respondió el bróker a la apertura.
    pub fn answered(&self, account: AccountId, magic: Magic, at: u64) -> Result<()> {
        self.time("answered_at", account, magic, at)
    }

    fn time(&self, column: &str, account: AccountId, magic: Magic, at: u64) -> Result<()> {
        self.db.execute(
            &format!(
                "UPDATE timing SET {column} = ?3 WHERE magic = ?2 AND {column} IS NULL
                 AND EXISTS (SELECT 1 FROM trade WHERE slave = ?1 AND magic = ?2)"
            ),
            params![account.0 as i64, magic.0 as i64, at as i64],
        )?;
        Ok(())
    }

    /// Guarda posiciones cerradas, con sus horas en la del bróker. Las repetidas se ignoran. Devuelve cuántas son nuevas.
    pub fn save_results(&mut self, account: AccountId, closed: &[ClosedPosition], offset_ms: i64) -> Result<usize> {
        let tx = self.panel.transaction()?;
        let mut new = 0;
        for p in closed {
            new += tx.execute(
                "INSERT OR IGNORE INTO result VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                params![
                    account.0 as i64,
                    p.id.0 as i64,
                    p.magic.0 as i64,
                    p.symbol,
                    name(&p.side)?,
                    p.volume,
                    p.price,
                    p.opened_at - offset_ms,
                    p.close_price,
                    p.closed_at - offset_ms,
                    (p.profit * 100.0).round() as i64,
                    name(&p.closed_by)?
                ],
            )?;
        }
        tx.commit()?;
        Ok(new)
    }

    /// Cuándo se cerró la última posición conocida de esa cuenta, en hora del PC.
    pub fn last_closed(&self, account: AccountId) -> Result<Option<i64>> {
        let query = "SELECT max(closed_at) FROM result WHERE account = ?1";
        Ok(self.panel.query_row(query, [account.0 as i64], |row| row.get(0))?)
    }

    /// Guarda el aviso y borra los de más de 30 días.
    pub fn save_notice(&mut self, at: i64, text: &str) -> Result<()> {
        let tx = self.panel.transaction()?;
        tx.execute("INSERT INTO notice (at, text) VALUES (?1, ?2)", params![at, text])?;
        tx.execute("DELETE FROM notice WHERE at < ?1", [at - NOTICES_KEPT_MS])?;
        Ok(tx.commit()?)
    }

    /// Los últimos avisos y su hora, el más reciente primero.
    pub fn notices(&self, limit: usize) -> Result<Vec<(i64, String)>> {
        let mut query = self.panel.prepare("SELECT at, text FROM notice ORDER BY id DESC LIMIT ?1")?;
        let rows = query.query_map([limit as i64], |row| Ok((row.get(0)?, row.get(1)?)))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Hora del bróker menos la del PC.
    pub fn save_offset(&mut self, account: AccountId, offset_ms: i64) -> Result<()> {
        self.panel.execute("INSERT OR REPLACE INTO clock VALUES (?1, ?2)", params![account.0 as i64, offset_ms])?;
        Ok(())
    }

    pub fn offset(&self, account: AccountId) -> Result<Option<i64>> {
        let query = "SELECT offset_ms FROM clock WHERE account = ?1";
        Ok(self.panel.query_row(query, [account.0 as i64], |row| row.get(0)).optional()?)
    }

    /// Hora local para la consola.
    pub fn local_time(&self) -> Result<String> {
        Ok(self.db.query_row("SELECT strftime('%H:%M:%S', 'now', 'localtime')", (), |row| row.get(0))?)
    }
}

/// Hora del PC en milisegundos desde 1970.
pub fn unix_ms() -> Result<i64> {
    Ok(SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as i64)
}

fn read(data: &str, path: &Path) -> Result<Trade> {
    serde_json::from_str(data).map_err(|error| match error.to_string() {
        // Un estado o un motivo que aquí no existe.
        text if text.starts_with("unknown variant") => format!(
            "el registro tiene una operación que este programa no entiende: la guardó una versión más nueva del programa. \
             No se ha cambiado nada en {}. Usa esa versión. Reponer el registro que guardaste antes \
             de instalarla solo vale sin copias abiertas: las abiertas desde entonces se tomarían por ajenas y dejarían de seguirse",
            path.display()
        )
        .into(),
        _ => error.into(),
    })
}

/// El nombre que tiene en el protocolo.
fn name<T: Serialize>(value: &T) -> Result<String> {
    Ok(serde_json::from_value(serde_json::to_value(value)?)?)
}

/// Pasa el registro a la versión actual: entero, o nada. Antes guarda una copia.
fn convert(db: &Connection, path: &Path, version: i64, changes: &str) -> Result<()> {
    let stem = path.file_stem().unwrap_or_default().to_string_lossy();
    let backup = path.with_file_name(format!("{stem}-v{version}.sqlite"));
    let unchanged = format!("No se ha cambiado nada en {}", path.display());
    let steps = format!("de la versión {version} a la {SCHEMA_VERSION}");
    let new = back_up(db, &backup).map_err(|e| {
        format!("no se pudo copiar el registro antes de convertirlo {steps}: {e}. {unchanged}. La copia iba a ser {}", backup.display())
    })?;
    db.execute_batch(&format!("BEGIN; {changes} COMMIT;")).map_err(|e| {
        let why = match e {
            rusqlite::Error::SqlInputError { msg, .. } => msg, // sin las instrucciones enteras
            other => other.to_string(),
        };
        let age = if new { "" } else { ", de un intento anterior: puede no tener lo último" };
        format!("no se pudo convertir el registro {steps}: {why}. {unchanged}, y hay una copia en {}{age}", backup.display()).into()
    })
}

/// Deja `registro-v2.sqlite` junto al registro, si no existe. Solo recibe ese nombre
/// cuando está completa y en disco: a medias, impediría hacer otra.
/// Falso si ya estaba.
fn back_up(db: &Connection, backup: &Path) -> Result<bool> {
    if backup.try_exists()? {
        return Ok(false);
    }
    let unfinished = backup.with_extension("sqlite.nuevo");
    if unfinished.try_exists()? {
        std::fs::remove_file(&unfinished)?;
    }
    db.execute("VACUUM INTO ?1", [unfinished.to_str().ok_or("la ruta no es texto válido")?])?;
    std::fs::OpenOptions::new().write(true).open(&unfinished)?.sync_all()?;
    std::fs::rename(&unfinished, backup)?;
    Ok(true)
}
