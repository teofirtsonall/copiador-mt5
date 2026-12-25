//! El panel: se conecta, recibe el estado y las velas, y nunca retrasa las copias.

#[allow(dead_code)] // cada archivo de pruebas usa una parte
mod common;
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::sync::{Arc, Mutex};
use std::thread::{self, sleep};
use std::time::{Duration, Instant};

use common::*;
use coordinator::config::Settings;
use coordinator::notice::{self, Names};
use coordinator::panel::{CopyStatus, PanelState, ToPanel};
use coordinator::protocol::{Id, Position, WireSide};
use copier_core::*;

const REQUESTS: &str = include_str!("../../protocol/from_panel.jsonl");
const NOT_YET: &str = "Aún no disponible";

/// La aplicación del panel: guarda todo lo que recibe.
struct Panel {
    stream: TcpStream,
    seen: Arc<Mutex<(Vec<ToPanel>, bool)>>,
}

impl Panel {
    fn open(office: &Office, read_only: bool) -> Panel {
        let stream = office.raw().stream();
        stream.set_read_timeout(None).unwrap();
        let seen: Arc<Mutex<(Vec<ToPanel>, bool)>> = Arc::default();
        let (reader, shared) = (BufReader::new(stream.try_clone().unwrap()), seen.clone());
        thread::spawn(move || {
            for line in reader.lines().map_while(Result::ok) {
                shared.lock().unwrap().0.push(serde_json::from_str(&line).unwrap());
            }
            shared.lock().unwrap().1 = true;
        });
        let panel = Panel { stream, seen };
        panel.send(&hello(2, "k", read_only));
        panel
    }

    fn send(&self, line: &str) {
        (&self.stream).write_all(format!("{line}\n").as_bytes()).unwrap();
    }

    fn all<T>(&self, pick: impl FnMut(&ToPanel) -> Option<T>) -> Vec<T> {
        self.seen.lock().unwrap().0.iter().filter_map(pick).collect()
    }

    fn states(&self) -> Vec<PanelState> {
        self.all(|m| if let ToPanel::State(state) = m { Some(state.clone()) } else { None })
    }

    /// Cierto si el último estado cumple la condición.
    fn shows(&self, condition: impl Fn(&PanelState) -> bool) -> bool {
        self.states().last().is_some_and(condition)
    }

    /// `reset` y las horas de apertura de cada mensaje de velas de ese símbolo.
    fn candles(&self, name: &str) -> Vec<(bool, Vec<i64>)> {
        self.all(|m| match m {
            ToPanel::Candles(c) if c.symbol == name => Some((c.reset, c.candles.iter().map(|c| c.0).collect())),
            _ => None,
        })
    }

    /// La respuesta a esa petición: `ok` y el error.
    fn reply(&self, wanted: &str) -> (bool, String) {
        let find = || {
            self.all(|m| match m {
                ToPanel::Reply { id, ok, error, .. } if id == wanted => Some((*ok, error.clone().unwrap_or_default())),
                _ => None,
            })
        };
        eventually("se contesta", || !find().is_empty());
        find().remove(0)
    }

    fn close(self) {
        let _ = self.stream.shutdown(Shutdown::Both);
    }
}

