//! Lo que el panel pide sobre las posiciones: mover y cerrar en la maestra, y cerrar una copia.
//! Lo dudoso se rechaza, y nada se envía dos veces.

#[allow(dead_code)] // cada archivo de pruebas usa una parte
mod common;
use std::thread::sleep;
use std::time::Duration;

use common::*;
use coordinator::file::Change;
use coordinator::manage::{self, validate};
use coordinator::protocol::{FromTerminal, Id, Manage, ManageAction, Position, Symbol, WireSide, line};

const BUSY: &str = "Espera a que termine el cambio anterior.";
const UNCONFIRMED: &str = "No se ha podido confirmar. Mira el SL que muestra la cuenta antes de repetir.";
const UNCONFIRMED_CLOSE: &str = "No se ha podido confirmar. Mira si la posición sigue abierta en la cuenta antes de repetir.";
const WAITING: &str = "La maestra aún espera la respuesta del bróker a la petición anterior, y otro cambio podría deshacerla. \
                       No se ha enviado nada. Espera hasta un minuto para moverla. Cerrarla sí puedes.";
const DOWN: &str = "La maestra no responde. No se ha enviado nada.";
const REPEATED: &str = "Esa petición ya se recibió: no se repite.";
const NO_MANAGE: &str = "falta la autorización «Maestra: autorizo mover y cerrar desde el panel» en los parámetros del EA";

fn ok() -> (bool, String) {
    (true, String::new())
}

fn no(text: &str) -> (bool, String) {
    (false, text.into())
}

