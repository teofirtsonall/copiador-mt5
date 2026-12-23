//! Registro en SQLite. Una operación está guardada solo cuando llega al disco.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use copier_core::{AccountId, Magic, Trade, TradeId, TradeState};
use rusqlite::{Connection, params};

use crate::Result;

const SCHEMA_VERSION: i64 = 1;

/// `data` es la operación completa, para seguir tras un reinicio; el resto, para consultar.
const SCHEMA: &str = "
CREATE TABLE trade (
    master INTEGER NOT NULL,
    position INTEGER NOT NULL,
    state TEXT NOT NULL,
    slave INTEGER,
    magic INTEGER,
    updated_at INTEGER NOT NULL, -- milisegundos desde 1970
    data TEXT NOT NULL,
    PRIMARY KEY (master, position)
);
CREATE TABLE trade_event (
    id INTEGER PRIMARY KEY,
    master INTEGER NOT NULL,
    position INTEGER NOT NULL,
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
);
PRAGMA user_version = 1;";

pub struct Store {
    db: Connection,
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
        match db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))? {
            0 => db.execute_batch(&format!("BEGIN; {SCHEMA} COMMIT;"))?,
            SCHEMA_VERSION => {}
            other => return Err(format!("el registro es de otra versión del programa ({other})").into()),
        }
        let trades = {
            let mut query = db.prepare("SELECT data FROM trade")?;
            let rows = query.query_map((), |row| row.get::<_, String>(0))?;
            rows.map(|data| Ok(serde_json::from_str(&data?)?)).collect::<Result<Vec<Trade>>>()?
        };
        let states = trades.iter().map(|t| (t.id, t.state)).collect();
        Ok((Store { db, states }, trades))
    }

    /// Guarda todas o ninguna. Al volver sin error, están en disco.
    pub fn save(&mut self, trades: &[Trade], moment: Moment) -> Result<()> {
        let at = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as i64;
        let tx = self.db.transaction()?;
        for trade in trades {
            let (master, position) = (trade.id.master.0 as i64, trade.id.position.0 as i64);
            let state = format!("{:?}", trade.state);
            let copy = trade.copy.as_ref();
            let magic = copy.map(|c| c.magic.0 as i64);
            tx.execute(
                "INSERT OR REPLACE INTO trade VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    master,
                    position,
                    state,
                    copy.map(|c| c.slave.0 as i64),
                    magic,
                    at,
                    serde_json::to_string(trade)?
                ],
            )?;
            if self.states.get(&trade.id) != Some(&trade.state) {
                tx.execute(
                    "INSERT INTO trade_event (master, position, at, state, reason) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![master, position, at, state, trade.reason.map(|r| format!("{r:?}"))],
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

    /// Hora local para la consola.
    pub fn local_time(&self) -> Result<String> {
        Ok(self.db.query_row("SELECT strftime('%H:%M:%S', 'now', 'localtime')", (), |row| row.get(0))?)
    }
}
