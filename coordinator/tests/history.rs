//! El historial que ve el panel, desde el registro y de punta a punta.

#[allow(dead_code)] // cada archivo de pruebas usa una parte
mod common;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use common::*;
use coordinator::history::SideStatus::{Closed, NoData, NotCopied, Open as StillOpen};
use coordinator::history::{AccountSide, Accounts, Closer, Kind, Operation, SideStatus, operations};
use coordinator::protocol::{ClosedBy, ClosedPosition, Id};
use coordinator::store::{Moment, Store};
use copier_core::*;
use rusqlite::{Connection, params};
use serde_json::Value;

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;
/// El primer día de las pruebas, en hora del PC.
const START: i64 = 1_798_000_000_000;
const C: u64 = 2003;
const OLD_MASTER: u64 = 1009;

/// Un registro sin coordinador. Las horas que se le dan son del PC, contadas desde `START`.
struct Book {
    store: Store,
    db: Connection,
    _dir: tempfile::TempDir,
}

fn accounts(master: u64, slaves: &[u64]) -> Accounts {
    Accounts { master: AccountId(master), slaves: slaves.iter().map(|a| AccountId(*a)).collect() }
}

/// El `magic` de la copia de esa posición en esa cuenta.
fn magic(position: u64, slave: u64) -> u64 {
    position * 10_000 + slave
}

fn trade(position: u64, slave: Option<u64>, state: TradeState, reason: Option<Reason>, opened_at: i64) -> Trade {
    let copied = !matches!(state, TradeState::Ignored | TradeState::Discarded);
    let copy = slave.filter(|_| copied).map(|slave| Copy {
        slave: AccountId(slave),
        symbol: "GOLD".into(),
        magic: Magic(magic(position, slave)),
        requested: Volume::lots(0.01),
        created_at: 0,
        expires_at: 0,
        last_request: 1,
        confirmed: true,
        position: (state != TradeState::Rejected).then_some(PositionId(slave * 1_000 + position)),
        price: Some(Price::new(3644.12)),
        initial: Volume::lots(0.01),
        untraced_since: None,
        master_peak: Volume::lots(0.02),
        master_closed: false,
        sl: StopField::default(),
        tp: StopField::default(),
        stops: Request::default(),
        late_until: 0,
        reduction: None,
        skipped_volume: None,
        missing_in_slave: Missing::default(),
        missing_in_master: Missing::default(),
        closing: None,
    });
    Trade {
        id: TradeId { master: AccountId(MASTER), position: PositionId(position), slave: slave.map(AccountId) },
        state,
        reason,
        source: Source {
            symbol: "GOLD".into(),
            side: Side::Sell,
            volume: Volume::lots(0.02),
            price: Price::new(3644.02),
            opened_at: START + opened_at + OFFSET,
        },
        copy,
    }
}

impl Book {
    fn new() -> Book {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("r.sqlite");
        let (mut store, _) = Store::open(&path).unwrap();
        for account in [MASTER, A, B, C, OLD_MASTER] {
            store.save_offset(AccountId(account), OFFSET).unwrap();
        }
        Book { store, db: Connection::open(path).unwrap(), _dir: dir }
    }

    /// `updated_at` y los sucesos quedan en la hora de apertura.
    fn record(&mut self, trades: &[Trade]) {
        self.store.save(trades, Moment { detected_at: 1_000, decided_at: 1_001 }).unwrap();
        for t in trades {
            let at = t.source.opened_at - OFFSET;
            let id = params![t.id.position.0 as i64, at];
            self.db.execute("UPDATE trade SET updated_at = ?2 WHERE position = ?1", id).unwrap();
            self.db.execute("UPDATE trade_event SET at = ?2 WHERE position = ?1", id).unwrap();
        }
    }

    /// Se abrió una hora antes de cerrarse.
    fn close(&mut self, account: u64, position: u64, magic: u64, at: i64, by: ClosedBy, profit: f64) {
        let at = START + at + OFFSET;
        let closed = ClosedPosition { magic: Id(magic), closed_by: by, profit, ..closing(position, at - HOUR, at) };
        self.store.save_results(AccountId(account), &[closed], OFFSET).unwrap();
    }

    fn close_copy(&mut self, position: u64, slave: u64, at: i64, by: ClosedBy, profit: f64) {
        self.close(slave, slave * 1_000 + position, magic(position, slave), at, by, profit);
    }

    fn ask(&self, accounts: &Accounts, from: i64, to: i64) -> Vec<Operation> {
        operations(&self.db, accounts, START + from, START + to).unwrap()
    }

    /// El día `n` con las cuentas de siempre.
    fn day(&self, n: i64) -> Vec<Operation> {
        self.ask(&accounts(MASTER, &[A, B]), n * DAY, (n + 1) * DAY)
    }
}

fn brief(side: &AccountSide) -> (u64, SideStatus, Option<&str>) {
    (side.account.0, side.status, side.reason.as_deref())
}

fn briefs(operation: &Operation) -> Vec<(u64, SideStatus, Option<&str>)> {
    operation.sides.iter().map(brief).collect()
}

fn positions(operations: &[Operation]) -> Vec<u64> {
    operations.iter().map(|o| o.position.0).collect()
}

// --- Qué se cuenta de cada operación ---

