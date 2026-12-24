//! El historial que ve el panel: qué se operó en un periodo y qué hizo cada cuenta.
//!
//! Lee el registro con su propia conexión, de solo lectura, y en su propio hilo: ni el motor
//! ni las demás peticiones del panel la esperan. `docs/protocolo.md` explica la respuesta.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::thread;

use copier_core::{AccountId, Price, Reason, Side, Trade, TradeState, UNIT, Volume};
use rusqlite::{Connection, OpenFlags, Row, params};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::Result;
use crate::config::Settings;
use crate::panel::{PanelLink, ToPanel, reply};
use crate::protocol::{ClosedBy, Id, WireSide};

const DAY: i64 = 24 * 3_600_000;
const MAX_RANGE: i64 = 366 * DAY;
/// Consultas de un panel que esperan a que acabe la que se atiende.
const MAX_QUERIES: usize = 8;
/// El motivo de lo que el copiador no vio.
const OFF: &str = "Off";

const BAD_RANGE: &str = "Las fechas no son válidas";
const TOO_LONG: &str = "Se pueden consultar 366 días como mucho";
const TOO_MANY: &str = "Hay demasiadas consultas en espera";
const UNREADABLE: &str = "No se pudo leer el historial";

/// Las cuentas de la configuración, en su orden.
#[derive(Clone, Debug)]
pub struct Accounts {
    pub master: AccountId,
    pub slaves: Vec<AccountId>,
}

/// Una posición de la maestra con sus copias, o una ajena en una seguidora.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Operation {
    pub position: Id,
    pub account: Id,
    pub symbol: String,
    pub side: WireSide,
    pub opened_at: i64,
    pub kind: Kind,
    /// Primero la maestra y después las seguidoras, en el orden de la configuración.
    pub sides: Vec<AccountSide>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Master,
    /// Abierta a mano en una seguidora.
    Foreign,
}