fn hello(version: u32, key: &str, read_only: bool) -> String {
    format!(r#"{{"type":"panel","version":{version},"key":"{key}","read_only":{read_only}}}"#)
}

fn chart(id: &str, symbols: &str) -> String {
    format!(r#"{{"type":"request","id":"{id}","action":"chart","symbols":[{symbols}]}}"#)
}

/// GOLD y EURUSD configurados.
fn two_symbols() -> Office {
    let same = "modo = \"mismo\"";
    let mut settings = settings(&[(A, same), (B, same)], "GOLD");
    settings.rules.symbols.insert("EURUSD".into(), Price::new(0.001));
    Office::with(settings, print_to)
}

fn statuses_of(state: &PanelState) -> Vec<(String, CopyStatus)> {
    state.copies.iter().map(|c| (format!("{} en {}", c.master.0, c.account.0), c.status)).collect()
}

#[test]
fn a_wrong_key_or_version_is_refused() {
    let office = Office::open();
    let valid = hello(2, "k", false);
    let cases = [
        (hello(2, "otra", false), "la clave local no coincide"),
        (hello(1, "k", false), "la versión del panel es 1"),
        (valid.replace(",\"read_only\":false", ""), "saludo válido"),
        (REQUESTS.lines().nth(1).unwrap().into(), "saludo válido"),
    ];
    for (line, expected) in cases {
        let mut raw = office.raw();
        raw.send(&format!("{line}\n{}\n", chart("a", "\"GOLD\"")));
        let answer = raw.receive();
        assert!(answer.contains("\"refused\"") && answer.contains(expected), "{line}: {answer}");
        assert_eq!(raw.receive(), "", "{line}: debía cerrarse");
    }
}

#[test]
fn a_line_over_16_kib_closes_an_admitted_panel() {
    let office = Office::open();
    let panel = Panel::open(&office, false);
    let request = chart("a", "\"GOLD\"");
    panel.send(&format!("{request:<0$}", 16 * 1024 - 1)); // con el salto de línea, justo el límite
    assert_eq!(panel.reply("a"), (true, String::new()));
    panel.send(&format!("{request:<0$}", 16 * 1024));
    eventually("se cierra", || panel.seen.lock().unwrap().1);
}

#[test]
fn the_state_arrives_on_connecting_on_changes_and_every_two_seconds() {
    let office = Office::open();
    let panel = Panel::open(&office, false);
    eventually("llega el primero", || !panel.states().is_empty());
    let first = panel.states().remove(0);
    let names: Vec<_> = first.accounts.iter().map(|a| (a.account.0, a.name.as_str(), a.up, a.balance)).collect();
    assert_eq!(names, [(MASTER, "Maestra", false, None), (A, "Seguidora 1", false, None), (B, "Seguidora 2", false, None)]);
    assert!((first.at - unix()).abs() < 5_000 && !first.paused && first.master_order.is_none());

    let [master, a, _b] = office.staffed();
    eventually("las tres conectadas", || panel.shows(|s| s.accounts.iter().all(|a| a.up && a.balance == Some(1_000.0))));
    assert!(panel.shows(|s| s.symbols[0].digits == Some(2) && s.symbols[0].missing_in.is_empty()));
    master.open(1, 0.5);
    let same = |copies: usize| move |s: &PanelState| s.copies.iter().filter(|c| c.status == CopyStatus::Same).count() == copies;
    eventually("se ven las dos copias", || panel.shows(same(2)));
    let copy = a.with(|t| t.positions[0].id);
    assert!(panel.shows(|s| s.copies[0].position == Some(copy) && s.accounts[1].positions[0].id == copy));

    // No más de cuatro por segundo, aunque cambie en cada foto.
    let (before, started) = (panel.states().len(), Instant::now());
    while started.elapsed() < Duration::from_secs(2) {
        master.with(|t| t.positions[0].profit += 0.5);
        sleep(Duration::from_millis(20));
    }
    let sent = panel.states().len() - before;
    let most = started.elapsed().as_millis() as usize / 250 + 1;
    assert!((3..=most).contains(&sent), "{sent}");
    let profit = master.with(|t| t.positions[0].profit);
    eventually("llega el último", || panel.shows(|s| s.accounts[0].positions[0].profit == profit));
    // Si nada cambia, uno cada 2 s como mucho, con la hora de ese momento.
    eventually("se conoce la hora del bróker", || {
        panel.shows(|s| s.accounts.iter().all(|a| a.positions.iter().all(|p| p.opened_at.is_some())))
    });
    sleep(Duration::from_millis(600));
    let (quiet, mut last) = (panel.states().len(), Instant::now());
    for beat in 1..=3 {
        eventually("llega el latido", || panel.states().len() >= quiet + beat);
        let waited = last.elapsed();
        assert!(waited < Duration::from_millis(2_200), "{beat}: {waited:?}");
        last = Instant::now();
        let state = panel.states().pop().unwrap();
        assert!((state.at - unix()).abs() < 500, "{} y son las {}", state.at, unix());
    }
    assert_eq!(panel.states().len(), quiet + 3); // y no más de los necesarios
    // Otro panel recibe el suyo igualmente, con los avisos.
    let other = Panel::open(&office, true);
    eventually("llega al segundo", || other.shows(same(2)));
    assert!(other.shows(|s| s.notices.iter().any(|n| n.text == "Seguidora 1 está conectada.")));
    assert!(other.states()[0].notices.is_sorted_by(|x, y| x.at >= y.at)); // el más reciente, primero
}

#[test]
fn the_state_tells_when_results_are_saved_and_each_account_is_recovered() {
    let office = Office::open();
    let panel = Panel::open(&office, false);
    let recovered = |s: &PanelState| s.accounts.iter().map(|a| a.recovered).collect::<Vec<_>>();
    eventually("llega el primero", || panel.shows(|s| recovered(s) == [false; 3] && s.results == 0));
    let now = unix() + OFFSET;
    let master = office.terminal_with(MASTER, |t| t.closings.push((0, closing(7, now - 2_000, now - 1_000))));
    eventually("está conectada", || panel.shows(|s| s.accounts[0].up));
    // Nada dice que esté recuperada mientras no se conozca la hora de su bróker.
    assert!(panel.shows(|s| !s.accounts[0].recovered));
    eventually("lo recuperado cuenta", || panel.shows(|s| recovered(s) == [true, false, false] && s.results == 1));
    assert!(panel.states().iter().all(|s| !s.accounts[0].recovered || s.results == 1)); // a la vez

    let a = office.terminal(A);
    eventually("sin nada que recuperar también termina", || panel.shows(|s| recovered(s) == [true, true, false]));
    assert!(panel.shows(|s| s.results == 1));
    // Una abierta a mano: su resultado llega después de que desaparezca.
    a.with(|t| {
        t.history_delay = 6_000;
        t.open_by_hand(9);
    });
    eventually("se ve", || panel.shows(|s| s.accounts[1].positions.len() == 1));
    a.close(9);
    eventually("ya no está", || panel.shows(|s| s.accounts[1].positions.is_empty()));
    assert!(panel.shows(|s| s.results == 1));
    eventually("llega su resultado", || panel.shows(|s| s.results == 2));
    // Ni un corte ni repetir lo ya guardado cambian nada.
    let requests = |t: &Terminal| t.with(|t| t.requests.len());
    let closings = master.with(|t| t.closings.clone());
    master.disconnect();
    let master = office.terminal_with(MASTER, |t| t.closings = closings);
    eventually("pregunta otra vez", || requests(&master) == 1 && master.with(|t| t.asking.is_none()));
    sleep(Duration::from_millis(400));
    assert!(panel.shows(|s| recovered(s) == [true, true, false] && s.results == 2));
}

#[test]
fn a_lost_account_keeps_its_last_photo() {
    let office = Office::open();
    let [master, a, b] = office.staffed();
    let panel = Panel::open(&office, false);
    master.open(1, 0.5);
    eventually("se copia", || office.state(1) == "Open");
    eventually("se ve", || panel.shows(|s| s.accounts[1].positions.len() == 1));
    a.disconnect();
    master.with(|t| t.positions[0].sl = 3595.0);
    let expected = [("1 en 2001".to_string(), CopyStatus::MovesOnReturn), ("1 en 2002".to_string(), CopyStatus::Same)];
    eventually("una se moverá al volver", || panel.shows(|s| statuses_of(s) == expected));
    eventually("la otra ya se movió", || panel.shows(|s| s.accounts[2].positions[0].sl == 3595.0));
    assert!(panel.shows(|s| {
        let lost = &s.accounts[1];
        !lost.up && lost.balance == Some(1_000.0) && lost.positions[0].sl == 3590.0
            && lost.down_since.is_some_and(|at| (at - unix()).abs() < 10_000)
    }));
    b.with(|t| t.invalid = true); // conectada, pero sin bróker: tampoco responde
    eventually("no responde", || panel.shows(|s| !s.accounts[2].up && s.accounts[2].positions.len() == 1));
    master.close(1);
    eventually("se cerrarán al volver", || {
        panel.shows(|s| s.copies.len() == 2 && s.copies.iter().all(|c| c.status == CopyStatus::ClosesOnReturn))
    });
}

#[test]
fn a_read_only_panel_can_only_ask_for_history() {
    let office = Office::open();
    let master = office.terminal(MASTER);
    let (reader, normal) = (Panel::open(&office, true), Panel::open(&office, false));
    for line in REQUESTS.lines().skip(1) {
        reader.send(line);
        normal.send(line);
    }
    for (number, id) in ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"].into_iter().enumerate() {
        let accepted = (true, String::new());
        let refused = |error: &str| (false, error.to_string());
        let expected = if id == "a2" { accepted.clone() } else { refused("Esta conexión solo puede consultar") };
        assert_eq!(reader.reply(id), expected, "{id}");
        let expected = if number < 2 { accepted } else { refused(NOT_YET) };
        assert_eq!(normal.reply(id), expected, "{id}");
    }
    eventually("solo cuenta la normal", || master.with(|t| t.charts == [["GOLD"]]));
    normal.close();
    eventually("y al irse, ninguna", || master.with(|t| t.charts.last().is_some_and(Vec::is_empty)));
}

/// Veinte operaciones seguidas, con algo antes de cada una. Devuelve la mediana de lo que tardan en
/// llegar a la seguidora, en milisegundos de reloj real.
fn twenty_trades(office: &Office, master: &Terminal, first: u64, mut before_each: impl FnMut(u64)) -> f64 {
    let count = || office.db().query_row("SELECT count(*) FROM timing", (), |r| r.get::<_, i64>(0)).unwrap();
    let before = count();
    for number in 0..20 {
        before_each(number);
        let id = first + number;
        master.open(id, 0.5);
        eventually("se copia", || office.state(id) == "Open");
        master.close(id);
        eventually("se cierra", || office.state(id) == "Closed");
        sleep(Duration::from_millis(100)); // que las seguidoras muestren que están libres
    }
    assert_eq!(count() - before, 40);
    let db = office.db();
    let mut query = db.prepare("SELECT received_at - detected_at FROM timing ORDER BY detected_at DESC LIMIT 40").unwrap();
    let mut times: Vec<i64> = query.query_map((), |r| r.get(0)).unwrap().map(Result::unwrap).collect();
    times.sort();
    times[20] as f64 / 5.0 // el reloj de las pruebas va cinco veces más rápido
}

#[test]
fn a_panel_that_stops_reading_does_not_delay_the_copies() {
    let office = Office::open();
    let [master, a, b] = office.staffed();
    let offsets = || office.db().query_row("SELECT count(*) FROM clock", (), |r| r.get::<_, i64>(0)).unwrap();
    eventually("se conoce la hora del bróker", || offsets() == 3);
    let alone = twenty_trades(&office, &master, 1, |_| {});

    let start = unix() + OFFSET;
    let candles: Vec<_> = (0..120).map(|i| (start + i * 60_000, 3644.0, 3645.2, 3643.1, 3644.9)).collect();
    let candles = serde_json::to_string(&candles).unwrap();
    let flood = format!(r#"{{"type":"candles","symbol":"GOLD","reset":true,"candles":{candles}}}"#);
    // Cada cuatro operaciones se conecta otro que no lee, y le llega más de lo que cabe en los búferes y en su cola.
    let mut stuck = Vec::new();
    let watched = twenty_trades(&office, &master, 101, |number| {
        if number % 4 != 0 {
            return;
        }
        let mut panel = office.raw();
        panel.send(&format!("{}\n{}\n", hello(2, "k", false), chart("a", "\"GOLD\"")));
        stuck.push(panel);
        sleep(Duration::from_millis(50));
        eventually("se pide GOLD", || master.with(|t| t.charts.last().is_some_and(|c| c == &["GOLD"])));
        (0..400).for_each(|_| master.send(&flood));
        // El simulador las manda por la misma conexión que las fotos: se espera a que pasen.
        let sent = master.with(|t| t.acks);
        eventually("se atienden", || master.with(|t| t.acks > sent + 10));
    });
    assert!((watched - alone).abs() <= 20.0, "sin panel, {alone} ms; con él, {watched} ms");
    assert!(!master.closed() && !a.closed() && !b.closed());
    println!("mediana sin panel, {alone} ms; con paneles atascados, {watched} ms");

    // Al panel atascado se le corta la conexión.
    let mut stream = stuck[0].stream();
    let mut left = vec![0; 1 << 20];
    let end = loop {
        match stream.read(&mut left) {
            Ok(0) => break None,
            Ok(_) => {}
            Err(error) => break Some(error.kind()),
        }
    };
    assert!(!matches!(end, Some(ErrorKind::TimedOut | ErrorKind::WouldBlock)), "sigue abierta");
}

#[test]
fn candles_are_only_asked_while_a_panel_watches() {
    let office = two_symbols();
    let [master, a] = [MASTER, A].map(|x| office.terminal(x));
    let friday = unix() + OFFSET;
    master.with(|t| t.stopped_at = Some(friday)); // aún no se puede saber la hora del bróker
    let minute = |n: i64| friday + n * 60_000;
    let send = |symbol: &str, reset: bool, minutes: std::ops::RangeInclusive<i64>| {
        let candles: Vec<_> = minutes.map(|n| (minute(n), 1.0, 2.0, 0.5, 1.5)).collect();
        let candles = serde_json::to_string(&candles).unwrap();
        master.send(&format!(r#"{{"type":"candles","symbol":"{symbol}","reset":{reset},"candles":{candles}}}"#));
    };
    let asked = |symbols: &[&str]| master.with(|t| t.charts.last().is_some_and(|c| c == symbols));
    let at = |minutes: std::ops::RangeInclusive<i64>| minutes.map(|n| minute(n) - OFFSET).collect::<Vec<_>>();

    send("GOLD", true, 1..=5); // nadie mira: se tiran
    let (gold, euro) = (Panel::open(&office, false), Panel::open(&office, false));
    gold.send(&chart("g", "\"GOLD\""));
    euro.send(&chart("e", "\"EURUSD\""));
    assert_eq!((gold.reply("g"), euro.reply("e")), ((true, String::new()), (true, String::new())));
    eventually("se piden los dos", || asked(&["EURUSD", "GOLD"]));

    // Sin la hora del bróker se retienen, y la de apertura va vacía.
    master.open(1, 0.5);
    send("GOLD", true, 1..=3); // MT5 aún las está descargando
    send("GOLD", true, 1..=120);
    send("EURUSD", true, 1..=2);
    eventually("se ve la operación", || gold.shows(|s| !s.accounts[0].positions.is_empty()));
    sleep(Duration::from_millis(300));
    assert!(gold.shows(|s| s.accounts[0].positions[0].opened_at.is_none()) && gold.candles("GOLD").is_empty());
    master.with(|t| t.stopped_at = None);
    eventually("llegan a cada uno", || !gold.candles("GOLD").is_empty() && !euro.candles("EURUSD").is_empty());
    assert_eq!((gold.candles("GOLD"), euro.candles("EURUSD")), (vec![(true, at(1..=120))], vec![(true, at(1..=2))]));
    assert!(gold.candles("EURUSD").is_empty() && euro.candles("GOLD").is_empty());
    let opened_at = master.with(|t| t.positions[0].opened_at) - OFFSET;
    eventually("y la hora de apertura", || gold.shows(|s| s.accounts[0].positions[0].opened_at == Some(opened_at)));

    // Las nuevas llegan sueltas; a quien mira más tarde, las últimas 120.
    let charts = master.with(|t| t.charts.len());
    send("GOLD", false, 120..=121);
    eventually("llegan las dos", || gold.candles("GOLD").last() == Some(&(false, at(120..=121))));
    euro.send(&chart("e2", "\"EURUSD\",\"GOLD\""));
    eventually("llegan todas", || euro.candles("GOLD") == [(true, at(2..=121))]);
    assert_eq!((euro.candles("EURUSD").len(), master.with(|t| t.charts.len())), (1, charts)); // la lista es la misma

    // Si la maestra vuelve, se le piden otra vez.
    let positions = master.with(|t| t.positions.clone());
    master.disconnect();
    let master = office.terminal_with(MASTER, |t| t.positions = positions);
    eventually("se repite", || master.with(|t| t.charts == [["EURUSD", "GOLD"]]));
    gold.close();
    euro.close();
    eventually("ya no se pide nada", || master.with(|t| t.charts.last().is_some_and(Vec::is_empty)));
    let late = Panel::open(&office, false);
    late.send(&chart("l", "\"GOLD\""));
    eventually("se pide de nuevo", || master.with(|t| t.charts.last().is_some_and(|c| c == &["GOLD"])));
    assert!(late.candles("GOLD").is_empty()); // las de antes no se guardaron
    assert!(a.with(|t| t.charts.is_empty())); // solo la maestra
}

#[test]
fn an_open_trade_in_an_unlisted_symbol_is_still_described() {
    let office = Office::open();
    let [master, a, _b] = office.staffed();
    let panel = Panel::open(&office, false);
    let position = |id: u64, opened_at: i64| Position {
        id: Id(id),
        magic: Id(0),
        symbol: "EURUSD".into(),
        side: WireSide::Buy,
        volume: 0.5,
        price: 1.1,
        sl: 0.0,
        tp: 0.0,
        opened_at,
        current: 1.1,
        profit: 0.0,
    };
    master.with(|t| t.positions.push(position(1, t.server_time())));
    eventually("se piden sus datos", || master.with(|t| t.asked == ["GOLD", "EURUSD"]));
    let symbol = |name: &str, digits: u32, size: f64, value: f64| format!(
        r#"{{"name":"{name}","min":0.01,"max":50.0,"step":0.01,"contract_size":100000.0,"fok":true,"ioc":true,"digits":{digits},"tick_size":{size},"tick_value":{value}}}"#
    );
    let send = |t: &Terminal, symbols: &[String]| t.send(&format!(r#"{{"type":"symbols","symbols":[{}]}}"#, symbols.join(",")));
    send(&master, &[symbol("GOLD", 2, 0.01, 1.0), symbol("EURUSD", 5, 0.00001, 1.0)]);
    let euro = |s: &PanelState| s.symbols.iter().find(|x| x.name == "EURUSD").map(|x| (x.configured, x.digits, x.tick_size, x.tick_value));
    eventually("se describe", || panel.shows(|s| euro(s) == Some((false, Some(5), Some(0.00001), Some(1.0)))));
    assert!(panel.shows(|s| s.symbols[0].name == "GOLD" && s.symbols[0].configured && s.symbols.len() == 2));
    let not_copied = |s: &PanelState| s.copies.iter().all(|c| {
        c.status == CopyStatus::NotCopied && c.reason.as_deref() == Some("SymbolNotConfigured")
    });
    assert!(panel.shows(|s| s.copies.len() == 2 && not_copied(s)));

    // Con valor cero, saltar el SL parecería gratis: es que no se sabe.
    send(&master, &[symbol("EURUSD", 5, 0.00001, 0.0)]);
    eventually("el cero va vacío", || panel.shows(|s| euro(s) == Some((false, Some(5), Some(0.00001), None))));
    // Unos datos imposibles no llegan al panel.
    send(&master, &[symbol("EURUSD", 9, 0.0, -1.0)]);
    eventually("van vacíos", || panel.shows(|s| euro(s) == Some((false, None, None, None))));
    assert!(panel.shows(|s| s.symbols[0].missing_in == [Id(MASTER)])); // GOLD ya no está en su lista
    master.with(|t| t.positions.clear());
    eventually("deja de pedirse", || master.with(|t| t.asked == ["GOLD"]));
    eventually("y de verse", || panel.shows(|s| s.symbols.len() == 1));
    // También las que el usuario abre en una seguidora.
    a.with(|t| t.positions.push(position(2, t.server_time())));
    eventually("se piden sus datos", || a.with(|t| t.asked == ["GOLD", "EURUSD"]));
    eventually("se ve", || panel.shows(|s| euro(s).is_some() && s.copies.is_empty()));
}

#[test]
fn a_request_that_is_not_understood_does_not_close_the_connection() {
    let office = Office::open();
    let panel = Panel::open(&office, false);
    let error = |text: &str| (false, text.to_string());
    let bad = "No se entiende la petición";
    panel.send(r#"{"type":"request","id":"x1","action":"nada"}"#);
    assert_eq!(panel.reply("x1"), error(bad));
    panel.send(r#"{"type":"request","id":"x2","action":"move","position":500000001}"#);
    assert_eq!(panel.reply("x2"), error(bad));
    panel.send(&format!("{{\"id\":\"x3\",{}", &hello(2, "k", false)[1..])); // saludo repetido
    assert_eq!(panel.reply("x3"), error(bad));
    panel.send("basura");
    assert_eq!(panel.reply(""), error(bad));
    let many = (0..20).map(|n| format!("\"S{n}\"")).collect::<Vec<_>>().join(",");
    for (id, symbols) in [("x4", many.as_str()), ("x5", "\"\"")] {
        panel.send(&chart(id, symbols));
        assert_eq!(panel.reply(id), error("Esos símbolos no se pueden mostrar"), "{id}");
    }
    panel.send(&chart("x6", "\"GOLD\""));
    assert_eq!(panel.reply("x6"), (true, String::new()));
    assert!(!panel.seen.lock().unwrap().1);
}

#[test]
fn a_symbol_the_master_could_not_read_is_never_asked() {
    let office = Office::open();
    let master = office.terminal(MASTER);
    let panel = Panel::open(&office, false);
    // El EA no entiende `\b` ni `\f` en un texto, y se desconectaría una y otra vez.
    for (id, symbol) in [("b", r"GO\bLD"), ("f", r"\f"), ("n", r"GOLD\n"), ("0", r"GOLD\u0000"), ("d", r"\u007f")] {
        panel.send(&chart(id, &format!("\"GOLD\",\"{symbol}\"")));
        assert_eq!(panel.reply(id), (false, "Esos símbolos no se pueden mostrar".into()), "{symbol}");
    }
    sleep(Duration::from_millis(1_200)); // más de lo que se espera entre dos `chart`
    assert!(master.with(|t| t.charts.is_empty()) && !master.closed());
}

#[test]
fn a_stop_rounded_by_the_broker_is_the_same_until_it_changes() {
    let office = Office::open();
    let [master, a, _b] = office.staffed();
    let panel = Panel::open(&office, false);
    a.with(|t| t.rounding = 0.004);
    master.open(1, 0.5);
    eventually("se copia", || office.state(1) == "Open");
    master.with(|t| t.positions[0].sl = 3595.0);
    let shows = |sl: f64, status: CopyStatus| panel.shows(|s| {
        s.accounts[1].positions.first().is_some_and(|p| p.sl == sl) && s.copies[0].status == status
    });
    eventually("se da por aplicado", || shows(3595.004, CopyStatus::Same));
    a.with(|t| t.positions[0].sl = 3596.0); // lo cambia el usuario
    eventually("ya no es igual", || shows(3596.0, CopyStatus::SlDiffers));
}

#[test]
fn names_default_to_their_role_and_order() {
    let example = include_str!("../../config.example.toml").replace("cambia-este-texto", "mi clave");
    let names = |text: &str| Settings::parse(text).unwrap().names.into_values().collect::<Vec<_>>();
    assert_eq!(names(&example), ["Maestra", "Seguidora 1", "Seguidora 2"]);
    let named = example.replace("cuenta = 1001", "cuenta = 1001\nnombre = \"Principal\"");
    let named = named.replace("cuenta = 2001", "cuenta = 2001\nnombre = \" \"").replace("cuenta = 2002", "cuenta = 2002\nnombre = \"Ana\"");
    assert_eq!(names(&named), ["Principal", "Seguidora 1", "Ana"]);
}

#[test]
fn notices_for_the_panel_have_no_account_numbers() {
    let (account, position) = (AccountId(A), PositionId(500000001));
    let trade = TradeId { master: AccountId(MASTER), position, slave: Some(account) };
    let reason = Reason::SlaveNotFree;
    let all = [
        (Notice::NotCopied { position, slaves: vec![], reason: Reason::Late }, "Compra de GOLD no copiada: se abrió"),
        (Notice::NotCopied { position, slaves: vec![account, AccountId(B)], reason }, "Compra de GOLD no copiada en Ana, Luis: "),
        (Notice::NotCopied { position, slaves: vec![account], reason: Reason::Paused }, "Compra de GOLD no copiada en Ana: se abrió con el copiado en pausa o justo al reanudarlo."),
        (Notice::Rejected { trade, reason: Reason::Broker }, "Compra de GOLD no abierta en Ana: la rechazó el bróker."),
        (Notice::Unresolved { trade }, "Compra de GOLD en Ana"),
        (Notice::CloseUnconfirmed { trade, account }, "Compra de GOLD ya no aparece en Ana"),
        (Notice::CloseUnconfirmed { trade, account: trade.master }, "Compra de GOLD ya no aparece en Maestra"),
        (Notice::StillClosing { trade }, "Compra de GOLD en Ana"),
        (Notice::CannotFinish { trade }, "Compra de GOLD en Ana"),
        (Notice::StopsRejected { trade }, "Compra de GOLD en Ana"),
        (Notice::ReductionRejected { trade }, "Compra de GOLD en Ana"),
        (Notice::ReductionDeferred { trade }, "Compra de GOLD en Ana"),
        (Notice::MasterGrew { trade }, "Compra de GOLD aumentó en la maestra"),
        (Notice::LateCopy { trade }, "Compra de GOLD en Ana"),
        (Notice::ForeignPosition { account, position }, "Ana está ocupada"),
        (Notice::TerminalDown { account }, "Ana no responde"),
        (Notice::TerminalUp { account }, "Ana está conectada"),
        (Notice::TradingOff { account }, "Ana no permite operar"),
    ];
    let accounts = BTreeMap::from([(MASTER, "Maestra"), (A, "Ana"), (B, "Luis")].map(|(a, n)| (AccountId(a), n.to_string())));
    let source =
        Source { symbol: "GOLD".into(), side: Side::Buy, volume: Volume::lots(0.1), price: Price::new(3600.0), opened_at: 0 };
    let known = Names { accounts: &accounts, source: &|p| (p == position).then_some(&source) };
    let nothing = BTreeMap::new();
    let unknown = Names { accounts: &nothing, source: &|_| None };
    for (notice, expected) in all {
        let text = notice::for_panel(&notice, &known);
        assert!(text.starts_with(expected) && text.ends_with('.'), "{text}");
        for text in [text, notice::for_panel(&notice, &unknown)] {
            assert!(!text.contains(|c: char| c.is_ascii_digit()), "{text}");
        }
    }
}

// --- El aviso de que se copió ---

/// Los avisos de copias que ve el panel, el más reciente primero.
fn copied(panel: &Panel) -> Vec<String> {
    let texts = panel.states().last().map(|s| s.notices.iter().map(|n| n.text.clone()).collect::<Vec<_>>());
    texts.unwrap_or_default().into_iter().filter(|t| t.contains(" copiada en ") && !t.contains("no copiada")).collect()
}

/// Da tiempo a que saliera otro, y comprueba que son esos.
fn only(panel: &Panel, expected: &[&str]) {
    eventually(&format!("avisa: {expected:?}"), || copied(panel) == expected);
    sleep(Duration::from_millis(600));
    assert_eq!(copied(panel), expected);
}

#[test]
fn the_panel_is_told_once_that_every_slave_copied() {
    let mut office = Office::open();
    let [master, a, b] = office.staffed();
    let panel = Panel::open(&office, false);
    master.open(1, 0.5);
    let once = ["Compra de GOLD copiada en las 2 seguidoras."];
    only(&panel, &once);
    // Es solo para el panel: ni en la consola ni en MT5.
    assert!(!office.logged("copiada en"));
    assert!([&master, &a, &b].iter().all(|t| t.with(|t| t.alerts.iter().all(|a| !a.contains("copiada en")))));

    // Ni al volver una seguidora ni al reiniciar el coordinador se repite.
    let keep = |t: Terminal| {
        let kept = t.with(|t| (t.positions.clone(), t.history.clone()));
        t.disconnect();
        kept
    };
    let back = |office: &Office, account: u64, kept: (Vec<Position>, Vec<coordinator::protocol::History>)| {
        office.terminal_with(account, |t| (t.positions, t.history) = kept)
    };
    let a = back(&office, A, keep(a));
    eventually("vuelve", || a.with(|t| t.acks > 3));
    only(&panel, &once);
    office.stop();
    let kept = [master, a, b].map(keep);
    office.start(&[A, B]).unwrap();
    let panel = Panel::open(&office, false);
    let [master, a, b] = kept;
    let terminals = [back(&office, MASTER, master), back(&office, A, a), back(&office, B, b)];
    eventually("vuelven", || terminals.iter().all(|t| t.with(|t| t.acks > 3)));
    only(&panel, &once);
    // Lo que pase después con las copias, tampoco.
    terminals[0].close(1);
    eventually("se cierran", || office.state(1) == "Closed");
    only(&panel, &once);
}

#[test]
fn the_only_slave_is_not_counted() {
    let office = Office::with(settings(&[(A, "modo = \"mismo\"")], "GOLD"), print_to);
    let [master, _a] = [MASTER, A].map(|x| office.terminal(x));
    sleep(Duration::from_millis(1_300));
    let panel = Panel::open(&office, false);
    master.open(1, 0.5);
    only(&panel, &["Compra de GOLD copiada en la seguidora."]);
}

#[test]
fn if_only_some_copied_the_notice_names_them() {
    let office = Office::open();
    let [master, a, b] = office.staffed();
    let panel = Panel::open(&office, false);
    a.with(|t| t.open_by_hand(900));
    eventually("se ve la ajena", || panel.shows(|s| s.accounts[1].positions.len() == 1));
    master.open(1, 0.5);
    only(&panel, &["Compra de GOLD copiada en Seguidora 2."]);
    // Si no se copia en ninguna no se dice nada: ya sale por qué.
    master.open(2, 0.5);
    eventually("se descarta", || office.state(2) == "Discarded");
    only(&panel, &["Compra de GOLD copiada en Seguidora 2."]);
    assert_eq!(b.with(|t| t.positions.len()), 1);
}

#[test]
fn a_copy_confirmed_later_has_its_own_notice() {
    let office = Office::open();
    let [master, a, _b] = office.staffed();
    let panel = Panel::open(&office, false);
    a.with(|t| t.frozen = true);
    master.open(1, 0.5);
    // Mientras se espera a la otra no se dice nada; al pasar a dudosa, lo que ya se sabe.
    eventually("la segunda se copia", || office.state_in(B, 1) == "Open");
    assert_eq!((office.state_in(A, 1).as_str(), copied(&panel)), ("Sent", vec![]));
    only(&panel, &["Compra de GOLD copiada en Seguidora 2."]);
    let now = (office.clock)();
    a.with(|t| {
        let order = t.orders[0].clone();
        t.execute(order, now);
    });
    only(&panel, &["Compra de GOLD copiada en Seguidora 1.", "Compra de GOLD copiada en Seguidora 2."]);
}