#[test]
fn a_copied_trade_has_one_side_per_account_with_its_delay() {
    let mut book = Book::new();
    let closed = |slave| trade(1, Some(slave), TradeState::Closed, Some(Reason::ClosedByMaster), HOUR);
    // `timing` se crea al enviar.
    book.record(&[A, B].map(|slave| Trade { state: TradeState::Sent, ..closed(slave) }));
    book.record(&[closed(A), closed(B)]);
    book.store.answered(AccountId(A), Magic(magic(1, A)), 1_016).unwrap();
    book.store.answered(AccountId(B), Magic(magic(1, B)), 900).unwrap(); // tras reiniciar el PC, el contador es otro
    book.close(MASTER, 1, 0, 2 * HOUR, ClosedBy::User, 14.16);
    book.close_copy(1, A, 2 * HOUR + 50, ClosedBy::Expert, -3.2);
    book.close_copy(1, B, 2 * HOUR + 60, ClosedBy::Expert, 0.07);

    let list = book.day(0);
    let expected = serde_json::json!([{
        "position": "1", "account": "1001", "symbol": "GOLD", "side": "sell", "opened_at": START + HOUR, "kind": "master",
        "sides": [
            {"account": "1001", "position": "1", "status": "closed", "volume": 0.02, "price": 3644.02, "close_price": 3651.1,
             "closed_at": START + 2 * HOUR, "profit": 14.16, "closed_by": "user", "delay_ms": null, "reason": null},
            {"account": "2001", "position": "2001001", "status": "closed", "volume": 0.02, "price": 3644.02, "close_price": 3651.1,
             "closed_at": START + 2 * HOUR + 50, "profit": -3.2, "closed_by": "master", "delay_ms": 16, "reason": "ClosedByMaster"},
            {"account": "2002", "position": "2002001", "status": "closed", "volume": 0.02, "price": 3644.02, "close_price": 3651.1,
             "closed_at": START + 2 * HOUR + 60, "profit": 0.07, "closed_by": "master", "delay_ms": null, "reason": "ClosedByMaster"},
        ],
    }]);
    assert_eq!(serde_json::to_value(&list).unwrap(), expected);
}

#[test]
fn each_account_can_have_its_own_reason() {
    let mut book = Book::new();
    let skipped = |slave, reason| trade(1, Some(slave), TradeState::Discarded, Some(reason), HOUR);
    book.record(&[skipped(A, Reason::SlaveNotFree), skipped(B, Reason::BelowMinimum)]);
    book.close(MASTER, 1, 0, 2 * HOUR, ClosedBy::User, 1.0);
    let expected = [(MASTER, Closed, None), (A, NotCopied, Some("SlaveNotFree")), (B, NotCopied, Some("BelowMinimum"))];
    assert_eq!(briefs(&book.day(0)[0]), expected);
}

#[test]
fn a_common_reason_appears_in_every_slave() {
    let mut book = Book::new();
    book.record(&[trade(1, None, TradeState::Ignored, Some(Reason::Late), HOUR)]);
    book.close(MASTER, 1, 0, 2 * HOUR, ClosedBy::Tp, 1.0);
    // También en las que se añadieron después.
    let list = book.ask(&accounts(MASTER, &[A, B, C]), 0, DAY);
    let late = |slave| (slave, NotCopied, Some("Late"));
    assert_eq!(briefs(&list[0]), [(MASTER, Closed, None), late(A), late(B), late(C)]);
}

#[test]
fn a_trade_the_copier_never_saw_says_off() {
    let mut book = Book::new();
    book.close(MASTER, 1, 0, 2 * HOUR, ClosedBy::Sl, -5.0);
    let list = book.day(0);
    assert_eq!((list.len(), list[0].kind, list[0].opened_at), (1, Kind::Master, START + HOUR));
    assert_eq!(briefs(&list[0]), [(MASTER, Closed, None), (A, NotCopied, Some("Off")), (B, NotCopied, Some("Off"))]);
}

#[test]
fn a_manual_slave_position_is_foreign() {
    let mut book = Book::new();
    book.close(A, 77, 0, 2 * HOUR, ClosedBy::Expert, 5.0);
    book.close(B, 77, 123, 3 * HOUR, ClosedBy::User, 6.0); // de otro programa, y con el mismo número
    let list = book.day(0);
    assert_eq!(list.iter().map(|o| (o.account.0, o.kind)).collect::<Vec<_>>(), [(B, Kind::Foreign), (A, Kind::Foreign)]);
    assert_eq!(briefs(&list[1]), [(A, Closed, None)]);
    assert_eq!((list[1].sides[0].closed_by, list[1].sides[0].profit), (Some(Closer::Other), Some(5.0)));
}

#[test]
fn closed_by_says_who() {
    use ClosedBy::*;
    let mut book = Book::new();
    let cases = [
        (User, Closer::User, Closer::User, Closer::User),
        (Sl, Closer::Sl, Closer::Sl, Closer::Sl),
        (Tp, Closer::Tp, Closer::Tp, Closer::Tp),
        (StopOut, Closer::StopOut, Closer::StopOut, Closer::StopOut),
        (Other, Closer::Other, Closer::Other, Closer::Other),
        (Expert, Closer::Panel, Closer::Master, Closer::Panel),
    ];
    // Un cierre del EA en una copia, según por qué la cerraron las reglas. Los demás no dependen de eso.
    for (position, (by, ..)) in (1..).zip(cases) {
        let state = TradeState::Closed;
        book.record(&[
            trade(position, Some(A), state, Some(Reason::ClosedByMaster), HOUR),
            trade(position, Some(B), state, Some(Reason::ClosedByUser), HOUR),
        ]);
        book.close(MASTER, position, 0, 2 * HOUR, by, 1.0);
        [A, B].into_iter().for_each(|slave| book.close_copy(position, slave, 2 * HOUR, by, 1.0));
    }
    let list = book.day(0);
    assert_eq!(list.len(), cases.len());
    for (position, (by, master, a, b)) in (1..).zip(cases) {
        let operation = list.iter().find(|o| o.position.0 == position).unwrap();
        let who: Vec<_> = operation.sides.iter().map(|s| s.closed_by.unwrap()).collect();
        assert_eq!(who, [master, a, b], "{by:?}");
    }
}

