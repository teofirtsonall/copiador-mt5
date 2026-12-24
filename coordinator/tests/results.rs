//! Resultados de las posiciones cerradas, avisos y hora del bróker en el registro.

#[allow(dead_code)] // cada archivo de pruebas usa una parte
mod common;
use std::path::Path;
use std::thread::sleep;
use std::time::Duration;

use common::*;
use coordinator::protocol::{ClosedPosition, Id, ToTerminal};
use coordinator::results::{Results, offset};
use coordinator::store::Store;
use copier_core::{AccountId, PositionId, Price, Side, Snapshot, Volume};

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;
const ACCOUNT: AccountId = AccountId(MASTER);

/// Cuenta, posición y céntimos de cada resultado.
fn results(office: &Office) -> Vec<(u64, u64, i64)> {
    let db = office.db();
    let mut query = db.prepare("SELECT account, position, profit FROM result ORDER BY account, position").unwrap();
    let rows = query.query_map((), |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64, r.get(2)?))).unwrap();
    rows.map(Result::unwrap).collect()
}

fn positions(office: &Office, account: u64) -> Vec<u64> {
    results(office).into_iter().filter(|r| r.0 == account).map(|r| r.1).collect()
}

fn count(office: &Office, table: &str) -> i64 {
    office.db().query_row(&format!("SELECT count(*) FROM {table}"), (), |r| r.get(0)).unwrap()
}

fn closed_at(office: &Office, position: u64) -> i64 {
    office.db().query_row("SELECT closed_at FROM result WHERE position = ?1", [position as i64], |r| r.get(0)).unwrap()
}

/// Para el coordinador y las terminales, y lo arranca de nuevo.
fn restart<const N: usize>(office: &mut Office, terminals: [Terminal; N]) {
    office.stop();
    terminals.into_iter().for_each(Terminal::disconnect);
    office.start(&[A, B]).unwrap();
}

// --- De punta a punta ---

#[test]
fn a_closed_trade_is_recorded_for_every_account() {
    let office = Office::open();
    let [master, a, _b] = office.staffed();
    master.open(1, 0.5);
    eventually("se copia", || office.state(1) == "Open");
    let copy = a.with(|t| t.positions[0].clone());
    master.close(1);
    eventually("tres resultados", || results(&office).len() == 3);
    let expected = [(MASTER, 1, 1416), (A, A * 1_000 + 1, 1416), (B, B * 1_000 + 1, 1416)];
    assert_eq!(results(&office), expected);

    let row = "SELECT magic, symbol, side, volume, price, opened_at, close_price, closed_by FROM result WHERE account = 2001";
    let row: (i64, String, String, f64, f64, i64, f64, String) = office
        .db()
        .query_row(row, (), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)))
        .unwrap();
    let (magic, opened_at) = (copy.magic.0 as i64, copy.opened_at - OFFSET);
    assert_eq!(row, (magic, "GOLD".into(), "buy".into(), 0.5, 3644.02, opened_at, 3651.1, "user".into()));
    assert!((closed_at(&office, 1) - unix()).abs() < 5 * 60_000); // hora del PC, no del bróker
}

#[test]
fn an_uncopied_master_trade_is_recorded_too() {
    let office = Office::open();
    let [master, _a, _b] = office.staffed();
    master.open(1, 0.001); // por debajo del mínimo
    eventually("no se copia", || office.state(1) == "Discarded");
    master.close(1);
    eventually("su resultado", || results(&office) == [(MASTER, 1, 1416)]);
}

#[test]
fn what_was_closed_while_stopped_is_recovered_on_start() {
    let mut office = Office::open();
    let terminals = office.staffed();
    restart(&mut office, terminals);
    let at = unix() + OFFSET - HOUR;
    let _master = office.terminal_with(MASTER, |t| t.closings.push((0, closing(7, at - HOUR, at))));
    eventually("se recupera", || results(&office) == [(MASTER, 7, 1416)]);
    assert_eq!(closed_at(&office, 7), at - OFFSET);
    assert_eq!(count(&office, "trade"), 0);
}