/// Lo que pasó en una cuenta. Lo que no se sabe va vacío.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AccountSide {
    pub account: Id,
    pub position: Option<Id>,
    pub status: SideStatus,
    pub volume: Option<f64>,
    pub price: Option<f64>,
    pub close_price: Option<f64>,
    pub closed_at: Option<i64>,
    /// En la divisa de la cuenta, con dos decimales exactos.
    pub profit: Option<f64>,
    pub closed_by: Option<Closer>,
    /// Desde que se detectó en la maestra hasta que respondió el bróker.
    pub delay_ms: Option<i64>,
    /// Nombre de `Reason`, u `Off`.
    pub reason: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SideStatus {
    Closed,
    Open,
    NotCopied,
    /// Terminó, pero no hay resultado.
    NoData,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Closer {
    User,
    Sl,
    Tp,
    Master,
    Panel,
    StopOut,
    Other,
}

impl Closer {
    /// `expert` es quién cierra en esa cuenta por medio del EA.
    fn new(by: ClosedBy, expert: Closer) -> Closer {
        match by {
            ClosedBy::User => Closer::User,
            ClosedBy::Sl => Closer::Sl,
            ClosedBy::Tp => Closer::Tp,
            ClosedBy::StopOut => Closer::StopOut,
            ClosedBy::Expert => expert,
            ClosedBy::Other => Closer::Other,
        }
    }
}

impl AccountSide {
    fn new(account: AccountId, status: SideStatus) -> AccountSide {
        AccountSide {
            account: account.into(),
            position: None,
            status,
            volume: None,
            price: None,
            close_price: None,
            closed_at: None,
            profit: None,
            closed_by: None,
            delay_ms: None,
            reason: None,
        }
    }

    fn not_copied(account: AccountId, reason: Option<String>) -> AccountSide {
        AccountSide { reason, ..AccountSide::new(account, SideStatus::NotCopied) }
    }

    fn closed(account: AccountId, closed: &Closed, expert: Closer) -> AccountSide {
        AccountSide {
            position: Some(closed.position),
            volume: Some(closed.volume),
            price: Some(closed.price),
            close_price: Some(closed.close_price),
            closed_at: Some(closed.closed_at),
            profit: Some(closed.cents as f64 / 100.0),
            closed_by: Some(Closer::new(closed.by, expert)),
            ..AccountSide::new(account, SideStatus::Closed)
        }
    }
}

// --- Del registro ---

/// Una fila de `result`.
struct Closed {
    position: Id,
    volume: f64,
    price: f64,
    opened_at: i64,
    close_price: f64,
    closed_at: i64,
    cents: i64,
    by: ClosedBy,
}

/// Las columnas que lee [`Closed::read`], de la tabla con ese alias.
fn columns(table: &str) -> String {
    ["position", "volume", "price", "opened_at", "close_price", "closed_at", "profit", "closed_by"]
        .map(|column| format!("{table}.{column}"))
        .join(", ")
}

impl Closed {
    const COLUMNS: usize = 8;

    /// `None` si no hay fila.
    fn read(row: &Row, first: usize) -> Result<Option<Closed>> {
        let Some(position) = row.get::<_, Option<i64>>(first)? else { return Ok(None) };
        Ok(Some(Closed {
            position: Id(position as u64),
            volume: row.get(first + 1)?,
            price: row.get(first + 2)?,
            opened_at: row.get(first + 3)?,
            close_price: row.get(first + 4)?,
            closed_at: row.get(first + 5)?,
            cents: row.get(first + 6)?,
            by: parse(row.get(first + 7)?)?,
        }))
    }
}

/// Un valor guardado con el nombre que tiene en el protocolo.
fn parse<T: DeserializeOwned>(name: String) -> Result<T> {
    Ok(serde_json::from_value(Value::String(name))?)
}

/// Condición de SQL: `result` es el de la copia de `trade`. Vale su posición y, si no se llegó a
/// conocer, la primera con su `magic`: así cada copia tiene como mucho uno.
fn is_copy(trade: &str, result: &str) -> String {
    format!(
        "{result}.account = {trade}.slave AND {result}.magic = {trade}.magic
         AND {result}.position = coalesce(json_extract({trade}.data, '$.copy.position'),
             (SELECT min(position) FROM result WHERE account = {trade}.slave AND magic = {trade}.magic))"
    )
}

/// Lo que el copiador hizo en una seguidora, o en todas si el motivo es común.
struct Attempt {
    trade: Trade,
    delay_ms: Option<i64>,
    result: Option<Closed>,
}

impl Attempt {
    /// También cuenta una copia que apareció después de darla por rechazada.
    fn copied(&self) -> bool {
        let skipped = matches!(self.trade.state, TradeState::Ignored | TradeState::Discarded | TradeState::Rejected);
        self.result.is_some() || !skipped
    }

    /// La cuenta y la posición de la copia, si se conoce.
    fn copy(&self) -> Option<(AccountId, u64)> {
        let known = self.trade.copy.as_ref().and_then(|c| c.position).map(|p| p.0);
        Some((self.trade.id.slave?, self.result.as_ref().map(|r| r.position.0).or(known)?))
    }

    fn side(&self, account: AccountId) -> AccountSide {
        let reason = self.trade.reason.map(|r| format!("{r:?}"));
        if !self.copied() {
            return AccountSide::not_copied(account, reason);
        }
        let side = match &self.result {
            Some(closed) => {
                let closing = self.trade.copy.as_ref().filter(|c| c.closing.is_some());
                let expert = match (self.trade.reason, closing) {
                    (Some(Reason::ClosedByMaster), _) => Closer::Master,
                    (Some(Reason::ClosedByUser), _) => Closer::Panel,
                    // El usuario pudo darla por terminada cuando ya se estaba cerrando.
                    (_, Some(copy)) => if copy.master_closed { Closer::Master } else { Closer::Panel },
                    (_, None) => Closer::Other,
                };
                AccountSide::closed(account, closed, expert)
            }
            None => {
                let copy = self.trade.copy.as_ref();
                AccountSide {
                    position: copy.and_then(|c| c.position).map(|p| Id(p.0)),
                    volume: copy.map(|c| c.initial).filter(|v| v.0 > 0).map(lots),
                    price: copy.and_then(|c| c.price).map(price),
                    ..AccountSide::new(account, unresolved(!self.trade.state.is_final()))
                }
            }
        };
        AccountSide { delay_ms: self.delay_ms, reason, ..side }
    }
}

fn unresolved(alive: bool) -> SideStatus {
    if alive { SideStatus::Open } else { SideStatus::NoData }
}

fn lots(volume: Volume) -> f64 {
    volume.0 as f64 / UNIT as f64
}

fn price(price: Price) -> f64 {
    price.0 as f64 / UNIT as f64
}

/// Las operaciones con algún lado cerrado en `[from, to)`, las abiertas ahí sin copiarse y las que
/// siguen abiertas, la más reciente primero. Una sin ninguna fecha de cierre cuenta el día en que se abrió.
///
/// Solo salen las cuentas de la configuración. Una seguidora sin nada registrado en una operación
/// que el copiador sí vio no estaba entonces, y tampoco sale.
pub fn operations(db: &Connection, accounts: &Accounts, from: i64, to: i64) -> Result<Vec<Operation>> {
    let tx = db.unchecked_transaction()?; // todo del mismo instante; acaba al salir
    let mut operations = seen(&tx, accounts, from, to)?;
    operations.extend(unseen(&tx, accounts, from, to)?);
    operations.sort_by_key(|o| std::cmp::Reverse((o.opened_at, o.position.0, o.account.0)));
    Ok(operations)
}

/// Una posición de la maestra que vio el copiador.
struct Seen {
    result: Option<Closed>,
    /// Es la copia de otra operación: la cuenta era seguidora y pasó a maestra con ella abierta.
    /// Su resultado cuenta allí, y aquí no sale.
    is_copy: bool,
    attempts: Vec<Attempt>,
}

/// Las que tienen algo en `trade`.
fn seen(db: &Connection, accounts: &Accounts, from: i64, to: i64) -> Result<Vec<Operation>> {
    // Las horas de `data` son del bróker: con un día de margen entran todas, y abajo se decide.
    let query = format!(
        "WITH wanted (master, position) AS (
             SELECT account, position FROM result WHERE closed_at >= ?1 AND closed_at < ?2
             UNION SELECT t.master, t.position FROM result r JOIN trade t ON t.magic = r.magic AND t.slave = r.account
                 WHERE r.closed_at >= ?1 AND r.closed_at < ?2
             UNION SELECT master, position FROM trade WHERE state IN ('Sent', 'Unknown', 'Open', 'Closing')
                 OR (updated_at >= ?1 - {DAY} AND json_extract(data, '$.source.opened_at') < ?2 + {DAY})
         )
         SELECT t.data, g.answered_at - g.detected_at, {}, {}, EXISTS (SELECT 1 FROM trade o WHERE {})
         FROM wanted JOIN trade t USING (master, position)
         LEFT JOIN timing g ON g.magic = t.magic
         LEFT JOIN result m ON m.account = t.master AND m.position = t.position
         LEFT JOIN result c ON {}",
        columns("m"),
        columns("c"),
        is_copy("o", "m"),
        is_copy("t", "c")
    );
    let mut found: BTreeMap<(AccountId, u64), Seen> = BTreeMap::new();
    let mut query = db.prepare_cached(&query)?;
    let mut rows = query.query([from, to])?;
    while let Some(row) = rows.next()? {
        let trade: Trade = serde_json::from_str(row.get_ref(0)?.as_str()?)?;
        let delay_ms = row.get::<_, Option<i64>>(1)?.filter(|ms| *ms >= 0); // el contador empieza en cada arranque del PC
        let (source, result) = (Closed::read(row, 2)?, Closed::read(row, 2 + Closed::COLUMNS)?);
        let is_copy = row.get(2 + 2 * Closed::COLUMNS)?;
        let entry = found.entry((trade.id.master, trade.id.position.0));
        let entry = entry.or_insert_with(|| Seen { result: source, is_copy, attempts: vec![] });
        entry.attempts.push(Attempt { trade, delay_ms, result });
    }
    // También las que aún no tienen resultado.
    let copies: BTreeSet<(AccountId, u64)> = found.values().flat_map(|s| &s.attempts).filter_map(Attempt::copy).collect();

    let offsets = pairs(db, "SELECT account, offset_ms FROM clock", |row| row.get::<_, i64>(0))?;
    let mut first_seen = None;
    let mut operations = Vec::new();
    for ((master, position), Seen { result, is_copy, attempts }) in found {
        let opened_at = match (&result, offsets.get(&(master.0 as i64))) {
            (Some(closed), _) => closed.opened_at,
            (None, Some(offset)) => attempts[0].trade.source.opened_at - offset,
            // Sin la hora del bróker, vale cuándo la vio el copiador.
            (None, None) => {
                if first_seen.is_none() {
                    let query = "SELECT master, position, min(at) FROM trade_event GROUP BY master, position";
                    first_seen = Some(pairs(db, query, |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)))?);
                }
                let at = first_seen.as_ref().and_then(|seen| seen.get(&(master.0 as i64, position as i64)));
                at.copied().unwrap_or(attempts[0].trade.source.opened_at)
            }
        };
        let mut sides = sides(accounts, master, position, result.as_ref(), &attempts);
        if is_copy || copies.contains(&(master, position)) {
            sides.retain(|s| s.account.0 != master.0);
        }
        // Sin el lado de la maestra solo interesan las copias.
        let relevant = sides.iter().any(|s| s.account.0 == master.0 || s.status != SideStatus::NotCopied);
        let copied = attempts.iter().any(Attempt::copied);
        if relevant && enters(&sides, opened_at, copied, from, to) {
            let source = &attempts[0].trade.source;
            operations.push(Operation {
                position: Id(position),
                account: master.into(),
                symbol: source.symbol.clone(),
                side: match source.side {
                    Side::Buy => WireSide::Buy,
                    Side::Sell => WireSide::Sell,
                },
                opened_at,
                kind: Kind::Master,
                sides,
            });
        }
    }
    Ok(operations)
}