#[test]
fn an_expert_the_rules_did_not_ask_to_close_is_another_program() {
    let mut book = Book::new();
    book.record(&[trade(1, Some(A), TradeState::Closed, Some(Reason::ClosedInSlave), HOUR)]);
    book.close_copy(1, A, 2 * HOUR, ClosedBy::Expert, 1.0);
    assert_eq!(book.day(0)[0].sides[1].closed_by, Some(Closer::Other));
}

#[test]
fn a_registered_trade_without_result_says_no_data() {
    let mut book = Book::new();
    book.record(&[
        trade(1, Some(A), TradeState::Closed, Some(Reason::ClosedByMaster), HOUR),
        trade(1, Some(B), TradeState::Rejected, Some(Reason::Broker), HOUR),
    ]);
    let list = book.day(0); // sin ninguna fecha de cierre, cuenta el día en que se abrió
    let expected = [(MASTER, NoData, None), (A, NoData, Some("ClosedByMaster")), (B, NotCopied, Some("Broker"))];
    assert_eq!(briefs(&list[0]), expected);
    let copy = &list[0].sides[1];
    assert_eq!((copy.position, copy.volume, copy.price), (Some(Id(2001001)), Some(0.01), Some(3644.12)));
    assert_eq!((copy.close_price, copy.closed_at, copy.profit, copy.closed_by), (None, None, None, None));
    assert!(book.day(1).is_empty() && book.day(-1).is_empty());
}

#[test]
fn an_unfinished_copy_is_open_on_any_day() {
    let mut book = Book::new();
    book.record(&[
        trade(1, Some(A), TradeState::Open, None, HOUR),
        trade(1, Some(B), TradeState::Discarded, Some(Reason::SlaveNotFree), HOUR),
    ]);
    let expected = [(MASTER, StillOpen, None), (A, StillOpen, None), (B, NotCopied, Some("SlaveNotFree"))];
    assert_eq!(briefs(&book.day(0)[0]), expected);
    assert_eq!(briefs(&book.day(5)[0]), expected);
    // La maestra ya cerró y la copia aún no.
    book.record(&[trade(1, Some(A), TradeState::Closing, Some(Reason::ClosedByMaster), HOUR)]);
    book.close(MASTER, 1, 0, 2 * HOUR, ClosedBy::User, 1.0);
    let expected = [(MASTER, Closed, None), (A, StillOpen, Some("ClosedByMaster")), (B, NotCopied, Some("SlaveNotFree"))];
    assert_eq!(briefs(&book.day(5)[0]), expected);
}

#[test]
fn a_late_copy_of_a_rejected_trade_keeps_its_money() {
    let mut book = Book::new();
    book.record(&[trade(1, Some(A), TradeState::Rejected, Some(Reason::NoTrace), HOUR)]);
    book.close_copy(1, A, DAY + HOUR, ClosedBy::Expert, -2.5);
    let list = book.day(1);
    assert_eq!((list.len(), list[0].kind), (1, Kind::Master));
    let copy = &list[0].sides[1];
    assert_eq!((brief(copy), copy.profit), ((A, Closed, Some("NoTrace")), Some(-2.5)));
}

// --- Cuáles entran ---

#[test]
fn sides_closed_on_different_days_are_both_found() {
    let mut book = Book::new();
    book.record(&[A, B].map(|slave| trade(1, Some(slave), TradeState::Closed, Some(Reason::ClosedInSlave), HOUR)));
    book.close_copy(1, A, DAY + HOUR, ClosedBy::Sl, 1.0);
    book.close_copy(1, B, 2 * DAY + HOUR, ClosedBy::Tp, 2.0);
    book.close(MASTER, 1, 0, 4 * DAY, ClosedBy::User, 3.0);
    let dates = [4 * DAY, DAY + HOUR, 2 * DAY + HOUR].map(|at| Some(START + at));
    for day in [1, 2, 4] {
        let list = book.day(day);
        assert_eq!(list[0].sides.iter().map(|s| s.closed_at).collect::<Vec<_>>(), dates, "{day}");
    }
    // Ni el día en que se abrió, ni aquel en que no cerró nadie. El final no entra.
    assert!([0, 3, 5].into_iter().all(|day| book.day(day).is_empty()));
}

#[test]
fn an_uncopied_trade_is_found_when_opened_and_when_closed() {
    let mut book = Book::new();
    book.record(&[trade(1, None, TradeState::Discarded, Some(Reason::SymbolNotConfigured), HOUR)]);
    assert_eq!(briefs(&book.day(0)[0])[0], (MASTER, NoData, None));
    let closed = closing(1, START + HOUR + OFFSET, START + 3 * DAY + OFFSET);
    let unseen = closing(2, START + HOUR + OFFSET, START + 3 * DAY + OFFSET);
    book.store.save_results(AccountId(MASTER), &[closed, unseen], OFFSET).unwrap();
    for (day, expected) in [(0, vec![2, 1]), (1, vec![]), (2, vec![]), (3, vec![2, 1])] {
        assert_eq!(positions(&book.day(day)), expected, "{day}");
    }
}