#[test]
fn recovering_twice_adds_nothing() {
    let mut office = Office::open();
    let at = unix() + OFFSET - 3 * DAY;
    let closings: Vec<_> = (1..=120).map(|id| (0, closing(id, at, at + id as i64))).collect();
    let master = office.terminal_with(MASTER, |t| t.closings = closings.clone());
    eventually("llegan todas", || results(&office).len() == 120);
    let since = master.with(|t| t.requests[0]);
    assert!((since - (unix() + OFFSET - 30 * DAY)).abs() < 60_000, "{since}"); // la primera vez, 30 días
    restart(&mut office, [master]);
    let master = office.terminal_with(MASTER, |t| t.closings = closings);
    eventually("pide otra vez", || master.with(|t| !t.requests.is_empty()));
    assert_eq!(master.with(|t| t.requests[0]), at + 120 - DAY); // un día antes de la última, en hora del bróker
    sleep(Duration::from_millis(1_500));
    assert_eq!((results(&office).len(), master.with(|t| t.requests.len())), (120, 1));
}

#[test]
fn a_missing_result_is_asked_again() {
    let office = Office::open();
    let [master, _a, _b] = office.staffed();
    master.with(|t| t.history_delay = 3_000);
    master.open(1, 0.001);
    eventually("se ve", || office.state(1) == "Discarded");
    let before = master.with(|t| t.requests.len());
    master.close(1);
    eventually("pregunta", || master.with(|t| t.requests.len()) > before);
    assert!(results(&office).is_empty());
    eventually("llega", || results(&office).len() == 1);
    let asked = master.with(|t| t.requests.len());
    assert!((2..=4).contains(&(asked - before)), "{asked}"); // cada 2 s, no en cada foto
    sleep(Duration::from_millis(600));
    assert_eq!(master.with(|t| t.requests.len()), asked); // ya no falta nada
}

#[test]
fn an_interrupted_recovery_loses_nothing() {
    let office = Office::open();
    // Las del segundo mensaje se cerraron mucho antes que las del primero.
    let now = unix() + OFFSET;
    let closings: Vec<_> =
        (1..=60).map(|id| (0, closing(id, now - 25 * DAY, now - if id <= 50 { HOUR } else { 20 * DAY }))).collect();
    let master = office.terminal_with(MASTER, |t| (t.closings, t.batches) = (closings.clone(), Some(1)));
    eventually("manda el primero", || master.with(|t| t.batches == Some(0)));
    master.open(100, 0.001);
    eventually("se ve", || office.state(100) != "");
    master.close(100);
    sleep(Duration::from_millis(1_000));
    assert_eq!(master.with(|t| t.requests.len()), 1); // un cierre nuevo no la sustituye
    let closings = master.with(|t| t.closings.clone());
    master.disconnect();
    let _master = office.terminal_with(MASTER, |t| t.closings = closings);
    let all: Vec<u64> = (1..=60).chain([100]).collect();
    eventually("llegan todas", || positions(&office, MASTER) == all);
}

#[test]
fn a_stopped_broker_clock_does_not_move_results_to_another_day() {
    // Con un desfase guardado, vale ese.
    let mut office = Office::open();
    let terminals = office.staffed();
    restart(&mut office, terminals);
    let friday = unix() + OFFSET - 2 * DAY;
    let stopped = |t: &mut Inside| {
        t.stopped_at = Some(friday);
        t.closings.push((0, closing(1, friday - HOUR, friday)));
    };
    let _master = office.terminal_with(MASTER, stopped);
    eventually("se guarda", || results(&office).len() == 1);
    assert_eq!(closed_at(&office, 1), friday - OFFSET);

    // Sin ninguno, espera a un precio nuevo.
    let office = Office::open();
    let master = office.terminal_with(MASTER, stopped);
    sleep(Duration::from_millis(1_600));
    assert!(master.with(|t| t.requests.is_empty()) && results(&office).is_empty() && count(&office, "clock") == 0);
    master.with(|t| t.stopped_at = None);
    eventually("se guarda", || results(&office).len() == 1);
    assert_eq!(closed_at(&office, 1), friday - OFFSET);
}

#[test]
fn copying_goes_on_if_results_and_notices_cannot_be_saved() {
    let office = Office::open();
    let [master, a, b] = office.staffed();
    office.db().execute_batch("DROP TABLE result; DROP TABLE notice; DROP TABLE clock").unwrap();
    for id in 1..=2 {
        master.open(id, 0.5);
        eventually("se copia", || office.state(id) == "Open");
        master.close(id);
        eventually("se cierra", || office.state(id) == "Closed");
        sleep(Duration::from_millis(500));
    }
    assert!(!master.closed() && !a.closed() && !b.closed());
    eventually("se dice", || office.logged("No se pudo guardar"));
}