/// Los de una operación que vio el copiador, solo de las cuentas de la configuración.
fn sides(
    accounts: &Accounts,
    master: AccountId,
    position: u64,
    result: Option<&Closed>,
    attempts: &[Attempt],
) -> Vec<AccountSide> {
    let configured = |account: AccountId| account == accounts.master || accounts.slaves.contains(&account);
    let mut sides = Vec::new();
    if configured(master) {
        let source = &attempts[0].trade.source;
        let known_closed = attempts.iter().any(|a| a.trade.copy.as_ref().is_some_and(|c| c.master_closed));
        let alive = !known_closed && attempts.iter().any(|a| !a.trade.state.is_final());
        sides.push(match result {
            Some(closed) => AccountSide::closed(master, closed, Closer::Panel),
            None => AccountSide {
                position: Some(Id(position)),
                volume: Some(lots(source.volume)),
                price: Some(price(source.price)),
                ..AccountSide::new(master, unresolved(alive))
            },
        });
    }
    let common = attempts.iter().find(|a| a.trade.id.slave.is_none());
    // Una cuenta puede haber cambiado de papel: se mira también si la maestra de ahora fue seguidora.
    for account in std::iter::once(accounts.master).chain(accounts.slaves.iter().copied()).filter(|a| *a != master) {
        let own = attempts.iter().find(|a| a.trade.id.slave == Some(account));
        let attempt = own.or(common.filter(|_| account != accounts.master));
        sides.extend(attempt.map(|a| a.side(account)));
    }
    sides
}