#[test]
fn the_most_recent_goes_first() {
    let mut book = Book::new();
    for position in [3, 1, 2] {
        book.record(&[trade(position, Some(A), TradeState::Open, None, HOUR)]); // a la vez
    }
    book.close(B, 9, 0, 4 * HOUR, ClosedBy::User, 1.0);
    book.close(MASTER, 8, 0, HOUR + 5, ClosedBy::User, 1.0);
    assert_eq!(positions(&book.day(0)), [9, 3, 2, 1, 8]);
}

// --- Otras cuentas y registros viejos ---

#[test]
fn only_configured_accounts_are_shown() {
    let mut book = Book::new();
    book.record(&[A, B].map(|slave| trade(1, Some(slave), TradeState::Closed, Some(Reason::ClosedByMaster), HOUR)));
    book.close(MASTER, 1, 0, 2 * HOUR, ClosedBy::User, 1.0);
    book.close_copy(1, A, 2 * HOUR, ClosedBy::Expert, 2.0);
    book.close_copy(1, B, 2 * HOUR, ClosedBy::Expert, 3.0);
    book.close(B, 77, 0, 2 * HOUR, ClosedBy::User, 4.0);
    let profits = |accounts: &Accounts| -> Vec<Vec<(u64, f64)>> {
        let list = book.ask(accounts, 0, DAY);
        list.iter().map(|o| o.sides.iter().map(|s| (s.account.0, s.profit.unwrap())).collect()).collect()
    };
    // Sin B, y con C, que entonces no estaba.
    assert_eq!(profits(&accounts(MASTER, &[C, A])), [[(MASTER, 1.0), (A, 2.0)]]);
    // Con otra maestra, las copias no se pierden.
    let list = profits(&accounts(OLD_MASTER, &[A, B]));
    assert_eq!(list, [vec![(B, 4.0)], vec![(A, 2.0), (B, 3.0)]]);
    // Ni si la maestra y una seguidora se cambian el papel.
    assert_eq!(profits(&accounts(A, &[MASTER])), [[(MASTER, 1.0), (A, 2.0)]]);
}

#[test]
fn what_another_master_did_not_copy_is_left_out() {
    let mut book = Book::new();
    book.record(&[trade(1, None, TradeState::Ignored, Some(Reason::Late), HOUR)]);
    book.close(MASTER, 1, 0, 2 * HOUR, ClosedBy::User, 1.0);
    assert!(book.ask(&accounts(OLD_MASTER, &[A, B]), 0, DAY).is_empty());
}

#[test]
fn trades_from_the_first_versions_are_described() {
    // Versión 1: cada operación iba a una sola seguidora, o a ninguna.
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("r.sqlite");
    let old = Connection::open(&path).unwrap();
    old.execute_batch(
        "CREATE TABLE trade (master INTEGER, position INTEGER, slave INTEGER, state TEXT, magic INTEGER, updated_at INTEGER,
             data TEXT, PRIMARY KEY (master, position));
         CREATE TABLE trade_event (id INTEGER PRIMARY KEY, master INTEGER, position INTEGER, at INTEGER, state TEXT, reason TEXT);
         CREATE TABLE timing (magic INTEGER PRIMARY KEY, detected_at INTEGER, decided_at INTEGER, received_at INTEGER, answered_at INTEGER);
         PRAGMA user_version = 1;",
    )
    .unwrap();
    let copied = trade(1, Some(A), TradeState::Closed, Some(Reason::ClosedByMaster), HOUR);
    let skipped = trade(2, None, TradeState::Discarded, Some(Reason::SlaveNotFree), 2 * HOUR);
    for trade in [copied, skipped] {
        let mut data = serde_json::to_value(&trade).unwrap();
        data["id"].as_object_mut().unwrap().remove("slave");
        let data = data.to_string().replace("SlaveNotFree", "NoFreeSlave"); // su nombre de entonces
        let slave = trade.id.slave.map(|a| a.0 as i64);
        let magic = trade.copy.as_ref().map(|c| c.magic.0 as i64);
        let (position, at) = (trade.id.position.0 as i64, trade.source.opened_at - OFFSET + 40);
        let row = params![MASTER as i64, position, slave, format!("{:?}", trade.state), magic, at, data];
        old.execute("INSERT INTO trade VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)", row).unwrap();
        let row = params![MASTER as i64, position, at];
        old.execute("INSERT INTO trade_event (master, position, at, state) VALUES (?1, ?2, ?3, 'Sent')", row).unwrap();
    }
    drop(old);
    let (mut store, _) = Store::open(&path).unwrap();
    let db = Connection::open(&path).unwrap();
    let ask = |slaves: &[u64]| operations(&db, &accounts(MASTER, slaves), START, START + DAY).unwrap();

    let list = ask(&[B, A]);
    let free = |slave| (slave, NotCopied, Some("SlaveNotFree"));
    assert_eq!(briefs(&list[0]), [(MASTER, NoData, None), free(B), free(A)]);
    assert_eq!(briefs(&list[1]), [(MASTER, NoData, None), (A, NoData, Some("ClosedByMaster"))]); // de B no se sabe nada
    // Sin conocer aún la hora del bróker, vale la hora a la que se vio.
    let opened = |list: &[Operation]| list.iter().map(|o| o.opened_at - START).collect::<Vec<_>>();
    assert_eq!(opened(&list), [2 * HOUR + 40, HOUR + 40]);
    store.save_offset(AccountId(MASTER), OFFSET).unwrap();
    assert_eq!(opened(&ask(&[A, B])), [2 * HOUR, HOUR]);
}