#[test]
fn notices_are_kept_for_thirty_days() {
    let mut office = Office::open();
    let [master, _a, _b] = office.staffed();
    master.open(1, 0.001);
    eventually("se guarda", || count(&office, "notice WHERE text LIKE 'Operación 1 no copiada%'") > 0);
    office.stop();
    let (mut store, _) = Store::open(&office.dir.path().join("registro.sqlite")).unwrap();
    let kept = store.notices(100).unwrap();
    assert!(kept.iter().any(|(at, text)| text.starts_with("Operación 1 no copiada") && (at - unix()).abs() < 10_000), "{kept:?}");
    let now = unix() + 40 * DAY;
    store.save_notice(now - 30 * DAY - 1, "vieja").unwrap();
    store.save_notice(now - DAY, "ayer").unwrap();
    store.save_notice(now, "hoy").unwrap();
    assert_eq!(store.notices(100).unwrap(), [(now, "hoy".into()), (now - DAY, "ayer".into())]); // la última, primero
    assert_eq!(store.notices(1).unwrap(), [(now, "hoy".into())]);
}

// --- Registro ---

/// Un registro de la versión 2 con una operación copiada.
fn version_2() -> Office {
    let mut office = Office::open();
    let [master, _a, _b] = office.staffed();
    master.open(1, 0.5);
    eventually("se copia", || office.state(1) == "Open");
    master.close(1);
    eventually("se cierra", || office.state(1) == "Closed");
    office.stop();
    office.db().execute_batch("DROP TABLE result; DROP TABLE notice; DROP TABLE clock; PRAGMA user_version = 2").unwrap();
    office
}

/// Versión y contenido de `trade`.
fn trades(path: &Path) -> (i64, Vec<String>) {
    let db = rusqlite::Connection::open(path).unwrap();
    let mut query = db.prepare("SELECT concat_ws('|', master, position, slave, state, magic, updated_at, data) FROM trade").unwrap();
    let rows = query.query_map((), |r| r.get(0)).unwrap().map(Result::unwrap).collect();
    (db.pragma_query_value(None, "user_version", |r| r.get(0)).unwrap(), rows)
}

#[test]
fn a_version_2_record_is_converted_and_backed_up() {
    let mut office = version_2();
    let (path, backup) = (office.dir.path().join("registro.sqlite"), office.dir.path().join("registro-v2.sqlite"));
    let (_, before) = trades(&path);
    assert_eq!(before.len(), 2);
    std::fs::write(office.dir.path().join("registro-v2.sqlite.nuevo"), "a medias").unwrap(); // un corte anterior
    office.start(&[A, B]).unwrap();
    assert_eq!(trades(&path), (3, before.clone()));
    assert_eq!(trades(&backup), (2, before.clone()));
    assert_eq!((count(&office, "result"), count(&office, "notice"), count(&office, "clock")), (0, 0, 0));
    office.stop();

    // Una copia que ya existe no se toca.
    office.db().execute_batch("DROP TABLE result; DROP TABLE notice; DROP TABLE clock; DELETE FROM trade; PRAGMA user_version = 2").unwrap();
    office.start(&[A, B]).unwrap();
    assert_eq!(trades(&path), (3, vec![]));
    assert_eq!(trades(&backup), (2, before));
}

#[test]
fn a_failed_conversion_changes_nothing() {
    let mut office = version_2();
    let path = office.dir.path().join("registro.sqlite");
    let before = trades(&path);
    office.db().execute_batch("CREATE TABLE clock (x)").unwrap(); // la última que se crea
    assert!(office.start(&[A, B]).is_err());
    assert_eq!(trades(&path), before);
    let tables = "SELECT count(*) FROM sqlite_master WHERE name IN ('result', 'notice')";
    assert_eq!(office.db().query_row(tables, (), |r| r.get::<_, i64>(0)).unwrap(), 0);
}

#[test]
fn the_rules_ignore_results() {
    let mut office = Office::open();
    let [master, _a, _b] = office.staffed();
    master.open(1, 0.5);
    eventually("se copia", || office.state(1) == "Open");
    office.stop();
    let path = office.dir.path().join("registro.sqlite");
    let (mut store, before) = Store::open(&path).unwrap();
    assert_eq!(before.len(), 2);
    let copy = before[0].copy.as_ref().unwrap();
    let at = unix() + OFFSET;
    let closed = ClosedPosition { magic: Id(copy.magic.0), ..closing(1, at - HOUR, at) };
    for account in [MASTER, A, B] {
        store.save_results(AccountId(account), std::slice::from_ref(&closed), OFFSET).unwrap();
    }
    assert_eq!(count(&office, "result"), 3);
    let (_, after) = Store::open(&path).unwrap();
    assert_eq!(format!("{after:?}"), format!("{before:?}"));
}

