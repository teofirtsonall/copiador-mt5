//! El coordinador visto desde fuera: qué órdenes salen, qué se guarda y qué se avisa.

#[allow(dead_code)] // cada archivo de pruebas usa una parte
mod common;
use std::thread::sleep;
use std::time::Duration;

use common::*;
use coordinator::protocol::*;

#[test]
fn a_trade_is_copied_to_every_slave_followed_and_closed() {
    let office = Office::open();
    let [master, a, b] = office.staffed();
    let both = |check: fn(&mut Inside) -> bool| a.with(check) && b.with(check);
    master.open(1, 0.5);
    eventually("las copias se abren", || office.state(1) == "Open");
    assert!(both(|t| (t.positions[0].volume, t.positions[0].sl) == (0.5, 3590.0)));

    master.with(|t| t.positions[0].sl = 3595.0);
    eventually("el SL se copia", || both(|t| t.positions[0].sl == 3595.0));
    master.with(|t| t.reduce(1, 0.2));
    eventually("el cierre parcial se copia", || both(|t| t.positions[0].volume == 0.2));
    master.close(1);
    eventually("las copias se cierran", || office.state(1) == "Closed");
    assert!(both(|t| t.positions.is_empty()));

    let db = office.db();
    for account in [A, B] {
        let mut query = db.prepare("SELECT state FROM trade_event WHERE slave = ?1 ORDER BY id").unwrap();
        let states: Vec<String> = query.query_map([account as i64], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        assert_eq!(states, ["Sent", "Open", "Closing", "Closed"]);
    }
    let ordered = "SELECT count(*), min(detected_at <= decided_at AND decided_at <= received_at AND received_at < answered_at) FROM timing";
    assert_eq!(db.query_row(ordered, (), |r| Ok((r.get(0)?, r.get(1)?))).unwrap(), (2, true));
}

#[test]
fn a_second_trade_while_the_first_is_open_is_discarded_with_its_reason() {
    let office = Office::open();
    let [master, a, b] = office.staffed();
    master.open(1, 0.1);
    eventually("la primera se copia en las dos", || office.state(1) == "Open");
    master.open(2, 0.1);
    eventually("la segunda se descarta", || office.state(2) == "Discarded");
    assert_eq!((a.with(|t| t.positions.len()), b.with(|t| t.positions.len())), (1, 1));
    let reasons = "SELECT count(*), min(reason), max(reason) FROM trade_event WHERE position = 2";
    let expected = (2, "SlaveNotFree".to_string(), "SlaveNotFree".to_string());
    assert_eq!(office.db().query_row(reasons, (), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap(), expected);
    eventually("un solo aviso, en la maestra", || {
        master.with(|t| t.alerts.iter().filter(|a| a.contains("2 no copiada en 2001, 2002")).count() == 1)
    });
}

#[test]
fn after_a_crash_an_unanswered_order_is_not_sent_again() {
    let mut office = Office::open();
    let [master, a, b] = office.staffed();
    [&a, &b].into_iter().for_each(|x| x.with(|t| t.frozen = true));
    master.open(1, 0.5);
    eventually("llega la orden", || [&a, &b].iter().all(|x| x.with(|t| !t.orders.is_empty())));
    assert_eq!(office.state(1), "Sent"); // guardada antes de salir
    office.stop();
    [master, a, b].into_iter().for_each(Terminal::disconnect);

    office.start(&[A, B]).unwrap();
    let [master, a, b] = [MASTER, A, B].map(|x| office.terminal(x));
    master.open(1, 0.5);
    sleep(Duration::from_millis(1_600));
    assert!(a.with(|t| t.orders.is_empty()) && b.with(|t| t.orders.is_empty()));
    // La orden sí se había ejecutado: el EA la encuentra por su `magic`.
    let magic: i64 = office.db().query_row("SELECT magic FROM trade WHERE slave = 2001", (), |r| r.get(0)).unwrap();
    a.open(77, 0.5);
    a.with(|t| {
        t.positions[0].magic = Id(magic as u64);
        t.history[0].magic = Id(magic as u64);
    });
    eventually("se reconoce la copia", || office.state_in(A, 1) == "Open");
    master.close(1);
    eventually("y se cierra", || office.state_in(A, 1) == "Closed");
    assert_eq!(office.state_in(B, 1), "Unknown"); // la otra sigue sin rastro
}

#[test]
fn a_connection_that_does_not_match_the_configuration_is_refused() {
    let office = Office::open();
    type Change = fn(&mut Hello);
    let cases: [(&str, Change); 9] = [
        ("versión", |h| h.version = 2),
        ("clave", |h| h.key = "otra".into()),
        ("configuración", |h| h.account = Id(9)),
        ("servidor", |h| h.server = "Real".into()),
        ("papel", |h| h.role = Role::Master),
        ("demo", |h| h.demo = false),
        ("hedging", |h| h.hedging = false),
        ("divisa", |h| h.currency = "EUR".into()),
        ("", |_| {}),
    ];
    for (expected, change) in cases {
        let mut hello = hello(A);
        change(&mut hello);
        let mut raw = office.raw();
        raw.send(&line(&FromTerminal::Hello(hello)));
        let answer = raw.receive();
        if expected.is_empty() {
            assert_eq!(answer, "{\"type\":\"welcome\",\"version\":3,\"symbols\":[\"GOLD\"]}\n");
            continue;
        }
        assert!(answer.contains("refused") && answer.contains(expected), "{expected}: {answer}");
        assert_eq!(raw.receive(), "", "{expected}: debía cerrarse");
    }
}

/// Cada cuenta real se autoriza por separado: marcar una no abre la puerta a las demás.
#[test]
fn a_real_account_connects_only_if_the_configuration_says_so() {
    let marked = common::config(&[(A, "modo = \"mismo\""), (B, "modo = \"mismo\"")], "GOLD")
        .replacen(&format!("cuenta = {A}\n"), &format!("cuenta = {A}\nreal = true\n"), 1);
    let office = Office::with(marked, common::print_to);
    let answer = |account, demo| {
        let mut raw = office.raw();
        raw.send(&line(&FromTerminal::Hello(Hello { demo, ..hello(account) })));
        raw.receive()
    };
    assert!(answer(A, false).contains("welcome"));
    let refused = answer(B, false);
    assert!(refused.contains("refused") && refused.contains("real = true"), "{refused}");
}

#[test]
fn a_second_terminal_for_the_same_account_is_refused_while_the_first_works() {
    let office = Office::open();
    let first = office.terminal(A);
    eventually("la primera funciona", || first.with(|t| t.acks > 0));
    let try_second = || {
        let mut raw = office.raw();
        raw.send(&line(&FromTerminal::Hello(hello(A))));
        raw.receive()
    };
    assert!(try_second().contains("ya está conectada"));
    first.with(|t| t.muted = true);
    sleep(Duration::from_millis(700)); // más de 3 s sin fotos
    assert!(try_second().contains("welcome"));
    eventually("la primera se cierra", || first.closed());
}

#[test]
fn a_broken_client_only_loses_its_own_connection() {
    let office = Office::open();
    let good = office.terminal(A);
    let snapshot = include_str!("../../protocol/from_terminal.jsonl").lines().nth(2).unwrap().to_string() + "\n";
    for garbage in ["basura\n".to_string(), "{\"type\":\"nada\"}\n".into(), snapshot, "x".repeat(2_000_000)] {
        let mut raw = office.raw();
        raw.send(&garbage[..garbage.len().min(1_100_000)]);
        while !raw.receive().is_empty() {}
    }
    let before = good.with(|t| t.acks);
    eventually("la otra sigue", || good.with(|t| t.acks > before + 2));
    assert!(!good.closed());
}

#[test]
fn logging_into_another_account_drops_the_terminal() {
    let office = Office::open();
    let a = office.terminal(A);
    eventually("funciona", || a.with(|t| t.acks > 0));
    a.with(|t| t.account = B);
    eventually("se cierra", || a.closed());
    assert!(office.logged("cambió de cuenta"));
}

#[test]
fn a_lost_terminal_is_reported_where_it_can_be_seen() {
    let office = Office::open();
    let [master, a, b] = office.staffed();
    a.with(|t| t.muted = true);
    eventually("la maestra avisa", || master.with(|t| t.alerts.iter().any(|x| x.contains("2001 no responde"))));
    assert!(b.with(|t| t.alerts.is_empty()));
    master.disconnect();
    eventually("avisan las seguidoras", || b.with(|t| t.alerts.iter().any(|x| x.contains("1001 no responde"))));
}

#[test]
fn closes_made_while_the_slave_was_away_are_applied_on_return() {
    let office = Office::open();
    let [master, a, _b] = office.staffed();
    master.open(1, 0.5);
    eventually("se abre", || office.state(1) == "Open");
    let (positions, history) = a.with(|t| (t.positions.clone(), t.history.clone()));
    a.disconnect();
    master.close(1);
    eventually("queda pendiente; la otra se cierra", || office.state(1) == "Closing Closed");
    let a = office.terminal(A);
    a.with(|t| (t.positions, t.history) = (positions, history));
    eventually("se cierra", || office.state(1) == "Closed");
    assert!(a.with(|t| t.positions.is_empty()));
}

#[test]
fn it_refuses_to_start_if_an_account_with_an_open_copy_was_removed() {
    let mut office = Office::open();
    let [master, _a, _b] = office.staffed();
    master.open(1, 0.5);
    eventually("se abre", || office.state(1) == "Open");
    office.stop();
    let error = office.start(&[B]).unwrap_err().to_string();
    assert!(error.contains("2001") && error.contains("operación 1"), "{error}");
}

#[test]
fn the_user_can_see_and_end_a_stuck_trade() {
    let office = Office::open();
    let [master, a, _b] = office.staffed();
    master.open(1, 0.5);
    eventually("se abre", || office.state(1) == "Open");
    let command = |text: &str| office.coordinator.as_ref().unwrap().command(text);
    let status = command("estado");
    assert!(status.contains("2001") && status.contains("operación 1"), "{status}");
    assert!(command("terminar 1 2001").contains("confirmar"));
    command("terminar 1 2001 confirmar");
    eventually("se niega: la copia sigue ahí", || office.logged("sigue abierta"));
    assert_eq!(office.state(1), "Open");
    a.with(|t| {
        t.positions.clear();
        t.history.clear();
    });
    sleep(Duration::from_millis(200));
    command("terminar 1 2001 confirmar");
    eventually("termina solo en esa cuenta", || office.state(1) == "Closed Open");
    assert!(command("terminar 5 2001 confirmar").contains("No hay"));
    assert!(command("hola").contains("estado"));
}

#[test]
fn if_the_record_cannot_be_written_nothing_is_sent_and_it_stops() {
    let mut office = Office::open();
    let [master, a, b] = office.staffed();
    office.db().execute_batch("DROP TABLE trade_event").unwrap();
    master.open(1, 0.5);
    eventually("se cierran las conexiones", || master.closed() && a.closed() && b.closed());
    assert!(a.with(|t| t.orders.is_empty()) && b.with(|t| t.orders.is_empty()));
    assert!(office.coordinator.take().unwrap().wait().is_err());
}

#[test]
fn a_blocked_console_does_not_stop_the_copies() {
    // Seleccionar texto en la consola de Windows puede detener lo que se escribe en ella.
    let blocked: fn(_) -> Print = |_| Box::new(|_| sleep(Duration::from_secs(3_600)));
    let office = Office::with(config(&[(A, "modo = \"mismo\"")], "GOLD"), blocked);
    let (master, a) = (office.terminal(MASTER), office.terminal(A));
    sleep(Duration::from_millis(1_300));
    master.open(1, 0.5);
    eventually("se copia", || a.with(|t| t.positions.len() == 1));
    std::mem::forget(office); // su hilo de consola no terminará nunca
}

#[test]
fn an_open_copy_is_followed_even_if_its_symbol_was_removed() {
    let mut office = Office::open();
    let [master, a, b] = office.staffed();
    master.open(1, 0.5);
    eventually("se abre", || office.state(1) == "Open");
    let (positions, history) = a.with(|t| (t.positions.clone(), t.history.clone()));
    office.stop();
    [master, a, b].into_iter().for_each(Terminal::disconnect);
    let same = "modo = \"mismo\"";
    office.start_with(config(&[(A, same), (B, same)], "EURUSD"), print_to).unwrap();
    let a = office.terminal(A);
    a.with(|t| (t.positions, t.history) = (positions, history));
    eventually("pide los datos del símbolo", || a.with(|t| t.asked == ["EURUSD", "GOLD"]));
}

#[test]
fn impossible_numbers_only_close_that_connection() {
    let office = Office::open();
    let [master, a, _b] = office.staffed();
    master.open(1, 0.5);
    eventually("se abre", || office.state(1) == "Open");
    master.with(|t| t.positions[0].opened_at = i64::MIN);
    eventually("se cierra", || master.closed());
    assert!(!a.closed() && office.logged("número imposible"));
}

#[test]
fn impossible_profits_only_close_that_connection() {
    let office = Office::open();
    let [master, a, b] = office.staffed();
    master.open(1, 0.5);
    eventually("se abre", || office.state(1) == "Open");
    let examples: Vec<_> = include_str!("../../protocol/from_terminal.jsonl").lines().collect();
    let [closed, candles, managed] = examples[6..] else { panic!() };
    // Con números posibles se aceptan y la conexión sigue.
    [closed, candles, managed].iter().for_each(|line| master.send(line));
    let before = master.with(|t| t.acks);
    eventually("la maestra sigue", || master.with(|t| t.acks > before + 3));

    a.with(|t| t.positions[0].profit = 1e300);
    eventually("cae por la foto", || a.closed());
    assert!(!master.closed() && !b.closed() && office.logged("número imposible"));
    b.send(&closed.replace("14.16", "1e300"));
    eventually("cae por el cierre", || b.closed());
    assert!(!master.closed());
    master.send(&candles.replace("3645.2", "1e300"));
    eventually("cae por las velas", || master.closed());
}

#[test]
fn both_prices_and_the_reception_are_recorded() {
    let office = Office::open();
    let [master, a, _b] = office.staffed();
    a.with(|t| (t.mute_results, t.slippage) = (true, 0.25));
    master.open(1, 0.5);
    eventually("se abre", || office.state(1) == "Open");
    let db = office.db();
    let prices = "SELECT json_extract(data, '$.source.price'), json_extract(data, '$.copy.price') FROM trade WHERE slave = 2001";
    let prices: (i64, i64) = db.query_row(prices, (), |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!(prices, (360_000_000_000, 360_025_000_000));
    // La respuesta se perdió, pero la recepción consta.
    let times = "SELECT received_at IS NOT NULL, answered_at IS NULL FROM timing JOIN trade USING (magic) WHERE slave = 2001";
    assert_eq!(db.query_row(times, (), |r| Ok((r.get(0)?, r.get(1)?))).unwrap(), (true, true));
}

#[test]
fn lot_modes_and_manual_positions_are_respected() {
    let lots = [(A, "modo = \"multiplicador\", factor = 0.5"), (B, "modo = \"proporcional\"")];
    let office = Office::with(config(&lots, "GOLD"), print_to);
    let [master, a, b] = office.staffed();
    b.with(|t| t.balance = 250.0);
    a.open(900, 1.0); // manual: ocupa la cuenta
    eventually("se avisa", || office.logged("posición 900"));
    sleep(Duration::from_millis(100));
    master.open(1, 0.4);
    eventually("solo la otra, a un cuarto", || b.with(|t| t.positions.first().is_some_and(|p| p.volume == 0.1)));
    assert_eq!(office.state_in(A, 1), "Discarded");
    assert!(a.with(|t| t.orders.is_empty() && t.positions[0].volume == 1.0));
    a.close(900);
    master.close(1);
    eventually("se cierra", || office.state_in(B, 1) == "Closed");
    sleep(Duration::from_millis(200));
    master.open(2, 0.4);
    let volume = |x: &Terminal| x.with(|t| t.positions.first().map(|p| p.volume));
    eventually("las dos, cada una con su lote", || (volume(&a), volume(&b)) == (Some(0.2), Some(0.1)));
}

#[test]
fn an_empty_first_list_after_reconnecting_changes_nothing() {
    let office = Office::open();
    let [master, a, b] = office.staffed();
    master.open(1, 0.5);
    eventually("se abre", || office.state(1) == "Open");
    for terminal in [&master, &a] {
        terminal.with(|t| t.invalid = true);
        sleep(Duration::from_millis(100));
        terminal.with(|t| (t.invalid, t.blank) = (false, true));
        sleep(Duration::from_millis(300));
        terminal.with(|t| t.blank = false);
    }
    sleep(Duration::from_millis(300));
    assert_eq!(office.state(1), "Open");
    assert_eq!((a.with(|t| t.orders.len()), b.with(|t| t.orders.len())), (1, 1));
}

#[test]
fn a_lost_answer_to_a_partial_close_does_not_repeat_it() {
    let office = Office::open();
    let [master, a, _b] = office.staffed();
    master.open(1, 0.5);
    eventually("se abre", || office.state(1) == "Open");
    a.with(|t| t.frozen = true);
    master.with(|t| t.reduce(1, 0.2));
    eventually("llega la orden", || a.with(|t| t.orders.len() == 2));
    master.with(|t| t.reduce(1, 0.1));
    sleep(Duration::from_millis(1_000));
    a.with(|t| assert_eq!(t.orders.len(), 2));
    a.with(|t| {
        t.frozen = false;
        let order = t.orders[1].clone();
        t.execute(order, 0);
    });
    eventually("al verse aplicado, sigue el siguiente", || a.with(|t| t.positions[0].volume == 0.1));
}

#[test]
fn a_record_from_the_previous_version_is_converted() {
    let mut office = Office::open();
    let [master, a, b] = office.staffed();
    master.open(1, 0.5);
    eventually("se abre", || office.state(1) == "Open");
    let (positions, history) = a.with(|t| (t.positions.clone(), t.history.clone()));
    let magic = positions[0].magic.0;
    office.stop();
    [master, a, b].into_iter().for_each(Terminal::disconnect);
    // Como lo dejaba la versión 1: la copia abierta en A y otra operación sin copiar.
    office.db().execute_batch("
        DELETE FROM trade WHERE slave = 2002; DELETE FROM trade_event WHERE slave = 2002;
        ALTER TABLE trade RENAME TO t; ALTER TABLE trade_event RENAME TO e; ALTER TABLE timing RENAME TO g;
        CREATE TABLE trade (master INTEGER NOT NULL, position INTEGER NOT NULL, state TEXT NOT NULL, slave INTEGER,
            magic INTEGER, updated_at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (master, position));
        CREATE TABLE trade_event (id INTEGER PRIMARY KEY, master INTEGER NOT NULL, position INTEGER NOT NULL,
            at INTEGER NOT NULL, state TEXT NOT NULL, reason TEXT);
        CREATE TABLE timing (magic INTEGER PRIMARY KEY, detected_at INTEGER NOT NULL, decided_at INTEGER NOT NULL,
            received_at INTEGER, answered_at INTEGER);
        INSERT INTO trade SELECT master, position, state, slave, magic, updated_at,
            json_set(json_remove(data, '$.id.slave'), '$.copy.turn', 1) FROM t;
        INSERT INTO trade SELECT master, 2, 'Discarded', NULL, NULL, updated_at,
            json_set(data, '$.id.position', 2, '$.state', 'Discarded', '$.reason', 'NoFreeSlave', '$.copy', json('null')) FROM trade;
        INSERT INTO trade_event SELECT id, master, position, at, state, reason FROM e;
        INSERT INTO timing SELECT * FROM g;
        DROP TABLE t; DROP TABLE e; DROP TABLE g; DROP TABLE result; DROP TABLE notice; DROP TABLE clock; PRAGMA user_version = 1;").unwrap();

    office.start(&[A, B]).unwrap();
    assert!(office.dir.path().join("registro-v1.sqlite").exists());
    assert_eq!((office.state_in(A, 1), office.state(2)), ("Open".into(), "Discarded".into()));
    let saved = "SELECT magic, (SELECT count(*) FROM trade_event WHERE slave = 2001), (SELECT count(*) FROM timing) FROM trade WHERE position = 1";
    assert_eq!(office.db().query_row(saved, (), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap(), (magic as i64, 2, 2));
    // Sigue vigilando la copia: al cerrar la maestra, se cierra.
    let [master, a] = [MASTER, A].map(|x| office.terminal(x));
    a.with(|t| (t.positions, t.history) = (positions, history));
    master.open(1, 0.5);
    sleep(Duration::from_millis(300));
    master.close(1);
    eventually("se cierra", || office.state_in(A, 1) == "Closed");
    assert!(a.with(|t| t.positions.is_empty()));
}