// --- Cada resultado, una sola vez ---

/// Lo que suma el historial del periodo y lo que suma `result`, en céntimos. Ninguna posición puede repetirse.
fn totals(book: &Book, accounts: &Accounts, from: i64, to: i64) -> (i64, i64) {
    let list = book.ask(accounts, from, to);
    let sides: Vec<&AccountSide> = list.iter().flat_map(|o| &o.sides).collect();
    let mut seen = std::collections::BTreeSet::new();
    for side in sides.iter().filter(|s| s.position.is_some()) {
        assert!(seen.insert((side.account.0, side.position.unwrap().0)), "repetida: {side:?}");
    }
    let range = START + from..START + to;
    let shown = sides.iter().filter(|s| s.closed_at.is_some_and(|at| range.contains(&at)));
    let shown = shown.map(|s| (s.profit.unwrap() * 100.0).round() as i64).sum();
    let all = std::iter::once(accounts.master).chain(accounts.slaves.iter().copied());
    let query = "SELECT coalesce(sum(profit), 0) FROM result WHERE account = ?1 AND closed_at >= ?2 AND closed_at < ?3";
    let sum = |a: AccountId| book.db.query_row(query, params![a.0 as i64, range.start, range.end], |r| r.get::<_, i64>(0)).unwrap();
    (shown, all.map(sum).sum())
}

/// La posición 2001001 es la copia de la 1 en A y, al cambiarse los papeles, otra operación de la maestra.
fn swapped(book: &mut Book, state: TradeState, others: &[Trade]) -> Accounts {
    book.record(&[trade(1, Some(A), state, Some(Reason::ClosedByMaster), HOUR)]);
    let mut again = trade(2_001_001, Some(MASTER), TradeState::Ignored, Some(Reason::Settling), HOUR);
    again.id.master = AccountId(A);
    book.record(&[again]);
    for other in others {
        let mut other = other.clone();
        other.id.master = AccountId(A);
        book.record(&[other]);
    }
    accounts(A, &[MASTER, B])
}

#[test]
fn a_copy_that_became_a_master_trade_counts_once() {
    let mut book = Book::new();
    let roles = swapped(&mut book, TradeState::Closed, &[]);
    book.close_copy(1, A, 2 * HOUR, ClosedBy::User, 5.0);
    assert_eq!(totals(&book, &roles, 0, DAY), (500, 500));
    let list = book.ask(&roles, 0, DAY);
    assert_eq!((positions(&list), brief(&list[0].sides[1])), (vec![1], (A, Closed, Some("ClosedByMaster"))));
}

#[test]
fn a_copy_that_became_a_master_trade_is_not_repeated_without_result() {
    for state in [TradeState::Open, TradeState::Closed] {
        let mut book = Book::new();
        let roles = swapped(&mut book, state, &[]);
        assert_eq!(positions(&book.ask(&roles, 0, DAY)), [1], "{state:?}");
    }
}

#[test]
fn its_own_copies_keep_their_money() {
    let mut book = Book::new();
    let own = trade(2_001_001, Some(B), TradeState::Closed, Some(Reason::ClosedByMaster), HOUR);
    let roles = swapped(&mut book, TradeState::Closed, &[own]);
    book.close_copy(1, A, 2 * HOUR, ClosedBy::User, 5.0);
    book.close_copy(2_001_001, B, 2 * HOUR, ClosedBy::Expert, 3.0);
    assert_eq!(totals(&book, &roles, 0, DAY), (800, 800));
    let list = book.ask(&roles, 0, DAY);
    let kept = list.iter().find(|o| o.position.0 == 2_001_001).unwrap();
    let expected = [(MASTER, NotCopied, Some("Settling")), (B, Closed, Some("ClosedByMaster"))];
    assert_eq!(briefs(kept), expected);
}

#[test]
fn two_results_with_the_same_magic_are_both_shown() {
    let mut book = Book::new();
    book.record(&[trade(1, Some(A), TradeState::Closed, Some(Reason::ClosedInSlave), HOUR)]);
    book.close(A, 5, magic(1, A), 2 * HOUR, ClosedBy::User, 7.0); // va antes por número
    book.close_copy(1, A, 2 * HOUR, ClosedBy::User, 1.0);
    // Y otra copia de la que no se llegó a conocer la posición.
    book.record(&[trade(2, Some(B), TradeState::Rejected, Some(Reason::NoTrace), HOUR)]);
    book.close(B, 8, magic(2, B), 2 * HOUR, ClosedBy::User, 2.0);
    book.close(B, 9, magic(2, B), 2 * HOUR, ClosedBy::User, 4.0);
    assert_eq!(totals(&book, &accounts(MASTER, &[A, B]), 0, DAY), (1_400, 1_400));
    let list = book.day(0);
    let copy = list.iter().find(|o| o.position.0 == 1).unwrap().sides.iter().find(|s| s.account.0 == A).unwrap();
    assert_eq!((copy.position, copy.profit), (Some(Id(2_001_001)), Some(1.0)));
    let mut foreign: Vec<_> = list.iter().filter(|o| o.kind == Kind::Foreign).map(|o| o.position.0).collect();
    foreign.sort();
    assert_eq!(foreign, [5, 9]);
}