#[test]
fn repeated_results_are_ignored_and_cents_are_rounded() {
    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("r.sqlite")).unwrap();
    assert_eq!(store.last_closed(ACCOUNT).unwrap(), None);
    let position = |id, closed_at, profit| ClosedPosition { profit, ..closing(id, 0, closed_at) };
    // En binario, 0,29 y 1,15 por cien quedan justo por debajo.
    let list = [position(1, 9 * HOUR, 0.29), position(2, 8 * HOUR, -1.15), position(3, 7 * HOUR, 14.16)];
    store.save_results(ACCOUNT, &list, OFFSET).unwrap();
    store.save_results(ACCOUNT, &[position(1, 20 * HOUR, 99.0)], OFFSET).unwrap();
    assert_eq!(store.last_closed(ACCOUNT).unwrap(), Some(7 * HOUR));
    assert_eq!(store.last_closed(AccountId(A)).unwrap(), None);
    let db = rusqlite::Connection::open(dir.path().join("r.sqlite")).unwrap();
    let mut query = db.prepare("SELECT profit FROM result ORDER BY position").unwrap();
    let cents: Vec<i64> = query.query_map((), |r| r.get(0)).unwrap().map(Result::unwrap).collect();
    assert_eq!(cents, [29, -115, 1416]);
}

// --- Qué se pide y cuándo ---

#[test]
fn the_offset_is_rounded_to_half_an_hour() {
    let unix = 1_798_000_000_000;
    let cases = [(7_200_350, Some(7_200_000)), (19_795_000, Some(19_800_000)), (-18_000_900, Some(-18_000_000)), (0, Some(0)),
        (14 * HOUR, Some(14 * HOUR)), (15 * HOUR, None), (-2 * DAY, None)];
    for (difference, expected) in cases {
        assert_eq!(offset(unix + difference, unix), expected, "{difference}");
    }
}

/// Una cuenta a la que se le mandan fotos, con el tiempo en milisegundos desde el principio.
struct Watched(Results);

const START: i64 = 1_798_000_000_000;

impl Watched {
    /// Con el desfase ya guardado y la última cerrada en `START`.
    fn new() -> Watched {
        let mut results = Results::default();
        results.connected(ACCOUNT, Some(START), Some(OFFSET));
        Watched(results)
    }

    fn snapshot(&mut self, at: u64, positions: &[u64], valid: bool, server_time: i64) -> Option<i64> {
        let position = |id: &u64| copier_core::Position {
            id: PositionId(*id),
            magic: copier_core::Magic(0),
            symbol: "GOLD".into(),
            side: Side::Buy,
            volume: Volume::lots(0.1),
            open_price: Price::new(1.0),
            sl: Price::new(0.0),
            tp: Price::new(0.0),
            opened_at: 0,
        };
        let snapshot = Snapshot {
            seq: 1,
            taken_at: at,
            valid,
            trading_allowed: true,
            server_time,
            balance: 0,
            positions: positions.iter().map(position).collect(),
            pending_orders: 0,
            in_flight: vec![],
            history: vec![],
        };
        match self.0.snapshot(ACCOUNT, &snapshot, at, START + at as i64)? {
            ToTerminal::ClosedSince { since } => Some(since),
            other => panic!("{other:?}"),
        }
    }

    /// Una foto normal; devuelve desde cuándo se pide, en hora del PC.
    fn see(&mut self, at: u64, positions: &[u64]) -> Option<i64> {
        self.snapshot(at, positions, true, START + at as i64 + OFFSET).map(|since| since - OFFSET)
    }

    /// Llega `closed` y se guarda.
    fn answer(&mut self, ids: &[u64], done: bool) {
        let positions = ids.iter().map(|id| closing(*id, 0, 0)).collect();
        if let Some((_, positions)) = self.0.received(ACCOUNT, positions, done) {
            self.0.closed(ACCOUNT, &positions);
        }
    }