fn request(id: &str, action: &str) -> String {
    format!(r#"{{"type":"request","id":"{id}","action":{action}}}"#)
}

/// `values`: `"sl":3595.0`.
fn change(id: &str, position: u64, values: &str) -> String {
    request(id, &format!(r#""move","position":"{position}",{values}"#))
}

fn close(id: &str, position: u64) -> String {
    request(id, &format!(r#""close","position":"{position}""#))
}

fn close_copy(id: &str, position: u64, account: u64) -> String {
    request(id, &format!(r#""close_copy","position":"{position}","account":"{account}""#))
}

/// Lo manda hasta que se acepta. Con el disco cargado el motor se atrasa guardando copias, y rechaza sin enviar nada:
/// a cinco veces la velocidad, su foto es vieja a los 0,6 s y la petición, a 1 s.
fn accepted(panel: &Panel, id: &str, request: impl Fn(&str) -> String) -> String {
    let mut tries = 0;
    let mut wanted = String::new();
    eventually("se acepta", || {
        tries += 1;
        wanted = format!("{id}{tries}");
        panel.send(&request(&wanted));
        let (ok, error) = panel.reply(&wanted);
        assert!(ok || error == DOWN || error == manage::TOO_LATE, "{error}");
        ok
    });
    wanted
}

/// La operación 1 abierta en las tres cuentas, y un panel.
fn copied() -> (Office, [Terminal; 3], Panel) {
    let office = Office::open();
    let terminals = office.staffed();
    let panel = Panel::open(&office, false);
    terminals[0].open(1, 0.5);
    eventually("se copia", || {
        let state = office.state(1);
        assert!(!state.contains("Ignored") && !state.contains("Discarded"), "no se copió: {:?}", office.log.lock().unwrap());
        state == "Open"
    });
    eventually("se ve", || panel.shows(|s| s.accounts.iter().all(|a| a.positions.len() == 1)));
    (office, terminals, panel)
}

fn manages(terminal: &Terminal) -> Vec<Manage> {
    terminal.with(|t| t.manages.clone())
}

fn levels(terminal: &Terminal) -> Vec<(f64, f64)> {
    terminal.with(|t| t.positions.iter().map(|p| (p.sl, p.tp)).collect())
}

fn notices(panel: &Panel) -> Vec<String> {
    panel.states().last().map(|s| s.notices.iter().map(|n| n.text.clone()).collect()).unwrap_or_default()
}

/// Da tiempo a que saliera algo más. Son 2 s del reloj de las pruebas.
fn a_moment() {
    sleep(Duration::from_millis(400));
}

/// Hasta que la maestra no manda una foto posterior, no se le pide otra cosa.
fn next_photo() {
    sleep(Duration::from_millis(100));
}

// --- Mover ---

#[test]
fn moving_the_stop_reaches_the_master_and_then_the_copies() {
    let (_office, terminals, panel) = copied();
    panel.send(&change("m", 1, r#""sl":3595.0"#));
    assert_eq!((panel.reply("m"), panel.outcome("m")), (ok(), ok()));
    for terminal in &terminals {
        eventually("tiene el SL nuevo", || levels(terminal) == [(3595.0, 3620.0)]);
    }
    assert_eq!(manages(&terminals[0]).len(), 1);
    assert!(terminals[1..].iter().all(|t| manages(t).is_empty()));
    eventually("se ve", || panel.shows(|s| s.master_order.is_none() && s.accounts.iter().all(|a| a.positions[0].sl == 3595.0)));
}

#[test]
fn only_the_changed_field_travels() {
    let (office, [master, ..], panel) = copied();
    let before = (office.clock)();
    panel.send(&change("sl", 1, r#""sl":3595.0"#));
    assert_eq!(panel.outcome("sl"), ok());
    let Manage { action, expires_at, .. } = manages(&master).remove(0);
    assert_eq!(action, ManageAction::Change { position: Id(1), sl: Some(3595.0), tp: None });
    assert!((before + 5_000..=(office.clock)() + 5_000).contains(&expires_at));
    // Un valor que la maestra ya tiene no viaja, aunque lo mande el panel.
    eventually("se ve", || panel.shows(|s| s.accounts[0].positions[0].sl == 3595.0));
    panel.send(&change("tp", 1, r#""sl":3595.0,"tp":3630.0"#));
    assert_eq!(panel.outcome("tp"), ok());
    assert_eq!(manages(&master)[1].action, ManageAction::Change { position: Id(1), sl: None, tp: Some(3630.0) });
    assert_eq!(levels(&master), [(3595.0, 3630.0)]);
}

fn position(side: WireSide, current: f64) -> Position {
    let (symbol, id) = ("GOLD".to_string(), Id(1));
    Position { id, magic: Id(0), symbol, side, volume: 0.5, price: 3600.0, sl: 0.0, tp: 0.0, opened_at: 0, current, profit: 0.0 }
}

#[test]
fn a_stop_on_the_wrong_side_is_refused_before_sending() {
    let (buy, sell) = (position(WireSide::Buy, 3600.0), position(WireSide::Sell, 3600.0));
    let check = |p: &Position, sl: Option<f64>, tp: Option<f64>| validate(p, sl, tp).err().unwrap_or_default();
    let below = "En una compra, el SL debe quedar por debajo del precio.";
    let above = "En una compra, el TP debe quedar por encima del precio.";
    let sell_above = "En una venta, el SL debe quedar por encima del precio.";
    let sell_below = "En una venta, el TP debe quedar por debajo del precio.";
    for price in [3600.0, 3600.01] {
        assert_eq!(check(&buy, Some(price), None), below);
        assert_eq!(check(&sell, None, Some(price)), sell_below);
    }
    for price in [3600.0, 3599.99] {
        assert_eq!(check(&buy, None, Some(price)), above);
        assert_eq!(check(&sell, Some(price), None), sell_above);
    }
    assert_eq!(check(&buy, Some(3599.99), Some(3600.01)), "");
    assert_eq!(check(&sell, Some(3600.01), Some(3599.99)), "");
    assert_eq!(check(&buy, Some(0.0), Some(0.0)), "");
    assert_eq!(check(&sell, Some(0.0), Some(0.0)), "");
    assert_eq!(check(&buy, None, None), "Falta el SL o el TP nuevo.");
    for impossible in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -1.0, 1e300] {
        assert_eq!(check(&buy, Some(impossible), None), "El SL no es un precio posible.", "{impossible}");
        assert_eq!(check(&sell, None, Some(impossible)), "El TP no es un precio posible.", "{impossible}");
    }
    // Sin precio no se sabe en qué lado queda, pero quitarlo se puede.
    let blind = position(WireSide::Buy, 0.0);
    assert_eq!(check(&blind, None, Some(3700.0)), "La maestra no tiene precio de GOLD.");
    assert_eq!(check(&blind, None, Some(0.0)), "");

    let (_office, [master, ..], panel) = copied();
    panel.send(&change("m", 1, r#""sl":3600.0"#));
    assert_eq!(panel.reply("m"), no(below));
    a_moment();
    assert!(manages(&master).is_empty() && panel.outcomes("m").is_empty());
}

#[test]
fn zero_removes_the_stop() {
    let (_office, terminals, panel) = copied();
    panel.send(&change("m", 1, r#""sl":0"#));
    assert_eq!(panel.outcome("m"), ok());
    for terminal in &terminals {
        eventually("ya no tiene SL", || levels(terminal) == [(0.0, 3620.0)]);
    }
}

#[test]
fn a_doubtful_change_is_refused() {
    let (_office, [master, ..], panel) = copied();
    let not_understood = "No se entiende la petición";
    let cases = [
        (r#""sl":3590.0"#, "La maestra ya tiene ese SL."),
        (r#""sl":3590.0,"tp":3620.0"#, "La maestra ya tiene ese SL y ese TP."),
        (r#""tp":3620.0"#, "La maestra ya tiene ese TP."),
        (r#""sl":3595.005"#, "El SL no es un precio posible de GOLD: va de 0,01 en 0,01."),
        (r#""tp":3625.001"#, "El TP no es un precio posible de GOLD: va de 0,01 en 0,01."),
        (r#""sl":-1"#, "El SL no es un precio posible."),
        (r#""sl":1e-9"#, "El SL no es un precio posible."), // al redondearlo sería cero, que es quitarlo
        (r#""sl":3595.0,"tp":1e-9"#, "El TP no es un precio posible."),
        (r#""sl":null"#, not_understood), // ¿quitarlo o no tocarlo?
        (r#""sl":3595.0,"tp":null"#, not_understood),
        (r#""sl":3595.0,"volume":0.1"#, not_understood),
        (r#""sl":"3595""#, not_understood),
        (r#""sl":1e999"#, not_understood),
    ];
    for (n, (values, expected)) in cases.iter().enumerate() {
        panel.send(&change(&format!("m{n}"), 1, values));
        let id = if values.contains("1e999") { String::new() } else { format!("m{n}") }; // ni siquiera es JSON válido
        assert_eq!(panel.reply(&id), no(expected), "{values}");
    }
    panel.send(&request("nada", r#""move","position":"1""#));
    assert_eq!(panel.reply("nada"), no("Falta el SL o el TP nuevo."));
    panel.send(&change("otra", 2, r#""sl":3595.0"#));
    assert_eq!(panel.reply("otra"), no("Esa posición ya no está abierta en la maestra."));
    panel.send(&request("sin cuenta", r#""pause","paused":true"#)); // ¿todas, o se le olvidó cuál?
    assert_eq!(panel.reply("sin cuenta"), no(not_understood));
    panel.send(&change("", 1, r#""sl":3595.0"#));
    eventually("sin id tampoco", || panel.all(|m| serde_json::to_string(m).ok().filter(|m| m.contains(r#""id":"""#))).len() == 2);
    a_moment();
    assert!(manages(&master).is_empty());
}

#[test]
fn the_price_must_be_one_of_the_symbol() {
    let symbol = |digits: u32, tick_size: f64| Symbol {
        name: "GOLD".into(), min: 0.01, max: 50.0, step: 0.01, contract_size: 100.0, fok: true, ioc: true, digits, tick_size, tick_value: 1.0,
    };
    let (buy, blind) = (position(WireSide::Buy, 3600.0), "La maestra aún no ha mandado los datos de GOLD. Prueba dentro de unos segundos.");
    let check = |spec: Symbol, sl: f64| manage::change(&buy, Some(&spec), Some(sl), None).err().unwrap_or_default();
    assert_eq!(check(symbol(2, 0.25), 3595.25), "");
    assert_eq!(check(symbol(2, 0.25), 3595.2), "El SL no es un precio posible de GOLD: va de 0,25 en 0,25.");
    assert_eq!(check(symbol(5, 0.00001), 3595.12345), "");
    assert_eq!(check(symbol(2, 0.01), 1e-9), "El SL no es un precio posible."); // ni aunque no tenga SL
    assert!(check(symbol(5, 0.00001), 3595.123456).starts_with("El SL no es un precio posible"));
    for (digits, tick) in [(2, 0.0), (2, -1.0), (2, f64::NAN), (99, 0.01)] {
        assert_eq!(check(symbol(digits, tick), 3595.0), blind); // unos datos imposibles es no tenerlos
    }
}

#[test]
fn without_the_symbol_data_nothing_is_moved_but_it_can_be_closed() {
    let office = Office::open();
    let master = office.terminal_with(MASTER, |t| t.mute_symbols = true);
    let panel = Panel::open(&office, false);
    master.open(1, 0.5);
    eventually("se ve", || panel.shows(|s| s.accounts[0].positions.len() == 1));
    panel.send(&change("m", 1, r#""sl":3595.0"#));
    assert_eq!(panel.reply("m"), no("La maestra aún no ha mandado los datos de GOLD. Prueba dentro de unos segundos."));
    panel.send(&change("cero", 1, r#""sl":0"#));
    assert_eq!(panel.outcome("cero"), ok());
    next_photo();
    panel.send(&close("c", 1));
    assert_eq!(panel.outcome("c"), ok());
    assert!(master.with(|t| t.positions.is_empty()));
}

// --- Cerrar ---

#[test]
fn closing_all_only_closes_the_master_and_the_copies_follow() {
    let (office, terminals, panel) = copied();
    panel.send(&close("c", 1));
    assert_eq!((panel.reply("c"), panel.outcome("c")), (ok(), ok()));
    eventually("se cierran todas", || office.state(1) == "Closed" && terminals.iter().all(|t| t.with(|t| t.positions.is_empty())));
    assert_eq!(manages(&terminals[0]).iter().map(|m| &m.action).collect::<Vec<_>>(), [&ManageAction::Close { position: Id(1) }]);
    assert!(terminals[1..].iter().all(|t| manages(t).is_empty()));
}

#[test]
fn if_the_master_cannot_close_no_copy_closes() {
    let (office, terminals, panel) = copied();
    terminals[0].with(|t| t.rejection = Some((10018, "Market closed".into())));
    panel.send(&close("c", 1));
    assert_eq!((panel.reply("c"), panel.outcome("c")), (ok(), no("El bróker lo rechazó: el mercado está cerrado.")));
    a_moment();
    assert!(terminals.iter().all(|t| t.with(|t| t.positions.len() == 1)));
    assert_eq!((office.state(1).as_str(), manages(&terminals[0]).len()), ("Open", 1));
}

#[test]
fn closing_only_a_part_is_not_called_closed() {
    let (_office, [master, ..], panel) = copied();
    master.with(|t| t.rejection = Some((10010, String::new())));
    panel.send(&close("c", 1));
    assert_eq!(panel.outcome("c"), no("Solo se ha cerrado una parte. Mira el volumen que queda antes de repetir."));
}

#[test]
fn the_user_can_close_it_in_mt5_at_the_same_time() {
    let (office, [master, ..], panel) = copied();
    // Antes de llegar al EA, y después de llegar al bróker.
    master.with(|t| t.frozen = true);
    let c = accepted(&panel, "c", |id| close(id, 1));
    eventually("llega", || !manages(&master).is_empty());
    master.close(1);
    master.with(|t| t.frozen = false);
    let late = manages(&master).remove(0);
    let answer = master.with(|t| t.manage(late.clone(), 0));
    master.send(line(&FromTerminal::Managed(answer)).trim_end());
    assert_eq!(panel.outcome(&c), no("Esa posición ya no está abierta en la maestra."));
    eventually("se cierran", || office.state(1) == "Closed");

    master.open(2, 0.5);
    eventually("se ve", || panel.shows(|s| s.accounts[0].positions.iter().any(|p| p.id == Id(2))));
    // Que el motor no esté guardando sus copias cuando llegue la respuesta.
    eventually("se copia", || !office.state(2).is_empty() && !office.state(2).contains("Sent"));
    master.with(|t| t.rejection = Some((10036, "Position closed".into())));
    let d = accepted(&panel, "d", |id| close(id, 2));
    assert_eq!(panel.outcome(&d), no("Esa posición ya no está abierta en la maestra."));
    assert_eq!(manages(&master).len(), 2);
}

// --- Lo que contesta la maestra ---

#[test]
fn a_broker_rejection_is_explained() {
    let (_office, [master, ..], panel) = copied();
    let cases = [
        (10016, "Invalid stops", "El bróker lo rechazó: está demasiado cerca del precio."),
        (10018, "Market closed", "El bróker lo rechazó: el mercado está cerrado."),
        (10017, "", "El bróker lo rechazó: la cuenta no puede operar."),
        (10026, "", "El bróker lo rechazó: no permite operar con EA."),
        (10027, "", "La maestra tiene desactivado el trading algorítmico. Actívalo en su MT5, con el botón y en las propiedades del EA."),
        (10006, "Request rejected", "El bróker lo rechazó. Código 10006: Request rejected."),
        (10024, "", "El bróker lo rechazó. Código 10024."),
        (10012, "sin respuesta del bróker", UNCONFIRMED),
        (10011, "error", UNCONFIRMED),
        (10025, "No changes", ""), // ya los tenía
    ];
    let sent = cases.len();
    for (n, (code, reason, expected)) in cases.into_iter().enumerate() {
        next_photo();
        master.with(|t| t.rejection = Some((code, reason.into())));
        panel.send(&change(&format!("m{n}"), 1, r#""sl":3595.0"#));
        assert_eq!(panel.outcome(&format!("m{n}")), (expected.is_empty(), expected.into()), "{code}");
    }
    assert_eq!((manages(&master).len(), levels(&master)), (sent, vec![(3590.0, 3620.0)]));
}

#[test]
fn without_permission_it_says_how_to_enable_it() {
    let (_office, [master, ..], panel) = copied();
    let how = "La maestra no lo tiene autorizado. Activa «Maestra: autorizo mover y cerrar desde el panel» en los parámetros de su EA.";
    let algo = "La maestra tiene desactivado el trading algorítmico. Actívalo en su MT5, con el botón y en las propiedades del EA.";
    let cases = [
        (NO_MANAGE, how),
        ("el trading algorítmico está desactivado", algo),
        ("la cuenta no permite operar con EA", "La maestra no puede hacerlo: la cuenta no permite operar con EA."),
    ];
    for (n, (problem, expected)) in cases.into_iter().enumerate() {
        master.with(|t| t.trade_problem = problem.into());
        eventually("se sabe", || panel.shows(|s| s.accounts[0].trade_problem == problem));
        for (id, line) in [("m", change(&format!("m{n}"), 1, r#""sl":3595.0"#)), ("c", close(&format!("c{n}"), 1))] {
            panel.send(&line);
            assert_eq!(panel.reply(&format!("{id}{n}")), no(expected));
        }
    }
    a_moment();
    assert!(manages(&master).is_empty());
    // Y si se quita justo al enviarla, lo dice la respuesta del EA.
    master.with(|t| t.trade_problem.clear());
    eventually("se sabe", || panel.shows(|s| s.accounts[0].trade_problem.is_empty()));
    master.with(|t| t.frozen = true);
    panel.send(&close("justo", 1));
    assert_eq!(panel.reply("justo"), ok());
    eventually("llega", || !manages(&master).is_empty());
    let number = manages(&master)[0].request;
    master.send(&format!(r#"{{"type":"managed","request":{number},"sent":false,"retcode":0,"reason":"{NO_MANAGE}"}}"#));
    assert_eq!(panel.outcome("justo"), no(how));
}

#[test]
fn only_one_master_order_at_a_time() {
    let (office, [master, ..], panel) = copied();
    let other = Panel::open(&office, false);
    master.with(|t| t.frozen = true);
    panel.send(&change("uno", 1, r#""sl":3595.0"#));
    assert_eq!(panel.reply("uno"), ok());
    let running = ManageAction::Change { position: Id(1), sl: Some(3595.0), tp: None };
    eventually("se ve que hay una", || other.shows(|s| s.master_order.as_ref() == Some(&running)));
    panel.send(&close("dos", 1));
    other.send(&change("tres", 1, r#""tp":3630.0"#));
    assert_eq!((panel.reply("dos"), other.reply("tres")), (no(BUSY), no(BUSY)));
    let number = manages(&master)[0].request;
    master.with(|t| t.frozen = false);
    master.send(&format!(r#"{{"type":"managed","request":{number},"sent":true,"retcode":10016,"reason":""}}"#));
    assert!(!panel.outcome("uno").0);
    assert!(other.outcomes("uno").is_empty()); // solo a quien lo pidió
    next_photo();
    panel.send(&close("cuatro", 1));
    assert_eq!(panel.outcome("cuatro"), ok());
    assert_eq!(manages(&master).len(), 2);
}

#[test]
fn the_next_order_waits_for_a_photo_after_the_last_one() {
    let (_office, [master, ..], panel) = copied();
    master.with(|t| t.muted = true); // obedece, pero aún no manda la foto con el cambio
    panel.send(&change("m", 1, r#""sl":3595.0"#));
    assert_eq!(panel.outcome("m"), ok());
    panel.send(&change("n", 1, r#""sl":3590.0"#)); // la última foto dice que ya es ese
    assert_eq!(panel.reply("n"), no(BUSY));
    master.with(|t| t.muted = false);
    next_photo();
    panel.send(&change("o", 1, r#""sl":3590.0"#));
    assert_eq!((panel.outcome("o"), levels(&master)), (ok(), vec![(3590.0, 3620.0)]));
}

#[test]
fn a_repeated_id_is_not_executed_twice() {
    let (office, [master, a, _b], panel) = copied();
    panel.send(&change("m", 1, r#""sl":3595.0"#));
    assert_eq!(panel.outcome("m"), ok());
    master.with(|t| t.positions[0].sl = 3580.0); // el usuario lo mueve después
    eventually("se ve", || panel.shows(|s| s.accounts[0].positions[0].sl == 3580.0));
    let again = |panel: &Panel| {
        panel.send(&change("m", 1, r#""sl":3595.0"#));
        let refused = || panel.all(|m| serde_json::to_string(m).ok().filter(|m| m.contains(REPEATED))).len() == 1;
        eventually("no se repite", refused);
    };
    again(&panel);
    let other = Panel::open(&office, false);
    again(&other);
    panel.close();
    let back = Panel::open(&office, false);
    again(&back);
    // Tampoco una pausa ya quitada, ni con otra acción.
    back.send(&request("p", r#""pause","account":null,"paused":true"#));
    assert_eq!(back.reply("p"), ok());
    back.send(&request("q", r#""pause","account":null,"paused":false"#));
    assert_eq!(back.reply("q"), ok());
    other.send(&request("p", r#""pause","account":null,"paused":true"#));
    assert_eq!(other.reply("p"), no(REPEATED));
    other.send(&close_copy("q", 1, A));
    assert_eq!(other.reply("q"), no(REPEATED));
    a_moment();
    assert_eq!((manages(&master).len(), levels(&master)), (1, vec![(3580.0, 3620.0)]));
    assert!(other.shows(|s| !s.paused) && a.with(|t| t.positions.len()) == 1);
}

#[test]
fn no_answer_in_five_seconds_is_reported_and_not_repeated() {
    let (office, [master, ..], panel) = copied();
    master.with(|t| t.frozen = true);
    panel.send(&change("m", 1, r#""sl":3595.0"#));
    assert_eq!(panel.reply("m"), ok());
    assert_eq!(panel.outcome("m"), no(UNCONFIRMED));
    let sent = manages(&master);
    assert!((office.clock)() > sent[0].expires_at); // el EA ya no puede enviarla
    a_moment();
    assert_eq!((sent.len(), manages(&master).len()), (1, 1));
    let answer = master.with(|t| t.manage(sent[0].clone(), (office.clock)()));
    assert_eq!((answer.sent, answer.reason.as_str(), levels(&master)), (false, "la petición llegó caducada", vec![(3590.0, 3620.0)]));

    // La respuesta que llega tarde solo deja un aviso.
    master.with(|t| t.positions[0].sl = 3595.0);
    master.send(&format!(r#"{{"type":"managed","request":{},"sent":true,"retcode":10009,"reason":""}}"#, sent[0].request));
    let late = "Compra de GOLD: la maestra contestó tarde al cambio que no se pudo confirmar. Se hizo.";
    eventually("se avisa", || notices(&panel).contains(&late.to_string()));
    assert_eq!(panel.outcomes("m").len(), 1);

    for (id, line, expected) in [("tp", change("tp", 1, r#""tp":3630.0"#), UNCONFIRMED.replace("SL", "TP")), ("c", close("c", 1), UNCONFIRMED_CLOSE.into())] {
        next_photo();
        panel.send(&line);
        assert_eq!((panel.reply(id), panel.outcome(id)), (ok(), (false, expected)));
    }
    assert_eq!(manages(&master).len(), 3);
    for (index, code, expected) in [(1, 10016, "cambio que no se pudo confirmar. El bróker lo rechazó: está"), (2, 10012, "cierre que no se pudo confirmar. Sigue sin saberse si se hizo.")] {
        let number = manages(&master)[index].request;
        master.send(&format!(r#"{{"type":"managed","request":{number},"sent":true,"retcode":{code},"reason":""}}"#));
        eventually("se avisa", || notices(&panel).iter().any(|n| n.contains(expected)));
    }
}

#[test]
fn an_order_the_terminal_reads_too_late_is_not_executed() {
    let (office, [master, ..], panel) = copied();
    master.with(|t| t.frozen = true);
    panel.send(&close("c", 1));
    eventually("llega", || !manages(&master).is_empty());
    let sent = manages(&master).remove(0);
    let answer = master.with(|t| t.manage(sent.clone(), sent.expires_at + 1));
    master.send(line(&FromTerminal::Managed(answer)).trim_end());
    assert_eq!(panel.outcome("c"), no("La maestra lo recibió demasiado tarde y no ha hecho nada."));
    assert_eq!(office.state(1), "Open");
}

#[test]
fn a_request_the_engine_reads_too_late_is_not_sent() {
    // Con el registro bloqueado, el motor espera al guardar una operación nueva.
    let (office, [master, a, _b], panel) = copied();
    let db = office.db();
    db.execute_batch("BEGIN IMMEDIATE").unwrap();
    master.open(2, 0.5);
    sleep(Duration::from_millis(200));
    panel.send(&change("m", 1, r#""sl":3595.0"#));
    panel.send(&close("c", 1));
    panel.send(&close_copy("x", 1, A));
    sleep(Duration::from_millis(1_200)); // más de 5 s del reloj de las pruebas
    db.execute_batch("COMMIT").unwrap();
    for id in ["m", "c", "x"] {
        assert_eq!(panel.reply(id), no("La petición llegó demasiado tarde al coordinador. No se ha enviado nada."), "{id}");
    }
    a_moment();
    assert!(manages(&master).is_empty() && a.with(|t| t.positions.len()) == 1);
}

#[test]
fn an_answer_nobody_waits_for_is_ignored() {
    let (office, [master, a, _b], panel) = copied();
    master.with(|t| t.frozen = true);
    panel.send(&change("m", 1, r#""sl":3595.0"#));
    eventually("llega", || !manages(&master).is_empty());
    let number = manages(&master)[0].request;
    let answer = |number: u64| format!(r#"{{"type":"managed","request":{number},"sent":true,"retcode":10009,"reason":""}}"#);
    master.send(&answer(number + 1));
    eventually("se dice", || office.logged(&format!("La maestra contesta a una petición desconocida ({})", number + 1)));
    a.send(&answer(number)); // acierta el número, pero no es la maestra
    eventually("se dice", || office.logged("La cuenta 2001 contesta a una petición de la maestra"));
    assert!(panel.outcomes("m").is_empty() && !a.closed() && !master.closed());
    master.send(&answer(number));
    assert_eq!(panel.outcome("m"), ok());
}

#[test]
fn a_change_waits_for_the_broker_to_answer_the_last_order() {
    let (_office, [master, ..], panel) = copied();
    master.with(|t| t.frozen = true);
    panel.send(&change("m", 1, r#""sl":3595.0"#));
    eventually("llega", || !manages(&master).is_empty());
    let number = manages(&master)[0].request;
    let reason = "hay otra petición sin resultado"; // como lo dice el EA
    master.send(&format!(r#"{{"type":"managed","request":{number},"sent":false,"retcode":0,"reason":"{reason}"}}"#));
    assert_eq!(panel.outcome("m"), no(WAITING));
}

#[test]
fn a_move_waits_for_the_answer_of_an_unconfirmed_order_but_a_close_does_not() {
    for (first, code) in [(change("m", 1, r#""sl":3595.0"#), 10016), (close("m", 1), 10018)] {
        let (_office, [master, ..], panel) = copied();
        master.with(|t| t.frozen = true);
        panel.send(&first);
        assert!(panel.outcome("m").1.starts_with("No se ha podido confirmar."));
        next_photo();
        panel.send(&change("n", 1, r#""tp":3630.0"#));
        assert_eq!(panel.reply("n"), no(WAITING));
        let number = manages(&master)[0].request;
        master.send(&format!(r#"{{"type":"managed","request":{number},"sent":true,"retcode":{code},"reason":""}}"#));
        master.with(|t| t.frozen = false);
        next_photo();
        panel.send(&change("o", 1, r#""tp":3630.0"#));
        assert_eq!(panel.outcome("o"), ok());
        assert_eq!(manages(&master).len(), 2); // «n» no se envió
    }
    let (_office, [master, ..], panel) = copied();
    master.with(|t| t.frozen = true);
    panel.send(&change("m", 1, r#""sl":3595.0"#));
    assert_eq!(panel.outcome("m"), no(UNCONFIRMED));
    master.with(|t| t.frozen = false);
    next_photo();
    panel.send(&close("c", 1));
    assert_eq!(panel.outcome("c"), ok());
}

#[test]
fn after_an_order_given_up_for_lost_it_can_be_moved_again() {
    let (office, [master, ..], panel) = copied();
    master.with(|t| t.frozen = true);
    panel.send(&change("m", 1, r#""sl":3595.0"#));
    assert_eq!(panel.outcome("m"), no(UNCONFIRMED));
    master.with(|t| t.frozen = false);
    let expires_at = manages(&master)[0].expires_at;
    while (office.clock)() < expires_at + 66_000 {
        sleep(Duration::from_millis(50));
    }
    eventually("se avisa", || told(&panel) == ["no se sabe si se hizo el cambio pedido en la maestra. Míralo en la cuenta."]);
    panel.send(&change("n", 1, r#""tp":3630.0"#));
    assert_eq!(panel.outcome("n"), ok());
}

/// Un cambio que el bróker da por hecho y la terminal aún no enseña.
fn done_but_not_shown() -> (Office, [Terminal; 3], Panel) {
    let (office, terminals, panel) = copied();
    terminals[0].with(|t| t.frozen = true);
    panel.send(&change("m", 1, r#""sl":3595.0"#));
    eventually("llega", || !manages(&terminals[0]).is_empty());
    let number = manages(&terminals[0])[0].request;
    terminals[0].send(&format!(r#"{{"type":"managed","request":{number},"sent":true,"retcode":10009,"reason":""}}"#));
    assert_eq!(panel.outcome("m"), ok());
    terminals[0].with(|t| t.frozen = false);
    next_photo();
    (office, terminals, panel)
}

#[test]
fn the_next_move_waits_until_the_photo_shows_the_last_one() {
    let (_office, [master, ..], panel) = done_but_not_shown();
    // El EA mandaría el SL viejo con el TP nuevo, y desharía el primero.
    panel.send(&change("n", 1, r#""tp":3630.0"#));
    assert_eq!(panel.reply("n"), no(BUSY));
    master.with(|t| t.positions[0].sl = 3595.0);
    next_photo();
    panel.send(&change("o", 1, r#""tp":3630.0"#));
    assert_eq!((panel.outcome("o"), levels(&master)), (ok(), vec![(3595.0, 3630.0)]));
}

#[test]
fn a_change_never_shown_as_asked_blocks_three_seconds_and_no_close_nor_other_position() {
    // El bróker lo redondeó, o el usuario lo movió a mano: la foto nunca enseñará lo pedido.
    let (office, [master, ..], panel) = done_but_not_shown();
    let since = (office.clock)();
    master.with(|t| t.positions[0].sl = 3595.5);
    next_photo();
    panel.send(&change("n", 1, r#""tp":3630.0"#));
    assert_eq!(panel.reply("n"), no(BUSY));
    while (office.clock)() <= since + 3_000 {
        sleep(Duration::from_millis(10));
    }
    next_photo();
    panel.send(&change("o", 1, r#""tp":3630.0"#));
    assert_eq!((panel.outcome("o"), levels(&master)), (ok(), vec![(3595.5, 3630.0)]));

    let (_office, [master, ..], panel) = done_but_not_shown();
    master.open(2, 0.5);
    next_photo();
    panel.send(&change("otra", 2, r#""tp":3630.0"#));
    assert_eq!(panel.outcome("otra"), ok());
    next_photo();
    panel.send(&change("n", 1, r#""tp":3630.0"#)); // y mover la otra no hace olvidar que falta esta
    assert_eq!(panel.reply("n"), no(BUSY));

    let (_office, [master, ..], panel) = done_but_not_shown();
    panel.send(&close("c", 1));
    assert_eq!(panel.outcome("c"), ok());
    assert!(master.with(|t| t.positions.is_empty()));
}

#[test]
fn a_late_answer_also_needs_a_later_photo() {
    let (_office, [master, ..], panel) = copied();
    master.with(|t| t.frozen = true);
    panel.send(&change("m", 1, r#""sl":3595.0"#));
    assert_eq!(panel.outcome("m"), no(UNCONFIRMED));
    let sent = manages(&master).remove(0);
    next_photo();
    master.with(|t| (t.muted, t.frozen) = (true, false));
    let answer = master.with(|t| t.manage(Manage { expires_at: u64::MAX, ..sent }, 0));
    master.send(line(&FromTerminal::Managed(answer)).trim_end());
    eventually("se avisa", || notices(&panel).iter().any(|n| n.ends_with("Se hizo.")));
    panel.send(&change("n", 1, r#""sl":3590.0"#)); // la última foto aún dice que ya es ese
    assert_eq!(panel.reply("n"), no(BUSY));
    master.with(|t| t.muted = false);
    next_photo();
    panel.send(&change("o", 1, r#""sl":3590.0"#));
    assert_eq!((panel.outcome("o"), levels(&master)), (ok(), vec![(3590.0, 3620.0)]));
}

// --- Avisos ---

/// Los que hablan de lo pedido en la maestra, el más antiguo primero y sin la operación.
fn told(panel: &Panel) -> Vec<String> {
    let mine = |n: String| n.strip_prefix("Compra de GOLD: ").filter(|n| n.contains("maestra")).map(String::from);
    notices(panel).into_iter().rev().filter_map(mine).collect()
}

#[test]
fn every_order_sent_leaves_one_notice() {
    let (_office, [master, ..], panel) = copied();
    let mut expected: Vec<String> = vec![];
    let mut ask = |id: &str, line: String, rejection: Option<u32>, notice: &str| {
        next_photo();
        master.with(|t| t.rejection = rejection.map(|code| (code, String::new())));
        panel.send(&line);
        panel.outcome(id);
        expected.push(notice.into());
        eventually("se avisa", || told(&panel) == expected);
    };
    ask("m", change("m", 1, r#""sl":3595.0"#), None, "se hizo el cambio pedido en la maestra.");
    let close_to = "no se hizo el cambio pedido en la maestra. El bróker lo rechazó: está demasiado cerca del precio.";
    ask("r", change("r", 1, r#""sl":3596.0"#), Some(10016), close_to);
    let unknown = "no se sabe si se hizo el cambio pedido en la maestra. Míralo en la cuenta.";
    ask("d", change("d", 1, r#""sl":3596.0"#), Some(10012), unknown);
    let half = "el cierre pedido en la maestra se quedó a medias. Mira en la cuenta el volumen que queda.";
    ask("p", close("p", 1), Some(10010), half);
    ask("c", close("c", 1), None, "se hizo el cierre pedido en la maestra.");
    panel.send(&close("nada", 1)); // lo que no llega a enviarse solo se contesta
    assert!(!panel.reply("nada").0);
    a_moment();
    assert_eq!(told(&panel), expected);
}

#[test]
fn an_order_never_answered_leaves_one_notice_a_minute_later() {
    let (office, [master, ..], panel) = copied();
    master.with(|t| t.frozen = true);
    panel.send(&change("m", 1, r#""sl":3595.0"#));
    assert_eq!(panel.outcome("m"), no(UNCONFIRMED));
    next_photo();
    panel.send(&close("c", 1));
    assert_eq!(panel.outcome("c"), no(UNCONFIRMED_CLOSE));
    a_moment();
    assert!(told(&panel).is_empty()); // la respuesta aún puede llegar, y el aviso será uno
    let sent = manages(&master);
    let answer = |index: usize, code: u32| {
        master.send(&format!(r#"{{"type":"managed","request":{},"sent":true,"retcode":{code},"reason":""}}"#, sent[index].request));
    };
    while (office.clock)() < sent[1].expires_at + 66_000 {
        sleep(Duration::from_millis(50));
    }
    let unknown = |what: &str| format!("no se sabe si se hizo el {what} pedido en la maestra. Míralo en la cuenta.");
    let mut expected = vec![unknown("cambio"), unknown("cierre")];
    eventually("se avisa", || told(&panel) == expected);
    // Después solo se dice lo que aclare algo.
    answer(0, 10012);
    answer(1, 10009);
    expected.push("la maestra contestó tarde al cierre que no se pudo confirmar. Se hizo.".into());
    eventually("se avisa", || told(&panel) == expected);
    a_moment();
    assert_eq!(told(&panel), expected);
}

// --- Conexiones ---

#[test]
fn nothing_is_queued_for_a_disconnected_master() {
    let (office, [master, _a, _b], panel) = copied();
    let kept = master.with(|t| (t.positions.clone(), t.history.clone()));
    master.with(|t| t.muted = true); // conectada, pero sin fotos
    sleep(Duration::from_millis(700));
    panel.send(&change("muda", 1, r#""sl":3595.0"#));
    assert_eq!(panel.reply("muda"), no(DOWN));
    assert!(manages(&master).is_empty());
    master.disconnect();
    for (id, line) in [("m", change("m", 1, r#""sl":3595.0"#)), ("c", close("c", 1))] {
        panel.send(&line);
        assert_eq!(panel.reply(id), no(DOWN));
    }
    // Al volver no llega nada, y hasta su primera foto no se cree lo que se sabía de antes.
    let master = office.terminal_with(MASTER, |t| (t.positions, t.history, t.muted) = (kept.0, kept.1, true));
    eventually("vuelve", || master.with(|t| !t.asked.is_empty()));
    panel.send(&close("vieja", 1));
    assert_eq!(panel.reply("vieja"), no(DOWN));
    master.with(|t| t.muted = false);
    a_moment();
    assert!(manages(&master).is_empty());
    panel.send(&change("ya", 1, r#""sl":3595.0"#));
    assert_eq!(panel.outcome("ya"), ok());
}

#[test]
fn a_master_that_leaves_with_the_order_is_not_asked_again() {
    let (office, [master, ..], panel) = copied();
    master.with(|t| t.frozen = true);
    panel.send(&change("m", 1, r#""sl":3595.0"#));
    eventually("llega", || !manages(&master).is_empty());
    let number = manages(&master)[0].request;
    let kept = master.with(|t| (t.positions.clone(), t.history.clone()));
    master.disconnect();
    let back = || office.terminal_with(MASTER, |t| (t.positions, t.history) = kept.clone());
    // Si vuelve a tiempo, trae la respuesta.
    let master = back();
    master.send(&format!(r#"{{"type":"managed","request":{number},"sent":true,"retcode":10009,"reason":""}}"#));
    assert_eq!(panel.outcome("m"), ok());
    master.with(|t| (t.positions[0].sl, t.frozen) = (3595.0, true));
    a_moment();
    panel.send(&change("n", 1, r#""sl":3596.0"#));
    assert_eq!(panel.reply("n"), ok());
    eventually("llega", || !manages(&master).is_empty());
    master.disconnect();
    assert_eq!(panel.outcome("n"), no(UNCONFIRMED));
    let master = back();
    a_moment();
    assert!(manages(&master).is_empty());
}

#[test]
fn a_restart_with_an_order_in_flight_does_not_repeat_it() {
    let (mut office, [master, ..], panel) = copied();
    master.with(|t| t.frozen = true);
    panel.send(&change("m", 1, r#""sl":3595.0"#));
    assert_eq!(panel.outcome("m"), no(UNCONFIRMED));
    next_photo();
    panel.send(&close("c", 1));
    eventually("llega", || manages(&master).len() == 2);
    let first = manages(&master)[1].request;
    let kept = master.with(|t| (t.positions.clone(), t.history.clone()));
    office.stop();
    office.start(&[A, B]).unwrap();
    let master = office.terminal_with(MASTER, |t| (t.positions, t.history) = kept);
    master.send(&format!(r#"{{"type":"managed","request":{first},"sent":true,"retcode":10016,"reason":""}}"#));
    eventually("se dice", || office.logged(&format!("La maestra contesta a una petición desconocida ({first})")));
    let panel = Panel::open(&office, false);
    let left = |what: &str| format!("se cerró el coordinador sin saber si se hizo el {what} pedido en la maestra. Míralo en la cuenta.");
    eventually("quedan los avisos", || told(&panel) == [left("cambio"), left("cierre")]);
    a_moment();
    assert!(manages(&master).is_empty() && panel.shows(|s| s.master_order.is_none()));
    panel.send(&close("otra", 1));
    assert_eq!(panel.outcome("otra"), ok());
    assert_ne!(manages(&master)[0].request, first);
}

#[test]
fn a_panel_that_disconnects_mid_request_leaves_nothing_half_done() {
    let (office, [master, ..], panel) = copied();
    master.with(|t| t.frozen = true);
    panel.send(&change("m", 1, r#""sl":3595.0"#));
    eventually("llega", || !manages(&master).is_empty());
    panel.close();
    let other = Panel::open(&office, false);
    let number = manages(&master)[0].request;
    master.send(&format!(r#"{{"type":"managed","request":{number},"sent":true,"retcode":10016,"reason":""}}"#));
    let notice = "Compra de GOLD: no se hizo el cambio pedido en la maestra. El bróker lo rechazó: está demasiado cerca del precio.";
    eventually("se avisa a quien quede", || notices(&other).contains(&notice.to_string()));
    master.with(|t| t.frozen = false);
    next_photo();
    other.send(&change("n", 1, r#""sl":3595.0"#));
    assert_eq!((other.outcome("n"), manages(&master).len()), (ok(), 2));
}

#[test]
fn a_read_only_panel_cannot_order_anything() {
    let (office, [master, a, _b], _panel) = copied();
    let reader = Panel::open(&office, true);
    let lines = [
        ("m", change("m", 1, r#""sl":3595.0"#)),
        ("c", close("c", 1)),
        ("x", close_copy("x", 1, A)),
        ("p", request("p", r#""pause","account":null,"paused":true"#)),
    ];
    for (id, line) in lines {
        reader.send(&line);
        assert_eq!(reader.reply(id), no("Esta conexión solo puede consultar"));
    }
    a_moment();
    assert!(manages(&master).is_empty() && a.with(|t| t.positions.len()) == 1 && reader.shows(|s| !s.paused));
}

// --- Cerrar una copia ---

#[test]
fn one_copy_can_be_closed_with_the_master_disconnected() {
    let (office, [master, a, b], panel) = copied();
    office.change(Change::Pause { account: None, paused: true }).unwrap();
    let kept = master.with(|t| (t.positions.clone(), t.history.clone()));
    master.disconnect();
    panel.send(&close_copy("x", 1, A));
    assert_eq!(panel.reply("x"), ok());
    eventually("se cierra", || office.state_in(A, 1) == "Closed");
    assert!(a.with(|t| t.positions.is_empty()));
    let master = office.terminal_with(MASTER, |t| (t.positions, t.history) = kept);
    eventually("vuelve", || master.with(|t| t.acks > 20));
    assert_eq!((office.state_in(B, 1).as_str(), b.with(|t| t.positions.len())), ("Open", 1));
    assert_eq!((a.with(|t| t.positions.len()), a.with(|t| t.orders.len())), (0, 2)); // no se vuelve a abrir
    assert!(panel.outcomes("x").is_empty()); // eso es solo de la maestra
}

#[test]
fn a_copy_that_cannot_be_closed_says_why() {
    let office = Office::open();
    let [master, a, b] = office.staffed();
    let panel = Panel::open(&office, false);
    b.with(|t| t.open_by_hand(900));
    eventually("se ve la ajena", || panel.shows(|s| s.accounts[2].positions.len() == 1));
    a.with(|t| t.frozen = true);
    master.open(1, 0.5);
    eventually("se envía", || office.state_in(A, 1) == "Sent");
    let mut asked = 0;
    let mut why = |account: u64, position: u64| {
        asked += 1;
        panel.send(&close_copy(&format!("x{asked}"), position, account));
        panel.reply(&format!("x{asked}"))
    };
    assert_eq!(why(A, 1), no("Aún no se sabe si esa copia se abrió en Seguidora 1. Espera a que se confirme."));
    assert_eq!(why(B, 1), no("Esa operación no se copió en Seguidora 2."));
    assert_eq!(why(A, 2), no("Esa operación no se copió en Seguidora 1."));
    assert_eq!(why(MASTER, 1), no("Esa cuenta no es una seguidora."));
    assert_eq!(why(7, 1), no("Esa cuenta no es una seguidora."));

    let now = (office.clock)();
    a.with(|t| {
        let order = t.orders[0].clone();
        t.execute(order, now);
    });
    eventually("se confirma", || office.state_in(A, 1) == "Open");
    let algo = "el trading algorítmico está desactivado";
    a.with(|t| t.trade_problem = algo.into());
    eventually("se sabe", || panel.shows(|s| s.accounts[1].trade_problem == algo));
    assert_eq!(why(A, 1), no("Seguidora 1 no puede operar: el trading algorítmico está desactivado."));
    a.with(|t| t.trade_problem.clear());
    eventually("se sabe", || panel.shows(|s| s.accounts[1].trade_problem.is_empty()));

    a.with(|t| t.muted = true);
    sleep(Duration::from_millis(700));
    assert_eq!(why(A, 1), no("Seguidora 1 no responde. No se ha enviado nada."));
    a.with(|t| t.muted = false);
    a_moment();

    assert_eq!(why(A, 1), ok()); // sigue sin obedecer: se queda cerrando
    eventually("se pide", || office.state_in(A, 1) == "Closing");
    assert_eq!(why(A, 1), no("Esa copia ya se está cerrando en Seguidora 1."));
    let id = a.with(|t| t.positions[0].id.0);
    a.close(id);
    eventually("se cierra", || office.state_in(A, 1) == "Closed");
    assert_eq!(why(A, 1), no("Esa copia ya está cerrada en Seguidora 1."));
}

#[test]
fn a_copy_the_user_just_closed_is_not_closed_again() {
    let (_office, [_master, a, _b], panel) = copied();
    a.with(|t| {
        let history = t.history.clone();
        t.positions.clear();
        t.history = history; // el historial aún no lo muestra
    });
    eventually("se ve", || panel.shows(|s| s.accounts[1].positions.is_empty()));
    panel.send(&close_copy("x", 1, A));
    assert_eq!(panel.reply("x"), no("Esa copia ya no aparece abierta en Seguidora 1."));
    a_moment();
    assert_eq!(a.with(|t| t.orders.len()), 1);
}

// --- Ajustes ---

#[test]
fn settings_change_from_the_panel() {
    let office = Office::open();
    let panel = Panel::open(&office, false);
    let mut asked = 0;
    let mut ask = |action: &str| {
        asked += 1;
        panel.send(&request(&format!("s{asked}"), action));
        panel.reply(&format!("s{asked}"))
    };
    let symbol = |aliases: &str| format!(r#""symbol","name":"GOLD","max_deviation":0.4,"aliases":{{{aliases}}}"#);
    assert_eq!(ask(r#""pause","account":"2001","paused":true"#), ok());
    assert_eq!(ask(r#""lot","account":"2002","mode":"multiplier","factor":0.5"#), ok());
    assert_eq!(ask(&symbol(r#""2001":"XAUUSD""#)), ok());
    eventually("se ve", || {
        panel.shows(|s| {
            let gold = &s.symbols[0];
            s.accounts[1].paused
                && s.accounts[2].lot == Some(coordinator::panel::Lot::Multiplier { factor: 0.5 })
                && (gold.max_deviation, gold.aliases.get("2001").map(String::as_str)) == (Some(0.4), Some("XAUUSD"))
        })
    });
    assert_eq!(ask(&symbol("")), ok()); // es la lista entera
    eventually("se ve", || panel.shows(|s| s.symbols[0].aliases.is_empty()));
    let text = std::fs::read_to_string(office.config()).unwrap();
    assert!(text.contains("factor = 0.5") && text.contains("pausada = true") && text.contains("desviacion_maxima = 0.4"), "{text}");
    let slave = "Esa cuenta no es una seguidora.";
    assert_eq!(ask(&symbol(r#""dos":"X""#)), no(slave));
    assert_eq!(ask(&symbol(r#""2001":"X","02001":"Y""#)), no(slave)); // ¿cuál de los dos?
    assert!(ask(r#""lot","account":"1001","mode":"same""#).1.starts_with(slave));
    assert!(ask(r#""lot","account":"2001","mode":"multiplier","factor":-2"#).1.starts_with("El factor debe ser"));
    assert_eq!(ask(r#""lot","account":"2001","mode":"same","factor":2"#), no("No se entiende la petición"));
    assert_eq!(ask(r#""pause","account":null,"paused":true,"until":3"#), no("No se entiende la petición"));
    assert!(panel.shows(|s| !s.paused));
}