#[test]
fn finishing_a_copy_that_was_closing_does_not_change_who_closed_it() {
    let mut book = Book::new();
    let finished = |slave| trade(1, Some(slave), TradeState::Closed, Some(Reason::FinishedByUser), HOUR);
    let closing = |slave, master_closed| {
        let mut trade = finished(slave);
        let copy = trade.copy.as_mut().unwrap();
        (copy.closing, copy.master_closed) = (Some(Closing { since: 0, warnings: 0, retry: Retry::default() }), master_closed);
        trade
    };
    // Por la maestra, sin estar cerrándose, y porque el usuario la mandó cerrar desde el panel.
    book.record(&[closing(A, true), finished(B), closing(C, false)]);
    [A, B, C].into_iter().for_each(|slave| book.close_copy(1, slave, 2 * HOUR, ClosedBy::Expert, 1.0));
    let list = book.ask(&accounts(MASTER, &[A, B, C]), 0, DAY);
    let who: Vec<_> = list[0].sides.iter().map(|s| s.closed_by).collect();
    assert_eq!(who, [None, Some(Closer::Master), Some(Closer::Other), Some(Closer::Panel)]);
}

#[test]
fn a_master_known_to_be_closed_is_not_open() {
    let mut book = Book::new();
    let mut closing = trade(1, Some(A), TradeState::Closing, Some(Reason::ClosedByMaster), HOUR);
    closing.copy.as_mut().unwrap().master_closed = true;
    book.record(&[closing]);
    assert_eq!(briefs(&book.day(0)[0]), [(MASTER, NoData, None), (A, StillOpen, Some("ClosedByMaster"))]);
}

#[test]
fn every_result_is_counted_exactly_once() {
    let mut book = Book::new();
    let own = trade(2_001_001, Some(B), TradeState::Closed, Some(Reason::ClosedByMaster), HOUR);
    swapped(&mut book, TradeState::Closed, &[own]);
    book.close(MASTER, 1, 0, 2 * HOUR, ClosedBy::User, 0.1);
    book.close_copy(1, A, DAY + HOUR, ClosedBy::User, 0.2);
    book.close_copy(2_001_001, B, 2 * DAY + HOUR, ClosedBy::Expert, -0.4);
    book.close(A, 5, magic(1, A), 2 * HOUR, ClosedBy::User, 0.8); // el mismo `magic`
    book.record(&[A, B].map(|slave| trade(2, Some(slave), TradeState::Closed, Some(Reason::ClosedByMaster), 3 * HOUR)));
    book.close(MASTER, 2, 0, DAY, ClosedBy::Tp, 1.6);
    book.close_copy(2, A, DAY - 1, ClosedBy::Expert, 3.2);
    book.close_copy(2, B, 2 * DAY, ClosedBy::Sl, -6.4);
    book.record(&[trade(3, Some(B), TradeState::Rejected, Some(Reason::NoTrace), HOUR)]);
    book.close(B, 8, magic(3, B), DAY + 5, ClosedBy::User, 12.8);
    book.close(B, 9, magic(3, B), DAY + 6, ClosedBy::User, 25.6);
    book.record(&[trade(4, None, TradeState::Ignored, Some(Reason::Late), HOUR)]);
    book.close(MASTER, 4, 0, DAY + 7, ClosedBy::User, 51.2);
    book.record(&[trade(5, Some(A), TradeState::Open, None, HOUR)]);
    book.close(MASTER, 6, 0, 2 * DAY + 8, ClosedBy::User, 102.4); // no la vio
    [A, B, C, OLD_MASTER].into_iter().for_each(|x| book.close(x, 77, 0, DAY + 9, ClosedBy::User, 204.8));

    let configured = [
        accounts(MASTER, &[A, B]),
        accounts(A, &[MASTER, B]),
        accounts(B, &[A]),
        accounts(OLD_MASTER, &[B, C, A]),
        accounts(MASTER, &[C]),
        accounts(C, &[MASTER, OLD_MASTER, A, B]),
    ];
    for accounts in &configured {
        for (from, to) in [(0, 1), (1, 2), (2, 3), (0, 3), (1, 3), (5, 6)] {
            let (shown, expected) = totals(&book, accounts, from * DAY, to * DAY);
            assert_eq!(shown, expected, "{accounts:?}, {from}..{to}");
        }
    }
}

// --- Rapidez ---

/// Dos años de operaciones, cada una copiada en tres seguidoras, y otras tantas a mano.
fn years() -> Book {
    let book = Book::new();
    let template = serde_json::to_string(&trade(1, Some(A), TradeState::Closed, Some(Reason::ClosedByMaster), 0)).unwrap();
    book.db
        .execute_batch(&format!(
            "BEGIN;
             CREATE TEMP TABLE n AS WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000) SELECT i FROM n;
             CREATE TEMP TABLE s (slave); INSERT INTO s VALUES ({A}), ({B}), ({C});
             INSERT INTO trade SELECT {MASTER}, i, slave, 'Closed', i * 10000 + slave, {START} + i * {gap},
                 json_set('{template}', '$.id.position', i, '$.id.slave', slave, '$.copy.slave', slave,
                          '$.copy.magic', i * 10000 + slave, '$.copy.position', i + slave * 100000, '$.source.opened_at', {START} + i * {gap} + {OFFSET}) FROM n, s;
             INSERT INTO trade_event (master, position, slave, at, state) SELECT master, position, slave, updated_at, state FROM trade;
             INSERT INTO timing SELECT magic, 1000, 1001, 1005, 1016 FROM trade;
             INSERT INTO result SELECT slave, position + slave * 100000, magic, 'GOLD', 'buy', 0.01, 1, updated_at, 2,
                 updated_at + 1000, 1416, 'expert' FROM trade;
             INSERT INTO result SELECT {MASTER}, i, 0, 'GOLD', 'buy', 0.01, 1, {START} + i * {gap}, 2,
                 {START} + i * {gap} + 900, 1416, 'user' FROM n;
             INSERT INTO result SELECT {A}, i, 0, 'GOLD', 'buy', 0.01, 1, {START} + i * {gap}, 2,
                 {START} + i * {gap} + 900, 1416, 'user' FROM n;
             COMMIT;",
            gap = 730 * DAY / 5_000,
        ))
        .unwrap();
    book
}