    /// Ya terminada la recuperación inicial.
    fn recovered(positions: &[u64]) -> Watched {
        let mut watched = Watched::new();
        assert_eq!(watched.see(0, positions), Some(START - DAY));
        watched.answer(&[], true);
        watched
    }
}

#[test]
fn a_result_that_never_comes_is_asked_thirty_times_and_again_on_reconnection() {
    let mut watched = Watched::recovered(&[1]);
    let mut asked = 0;
    for at in (10_000..200_000).step_by(500) {
        if let Some(since) = watched.see(at, &[]) {
            assert!(since <= START + 9_500, "debe cubrir el cierre"); // se vio por última vez en 0
            asked += 1;
            watched.answer(&[], true);
        }
    }
    assert_eq!(asked, 30);
    // Se cerró mucho antes que la última conocida: la recuperación también la cubre.
    let later = START + 5 * DAY;
    watched.0.connected(ACCOUNT, Some(later), None);
    assert!(watched.see(300_000, &[]).unwrap() <= START);
    watched.answer(&[], true);
    assert!(watched.see(303_000, &[]).is_some());
    watched.answer(&[1], true);
    assert_eq!(watched.see(306_000, &[]), None);
}

#[test]
fn a_request_in_progress_is_never_replaced() {
    let mut watched = Watched::new();
    assert_eq!(watched.see(0, &[1, 2]), Some(START - DAY));
    watched.answer(&[50], false);
    for at in (500..60_000).step_by(500) {
        assert_eq!(watched.see(at, &[2]), None);
    }
    watched.answer(&[], true);
    // Falta la 1; mientras se espera su respuesta, se cierra la 2.
    let first = watched.see(60_500, &[2]).unwrap();
    assert_eq!(watched.see(63_000, &[]), None);
    watched.answer(&[], true);
    assert_eq!(watched.see(63_500, &[]), Some(first)); // desde la más antigua de las dos
    watched.answer(&[1, 2], true);
    assert_eq!(watched.see(66_000, &[]), None);
}

#[test]
fn a_recovery_that_could_not_be_saved_is_repeated() {
    let mut watched = Watched::new();
    assert_eq!(watched.see(0, &[]), Some(START - DAY));
    assert!(watched.0.received(ACCOUNT, vec![closing(1, 0, 0)], false).is_none()); // se guarda entera o nada
    let (offset, positions) = watched.0.received(ACCOUNT, vec![closing(2, 0, 0)], true).unwrap();
    assert_eq!((offset, positions.len()), (OFFSET, 2));
    assert_eq!(watched.see(3_000, &[]), Some(START - DAY)); // no se confirmó con `closed`
}

#[test]
fn a_position_missing_for_a_moment_is_not_asked() {
    let mut watched = Watched::recovered(&[1]);
    assert!(watched.see(3_000, &[]).is_some());
    watched.answer(&[], true);
    assert_eq!(watched.see(6_000, &[1]), None); // MT5 aún estaba sincronizando
    assert_eq!(watched.see(9_000, &[1]), None);
    assert_eq!(watched.snapshot(12_000, &[], false, 0), None); // una foto no válida no dice nada
    assert_eq!(watched.see(15_000, &[1]), None);
}

#[test]
fn only_a_running_clock_gives_the_offset() {
    let mut watched = Watched(Results::default());
    let friday = START - 7 * HOUR; // cerrado hace siete horas: el desfase falso sería posible
    watched.0.connected(ACCOUNT, None, None);
    assert_eq!(watched.snapshot(0, &[], true, friday - HOUR), None);
    // Al sincronizar, la hora salta hasta el último precio, que también es viejo.
    assert_eq!(watched.snapshot(1_000, &[], true, friday), None);
    assert_eq!(watched.snapshot(2_000, &[], true, friday), None);
    // Tras un corte, avanzar un poco no dice cuándo fue.
    assert_eq!(watched.snapshot(3_000, &[], false, friday), None);
    assert_eq!(watched.snapshot(4_000, &[], true, friday + 1_000), None);
    assert_eq!(watched.0.offset(ACCOUNT), None);
    // Vuelven los precios.
    assert_eq!(watched.snapshot(5_000, &[], true, START + 5_000 + OFFSET), None);
    let since = watched.snapshot(6_000, &[], true, START + 6_000 + OFFSET);
    assert_eq!((since, watched.0.offset(ACCOUNT)), (Some(START + 6_000 + OFFSET - 30 * DAY), Some(OFFSET)));
}