fn enters(sides: &[AccountSide], opened_at: i64, copied: bool, from: i64, to: i64) -> bool {
    let range = from..to;
    let mut closed = sides.iter().filter_map(|s| s.closed_at).peekable();
    let by_opening = (!copied || closed.peek().is_none()) && range.contains(&opened_at);
    by_opening || closed.any(|at| range.contains(&at)) || sides.iter().any(|s| s.status == SideStatus::Open)
}

/// Las que solo están en `result`: el copiador no las vio, o se abrieron a mano en una seguidora.
fn unseen(db: &Connection, accounts: &Accounts, from: i64, to: i64) -> Result<Vec<Operation>> {
    let query = format!(
        "SELECT {}, r.account, r.symbol, r.side FROM result r
         WHERE r.closed_at >= ?1 AND (r.closed_at < ?2 OR (r.account = ?3 AND r.opened_at >= ?1 AND r.opened_at < ?2))
         AND NOT EXISTS (SELECT 1 FROM trade t WHERE t.master = r.account AND t.position = r.position)
         AND NOT EXISTS (SELECT 1 FROM trade t WHERE {})",
        columns("r"),
        is_copy("t", "r")
    );
    let mut query = db.prepare_cached(&query)?;
    let mut rows = query.query(params![from, to, accounts.master.0 as i64])?;
    let mut operations = Vec::new();
    while let Some(row) = rows.next()? {
        let Some(closed) = Closed::read(row, 0)? else { continue };
        let account = AccountId(row.get::<_, i64>(Closed::COLUMNS)? as u64);
        let (kind, sides) = if account == accounts.master {
            let off = accounts.slaves.iter().map(|slave| AccountSide::not_copied(*slave, Some(OFF.into())));
            let own = AccountSide::closed(account, &closed, Closer::Panel);
            (Kind::Master, std::iter::once(own).chain(off).collect())
        } else if accounts.slaves.contains(&account) {
            (Kind::Foreign, vec![AccountSide::closed(account, &closed, Closer::Other)])
        } else {
            continue;
        };
        operations.push(Operation {
            position: closed.position,
            account: account.into(),
            symbol: row.get(Closed::COLUMNS + 1)?,
            side: parse(row.get(Closed::COLUMNS + 2)?)?,
            opened_at: closed.opened_at,
            kind,
            sides,
        });
    }
    Ok(operations)
}