#[test]
fn thousands_of_rows_are_read_quickly() {
    let book = years();
    let accounts = accounts(MASTER, &[A, B, C]);
    for (name, from, to, expected) in
        [("un día", 729, 730, 13), ("30 días", 700, 730, 411), ("366 días", 364, 730, 5_013), ("un día antiguo", 10, 11, 14)]
    {
        let started = Instant::now();
        let list = book.ask(&accounts, from * DAY, to * DAY);
        let elapsed = started.elapsed();
        println!("{name}: {} operaciones en {elapsed:?}", list.len());
        assert!(list.len().abs_diff(expected) <= 2, "{name}: {}", list.len());
        assert!(elapsed < Duration::from_secs(5), "{name}: {elapsed:?}"); // sin optimizar y con otras pruebas a la vez
    }
}

// --- De punta a punta ---

/// Un panel que solo lee respuestas. Los mensajes de otro tipo se saltan.
fn panel(office: &Office, read_only: bool) -> Raw {
    let mut raw = office.raw();
    raw.send(&format!("{{\"type\":\"panel\",\"version\":2,\"key\":\"k\",\"read_only\":{read_only}}}\n"));
    raw
}

fn history(raw: &mut Raw, id: &str, from: i64, to: i64) {
    raw.send(&format!("{{\"type\":\"request\",\"id\":\"{id}\",\"action\":\"history\",\"from\":{from},\"to\":{to}}}\n"));
}

fn reply(raw: &mut Raw) -> Value {
    loop {
        let line = raw.receive();
        assert_ne!(line, "", "no contestó");
        let message: Value = serde_json::from_str(&line).unwrap();
        if message["type"] == "reply" {
            return message;
        }
    }
}

/// Las operaciones del último día.
fn today(raw: &mut Raw) -> Vec<Operation> {
    history(raw, "h", unix() - DAY, unix() + HOUR);
    let answer = reply(raw);
    assert_eq!((&answer["id"], &answer["ok"], &answer["error"]), (&"h".into(), &true.into(), &Value::Null));
    serde_json::from_value(answer["data"].clone()).unwrap()
}

#[test]
fn a_real_trade_goes_from_open_to_closed_in_the_history() {
    let office = Office::open();
    let [master, a, _b] = office.staffed();
    let mut panel = panel(&office, true);
    assert_eq!(today(&mut panel), []);
    master.open(1, 0.5);
    eventually("se copia", || office.state(1) == "Open");
    let list = today(&mut panel);
    assert_eq!(briefs(&list[0]), [(MASTER, StillOpen, None), (A, StillOpen, None), (B, StillOpen, None)]);
    a.with(|t| t.open_by_hand(77));
    master.close(1);
    eventually("se cierra", || {
        let list = today(&mut panel);
        list[0].sides.iter().all(|s| s.status == Closed)
    });
    let list = today(&mut panel);
    for side in &list[0].sides {
        assert_eq!((side.profit, side.volume), (Some(14.16), Some(0.5)));
        // El simulador responde 200 ms después de recibir la orden.
        assert_eq!(side.delay_ms.is_some_and(|ms| (200..1_500).contains(&ms)), side.account.0 != MASTER, "{side:?}");
        assert!((side.closed_at.unwrap() - unix()).abs() < 5 * 60_000);
    }
    a.with(|t| t.reduce(77, 0.0));
    eventually("la ajena", || today(&mut panel).iter().any(|o| o.position.0 == 77 && o.kind == Kind::Foreign));
}

#[test]
fn history_does_not_wait_for_the_engine() {
    let mut office = Office::open();
    let mut book = {
        office.stop();
        Store::open(&office.dir.path().join("registro.sqlite")).unwrap().0
    };
    book.save_results(AccountId(MASTER), &[closing(7, unix() - HOUR, unix())], 0).unwrap();
    // El motor mira el reloj en cada vuelta: con esto se queda parado ahí.
    let gate = Arc::new(Mutex::new(()));
    let (clock, inner) = (office.clock.clone(), gate.clone());
    office.clock = Arc::new(move || {
        if std::thread::current().name() == Some("motor") {
            drop(inner.lock().unwrap());
        }
        clock()
    });
    office.start(&[A, B]).unwrap();
    let mut before = panel(&office, false);
    assert!(before.receive().contains("\"state\""));

    let blocked = gate.lock().unwrap();
    std::thread::sleep(Duration::from_millis(300));
    before.send("{\"type\":\"request\",\"id\":\"c\",\"action\":\"chart\",\"symbols\":[]}\n");
    assert_eq!(positions(&today(&mut before)), [7]); // antes que la de `chart`, que sí lo espera
    let mut after = panel(&office, true);
    assert_eq!(positions(&today(&mut after)), [7]);
    let mut stranger = office.raw();
    stranger.send("{\"type\":\"panel\",\"version\":2,\"key\":\"otra\",\"read_only\":true}\n");
    history(&mut stranger, "x", 0, DAY);
    std::thread::sleep(Duration::from_millis(300));
    drop(blocked);
    assert_eq!(reply(&mut before)["id"], "c");
    assert!(stranger.receive().contains("\"refused\"")); // sin la clave, nada de historial
    assert_eq!(stranger.receive(), "");
}

