//! Un coordinador real con terminales simuladas: TCP y SQLite de verdad, y un
//! reloj cinco veces más rápido para no esperar los plazos completos.

use std::io::{BufRead, BufReader, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use coordinator::config::Settings;
use coordinator::protocol::*;
use coordinator::{Clock, Coordinator};
use rusqlite::Connection;

pub const MASTER: u64 = 1001;
pub const A: u64 = 2001;
pub const B: u64 = 2002;
const SPEED: u64 = 5;
const BROKER: i64 = 1_700_000_000_000;

pub struct Office {
    pub coordinator: Option<Coordinator>,
    pub log: Arc<Mutex<Vec<String>>>,
    pub clock: Clock,
    port: u16,
    pub dir: tempfile::TempDir,
}

const SAME: &str = "modo = \"mismo\"";

pub fn settings(slaves: &[(u64, &str)], symbol: &str) -> Settings {
    let slave = |(a, lot): &(u64, &str)| {
        format!("[[seguidora]]\ncuenta = {a}\nservidor = \"Demo\"\nlotaje = {{ {lot} }}\n")
    };
    let slaves: String = slaves.iter().map(slave).collect();
    Settings::parse(&format!(
        "clave_local = \"k\"\ndivisa = \"USD\"\n[maestra]\ncuenta = {MASTER}\nservidor = \"Demo\"\n{slaves}\
         [simbolo.{symbol}]\ndesviacion_maxima = 0.3\n"
    ))
    .unwrap()
}

impl Office {
    pub fn open() -> Office {
        Office::with(settings(&[(A, SAME), (B, SAME)], "GOLD"), print_to)
    }

    pub fn with(settings: Settings, print: fn(Arc<Mutex<Vec<String>>>) -> Print) -> Office {
        let started = Instant::now();
        let clock: Clock = Arc::new(move || 1_000_000 + started.elapsed().as_millis() as u64 * SPEED);
        let mut office =
            Office { coordinator: None, log: Arc::default(), clock, port: 0, dir: tempfile::tempdir().unwrap() };
        office.start_with(settings, print).unwrap();
        office
    }

    pub fn start(&mut self, slaves: &[u64]) -> coordinator::Result<()> {
        let slaves: Vec<_> = slaves.iter().map(|a| (*a, SAME)).collect();
        self.start_with(settings(&slaves, "GOLD"), print_to)
    }

    pub fn start_with(&mut self, settings: Settings, print: fn(Arc<Mutex<Vec<String>>>) -> Print) -> coordinator::Result<()> {
        let listener = TcpListener::bind(("127.0.0.1", self.port))?;
        self.port = listener.local_addr()?.port();
        let path = self.dir.path().join("registro.sqlite");
        self.coordinator = Some(Coordinator::start(settings, &path, listener, self.clock.clone(), print(self.log.clone()))?);
        Ok(())
    }

    pub fn stop(&mut self) {
        self.coordinator.take().unwrap().stop().unwrap();
    }

    pub fn db(&self) -> Connection {
        Connection::open(self.dir.path().join("registro.sqlite")).unwrap()
    }

    /// El estado en todas las seguidoras; si no es el mismo, los dos: "Open Closed".
    pub fn state(&self, position: u64) -> String {
        let db = self.db();
        let mut query = db.prepare("SELECT state FROM trade WHERE position = ?1 ORDER BY slave").unwrap();
        let mut states: Vec<String> = query.query_map([position as i64], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        states.dedup();
        states.join(" ")
    }

    pub fn state_in(&self, account: u64, position: u64) -> String {
        let query = "SELECT state FROM trade WHERE position = ?1 AND slave = ?2";
        self.db().query_row(query, [position as i64, account as i64], |r| r.get(0)).unwrap_or_default()
    }

    pub fn logged(&self, text: &str) -> bool {
        self.log.lock().unwrap().iter().any(|l| l.contains(text))
    }

    /// Una conexión suelta, sin terminal detrás.
    pub fn raw(&self) -> Raw {
        let stream = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        Raw(BufReader::new(stream))
    }

    pub fn terminal(&self, account: u64) -> Terminal {
        Terminal::start(self.port, account, self.clock.clone())
    }

    /// Las tres terminales, ya estabilizadas.
    pub fn staffed(&self) -> [Terminal; 3] {
        let terminals = [MASTER, A, B].map(|a| self.terminal(a));
        thread::sleep(Duration::from_millis(6_500 / SPEED));
        terminals
    }
}

pub type Print = Box<dyn Fn(String) + Send>;

pub fn print_to(log: Arc<Mutex<Vec<String>>>) -> Print {
    Box::new(move |line| log.lock().unwrap().push(line))
}

pub struct Raw(BufReader<TcpStream>);

impl Raw {
    pub fn send(&mut self, line: &str) {
        let _ = self.0.get_mut().write_all(line.as_bytes()); // puede estar ya cerrada
    }

    /// Vacío si el coordinador cerró la conexión.
    pub fn receive(&mut self) -> String {
        let mut line = String::new();
        self.0.read_line(&mut line).unwrap_or_default();
        line
    }
}

pub fn hello(account: u64) -> Hello {
    Hello {
        version: VERSION,
        key: "k".into(),
        account: Id(account),
        server: "Demo".into(),
        role: if account == MASTER { Role::Master } else { Role::Slave },
        demo: true,
        hedging: true,
        currency: "USD".into(),
    }
}

#[derive(Default)]
pub struct Inside {
    pub positions: Vec<Position>,
    pub history: Vec<History>,
    pub orders: Vec<WireOrder>,
    pub alerts: Vec<String>,
    pub acks: u64,
    pub invalid: bool,
    pub muted: bool,
    /// Recibe órdenes, pero ni las ejecuta ni contesta.
    pub frozen: bool,
    /// Ejecuta, pero su respuesta se pierde.
    pub mute_results: bool,
    /// Da por buena una lista vacía, como MT5 al sincronizar.
    pub blank: bool,
    pub balance: f64,
    pub slippage: f64,
    pub asked: Vec<String>,
    pub account: u64,
    tracked: (Vec<Id>, Vec<Id>),
    next_id: u64,
    closed: bool,
}

/// Una terminal con su EA: manda fotos, ejecuta órdenes y responde.
pub struct Terminal {
    pub inside: Arc<Mutex<Inside>>,
    stream: TcpStream,
    clock: Clock,
}

impl Terminal {
    fn start(port: u16, account: u64, clock: Clock) -> Terminal {
        let stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.set_nodelay(true).unwrap();
        let inside = Arc::new(Mutex::new(Inside { account, next_id: account * 1_000, balance: 1_000.0, ..Inside::default() }));
        let mut writer = stream.try_clone().unwrap();
        writer.write_all(line(&FromTerminal::Hello(hello(account))).as_bytes()).unwrap();
        let symbol = Symbol {
            name: "GOLD".into(),
            min: 0.01,
            max: 50.0,
            step: 0.01,
            contract_size: 100.0,
            fok: false,
            ioc: true,
            digits: 2,
            tick_size: 0.01,
            tick_value: 1.0,
        };
        writer.write_all(line(&FromTerminal::Symbols { symbols: vec![symbol] }).as_bytes()).unwrap();

        let (reader, shared, time) = (stream.try_clone().unwrap(), inside.clone(), clock.clone());
        let mut answers = stream.try_clone().unwrap();
        thread::spawn(move || {
            for text in BufReader::new(reader).lines().map_while(Result::ok) {
                let message = serde_json::from_str(&text).unwrap();
                if let ToTerminal::Order(WireOrder { magic, request, .. }) = &message {
                    let received = FromTerminal::Received { magic: *magic, request: *request, at: time() };
                    let _ = answers.write_all(line(&received).as_bytes());
                }
                if let Some(result) = shared.lock().unwrap().receive(message, time()) {
                    let _ = answers.write_all(line(&FromTerminal::Result(result)).as_bytes());
                }
            }
            shared.lock().unwrap().closed = true;
        });

        let (shared, time) = (inside.clone(), clock.clone());
        thread::spawn(move || {
            for seq in 1.. {
                let snapshot = {
                    let inside = shared.lock().unwrap();
                    if inside.closed {
                        return;
                    }
                    (!inside.muted).then(|| inside.snapshot(seq, time()))
                };
                if let Some(snapshot) = snapshot {
                    let _ = writer.write_all(line(&FromTerminal::Snapshot(snapshot)).as_bytes());
                }
                thread::sleep(Duration::from_millis(30));
            }
        });
        Terminal { inside, stream, clock }
    }

    pub fn with<T>(&self, f: impl FnOnce(&mut Inside) -> T) -> T {
        f(&mut self.inside.lock().unwrap())
    }

    /// Una línea tal cual, como si la mandara el EA.
    pub fn send(&self, line: &str) {
        let _ = (&self.stream).write_all(format!("{line}\n").as_bytes());
    }

    pub fn open(&self, id: u64, volume: f64) {
        let opened_at = BROKER + (self.clock)() as i64;
        self.with(|t| t.open(id, 0, WireSide::Buy, volume, 3590.0, 3620.0, opened_at));
    }

    pub fn close(&self, id: u64) {
        self.with(|t| t.reduce(id, 0.0));
    }

    pub fn disconnect(self) {
        let _ = self.stream.shutdown(Shutdown::Both);
        eventually("se cierra la conexión", || self.with(|t| t.closed));
    }

    pub fn closed(&self) -> bool {
        self.with(|t| t.closed)
    }
}

impl Inside {
    #[allow(clippy::too_many_arguments)]
    fn open(&mut self, id: u64, magic: u64, side: WireSide, volume: f64, sl: f64, tp: f64, opened_at: i64) {
        let symbol = "GOLD".into();
        let price = 3600.0 + self.slippage;
        self.positions.push(Position { id: Id(id), magic: Id(magic), symbol, side, volume, price, sl, tp, opened_at, current: price, profit: 0.0 });
        self.history.push(History { position: Id(id), magic: Id(magic), volume_in: volume, volume_out: 0.0 });
    }

    pub fn reduce(&mut self, id: u64, remaining: f64) {
        self.positions.iter_mut().filter(|p| p.id.0 == id).for_each(|p| p.volume = remaining);
        self.positions.retain(|p| p.volume > 0.0);
        self.history.iter_mut().filter(|h| h.position.0 == id).for_each(|h| h.volume_out = h.volume_in - remaining);
    }

    fn snapshot(&self, seq: u64, now: u64) -> Snapshot {
        let wanted = |h: &&History| self.tracked.0.contains(&h.position) || self.tracked.1.contains(&h.magic);
        Snapshot {
            account: Id(self.account),
            seq,
            taken_at: now,
            valid: !self.invalid,
            trading_allowed: true,
            server_time: BROKER + now as i64,
            balance: self.balance,
            pending_orders: 0,
            trade_problem: String::new(),
            positions: if self.blank { vec![] } else { self.positions.clone() },
            in_flight: vec![],
            history: self.history.iter().filter(|_| !self.blank).filter(wanted).cloned().collect(),
        }
    }

    fn receive(&mut self, message: ToTerminal, now: u64) -> Option<OrderResult> {
        match message {
            ToTerminal::Ack { seq } => self.acks = seq,
            ToTerminal::Track { positions, magics, .. } => self.tracked = (positions, magics),
            ToTerminal::Alert { text } => self.alerts.push(text),
            ToTerminal::Order(order) => {
                self.orders.push(order.clone());
                let result = (!self.frozen).then(|| self.execute(order, now));
                return result.filter(|_| !self.mute_results);
            }
            ToTerminal::Welcome { symbols, .. } => self.asked = symbols,
            ToTerminal::Refused { .. }
            | ToTerminal::Symbols { .. }
            | ToTerminal::ClosedSince { .. }
            | ToTerminal::Chart { .. }
            | ToTerminal::Manage(_) => {}
        }
        None
    }

    pub fn execute(&mut self, order: WireOrder, now: u64) -> OrderResult {
        match order.command {
            WireCommand::Open { side, volume, sl, tp, .. } => {
                self.next_id += 1;
                self.open(self.next_id, order.magic.0, side, volume, sl, tp, BROKER + now as i64);
            }
            WireCommand::Close { position } => self.reduce(position.0, 0.0),
            WireCommand::Reduce { position, remaining } => self.reduce(position.0, remaining),
            WireCommand::Change { position, sl, tp } => {
                for p in self.positions.iter_mut().filter(|p| p.id == position) {
                    p.sl = sl.unwrap_or(p.sl);
                    p.tp = tp.unwrap_or(p.tp);
                }
            }
        }
        let (magic, request) = (order.magic, order.request);
        OrderResult { magic, request, sent: true, retcode: 10009, at: now + 200, reason: String::new() }
    }
}

pub fn eventually(what: &str, mut condition: impl FnMut() -> bool) {
    let limit = Instant::now() + Duration::from_secs(5);
    while !condition() {
        assert!(Instant::now() < limit, "no ocurrió: {what}");
        thread::sleep(Duration::from_millis(10));
    }
}