/// La última columna de cada fila, según las demás.
fn pairs<K: Eq + std::hash::Hash>(
    db: &Connection,
    query: &str,
    key: impl Fn(&Row) -> rusqlite::Result<K>,
) -> Result<HashMap<K, i64>> {
    let mut query = db.prepare_cached(query)?;
    let last = query.column_count() - 1;
    let rows = query.query_map((), |row| Ok((key(row)?, row.get(last)?)))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

// --- Las consultas de un panel ---

/// De dónde leen todos los paneles.
pub struct Archive {
    db: PathBuf,
    accounts: Accounts,
}

impl Archive {
    pub fn new(db: PathBuf, settings: &Settings) -> Archive {
        let slaves = settings.rules.slaves.iter().map(|s| s.account).collect();
        Archive { db, accounts: Accounts { master: settings.rules.master, slaves } }
    }
}

struct Query {
    id: String,
    from: i64,
    to: i64,
}

/// El hilo que atiende las consultas de un panel, de una en una. Acaba al soltarlo.
pub struct Queries(SyncSender<Query>);

impl Queries {
    /// `log` recibe el detalle de los fallos.
    pub fn start(archive: Arc<Archive>, link: PanelLink, log: impl Fn(String) + Send + 'static) -> Queries {
        let (tx, rx) = sync_channel(MAX_QUERIES);
        thread::spawn(move || serve(&archive, &rx, &link, log));
        Queries(tx)
    }

    /// Nunca espera: la respuesta llega por la conexión. Si no se admite, dice por qué.
    pub fn ask(&self, id: &str, from: i64, to: i64) -> std::result::Result<(), &'static str> {
        if from >= to {
            return Err(BAD_RANGE);
        }
        if to.checked_sub(from).is_none_or(|length| length > MAX_RANGE) {
            return Err(TOO_LONG);
        }
        // Con el margen de un día no puede desbordar.
        if from.checked_sub(DAY).is_none() || to.checked_add(DAY).is_none() {
            return Err(BAD_RANGE);
        }
        self.0.try_send(Query { id: id.into(), from, to }).map_err(|_| TOO_MANY)
    }
}