#[test]
fn a_bad_range_is_refused() {
    let office = Office::open();
    let mut panel = panel(&office, false);
    let mut ask = |from, to| {
        history(&mut panel, "h", from, to);
        let answer = reply(&mut panel);
        (answer["ok"].as_bool().unwrap(), answer["error"].as_str().unwrap_or_default().to_string())
    };
    assert_eq!(ask(0, 366 * DAY), (true, String::new()));
    assert_eq!(ask(0, 366 * DAY + 1), (false, "Se pueden consultar 366 días como mucho".into()));
    assert_eq!(ask(5, 5), (false, "Las fechas no son válidas".into()));
}

#[test]
fn an_unreadable_record_is_explained_without_details() {
    let office = Office::open();
    let mut panel = panel(&office, false);
    let ask = |panel: &mut Raw| {
        history(panel, "h", 0, DAY);
        reply(panel).to_string()
    };
    office.db().execute_batch("ALTER TABLE result RENAME TO hidden").unwrap();
    for _ in 0..2 {
        let answer = ask(&mut panel);
        assert!(answer.contains("\"error\":\"No se pudo leer el historial\"") && answer.contains("\"ok\":false"), "{answer}");
    }
    eventually("el detalle, en la consola", || office.logged("no such table"));
    let told = office.log.lock().unwrap().iter().filter(|l| l.contains("No se pudo leer el historial")).count();
    assert_eq!(told, 1);
    office.db().execute_batch("ALTER TABLE hidden RENAME TO result").unwrap();
    assert!(ask(&mut panel).contains("\"ok\":true"));
}

#[test]
fn a_record_from_a_newer_version_says_so() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("r.sqlite");
    let (mut store, _) = Store::open(&path).unwrap();
    store.save(&[trade(1, Some(A), TradeState::Discarded, Some(Reason::Paused), HOUR)], Moment { detected_at: 0, decided_at: 0 }).unwrap();
    drop(store);
    let db = Connection::open(&path).unwrap();
    let data = || db.query_row("SELECT data FROM trade", (), |r| r.get::<_, String>(0)).unwrap();
    db.execute("UPDATE trade SET data = replace(data, 'Paused', 'Futuro')", ()).unwrap();
    let before = data();
    let error = Store::open(&path).err().unwrap().to_string();
    assert!(error.contains("la guardó una versión más nueva del programa. No se ha cambiado nada"), "{error}");
    assert!(error.contains(&path.display().to_string()) && error.contains("Usa esa versión") && error.contains("sin copias abiertas"), "{error}");
    assert!(!error.contains("variant") && !error.contains("expected"), "{error}");
    assert_eq!(data(), before);
    // Un registro dañado es otra cosa.
    db.execute("UPDATE trade SET data = '{'", ()).unwrap();
    assert!(!Store::open(&path).err().unwrap().to_string().contains("más nueva"));
}

/// Tal como las guardó el coordinador anterior a las pausas: una copia con un cambio y un recorte en
/// curso, otra cerrándose y una sin copiar.
const BEFORE_PAUSES: &str = include_str!("data/before_pauses.jsonl");

#[test]
fn trades_saved_before_the_pauses_are_still_followed() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("r.sqlite");
    drop(Store::open(&path).unwrap());
    let db = Connection::open(&path).unwrap();
    for data in BEFORE_PAUSES.lines() {
        let id = &serde_json::from_str::<Value>(data).unwrap()["id"];
        let row = params![id["position"].as_i64(), id["slave"].as_i64(), data];
        db.execute("INSERT INTO trade VALUES (1001, ?1, ?2, '', NULL, 0, ?3)", row).unwrap();
    }
    let (mut store, trades) = Store::open(&path).unwrap();
    let states: Vec<_> = trades.iter().map(|t| (t.id.position.0, t.id.slave.unwrap().0, t.state)).collect();
    let expected = [(1, A, TradeState::Open), (1, B, TradeState::Closing), (2, A, TradeState::Discarded)];
    assert_eq!(states, expected);
    // Los motivos nuevos también se guardan y se leen.
    let new = [
        Trade { reason: Some(Reason::ClosedByUser), ..trades[1].clone() },
        Trade { reason: Some(Reason::Paused), ..trades[2].clone() },
    ];
    let state = State::restore(settings(&[(A, "modo = \"mismo\""), (B, "modo = \"mismo\"")], "GOLD").rules, trades, 0).unwrap();
    let copy = |n: usize| state.trades().nth(n).unwrap().copy.clone().unwrap();
    assert!(copy(0).sl.change.is_some() && copy(0).reduction.is_some() && copy(1).closing.is_some());
    assert_eq!(state.tracked(AccountId(A)), [Track::Position(PositionId(2_001_001))]);
    store.save(&new, Moment { detected_at: 0, decided_at: 0 }).unwrap();
    let reasons: Vec<_> = Store::open(&path).unwrap().1.iter().map(|t| t.reason).collect();
    assert_eq!(reasons, [None, Some(Reason::ClosedByUser), Some(Reason::Paused)]);
}