fn serve(archive: &Archive, queries: &Receiver<Query>, link: &PanelLink, log: impl Fn(String)) {
    let mut db = None;
    let mut failed = false;
    for Query { id, from, to } in queries {
        if link.is_closing() {
            return;
        }
        let answer = match read(archive, &mut db, from, to) {
            Ok(data) => {
                failed = false;
                ToPanel::Reply { id, ok: true, error: None, data: Some(data) }
            }
            Err(error) => {
                db = None; // la próxima empieza de nuevo
                if !std::mem::replace(&mut failed, true) {
                    log(format!("No se pudo leer el historial para el panel: {error}. Se sigue copiando"));
                }
                reply(id, Some(UNREADABLE))
            }
        };
        link.history(&answer);
    }
}

fn read(archive: &Archive, db: &mut Option<Connection>, from: i64, to: i64) -> Result<Value> {
    let db = match db {
        Some(db) => db,
        None => db.insert(Connection::open_with_flags(&archive.db, OpenFlags::SQLITE_OPEN_READ_ONLY)?),
    };
    Ok(serde_json::to_value(operations(db, &archive.accounts, from, to)?)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::panel::tests::stuck;
    use crate::store::Store;

    #[test]
    fn a_panel_that_does_not_read_has_few_queries_waiting() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("r.sqlite");
        let _store = Store::open(&db).unwrap();
        let archive = Archive { db, accounts: Accounts { master: AccountId(1001), slaves: vec![] } };
        let (link, _reader) = stuck();
        let queries = Queries::start(Arc::new(archive), link.clone(), |e| panic!("{e}"));
        // Además de las que esperan, una respuesta en la conexión y otra que no cabe. Windows puede
        // quedarse una más: la línea enorme acaba de salir aunque nadie la lea.
        let mut accepted = 0;
        let started = std::time::Instant::now();
        while started.elapsed().as_millis() < 500 {
            match queries.ask("a", 0, DAY) {
                Ok(()) => accepted += 1,
                Err(error) => assert_eq!(error, TOO_MANY),
            }
            thread::sleep(std::time::Duration::from_millis(5));
        }
        assert!((MAX_QUERIES + 2..=MAX_QUERIES + 3).contains(&accepted), "{accepted}");
        link.close(); // y al cerrarse, el hilo acaba
        let ended = || queries.0.try_send(Query { id: "b".into(), from: 0, to: 1 });
        while !matches!(ended(), Err(std::sync::mpsc::TrySendError::Disconnected(_))) {
            assert!(started.elapsed().as_secs() < 5, "el hilo sigue");
            thread::sleep(std::time::Duration::from_millis(5));
        }
    }

    #[test]
    fn impossible_ranges_are_refused() {
        let (tx, _rx) = sync_channel(MAX_QUERIES);
        let queries = Queries(tx);
        assert_eq!(queries.ask("a", 0, MAX_RANGE), Ok(()));
        for (from, to, error) in [
            (5, 5, BAD_RANGE),
            (6, 5, BAD_RANGE),
            (0, MAX_RANGE + 1, TOO_LONG),
            (i64::MIN, i64::MAX, TOO_LONG),
            (i64::MAX - 5, i64::MAX, BAD_RANGE),
            (i64::MIN, i64::MIN + 5, BAD_RANGE),
        ] {
            assert_eq!(queries.ask("a", from, to), Err(error), "{from}..{to}");
        }
    }
}
