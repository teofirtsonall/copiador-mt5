//! Un coordinador real con terminales simuladas: TCP y SQLite de verdad, y un
//! reloj cinco veces más rápido para no esperar los plazos completos.

use std::io::{BufRead, BufReader, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use coordinator::config::Settings;
use coordinator::file::{Change, SettingsFile};
use coordinator::panel::{PanelState, ToPanel};
use coordinator::protocol::*;
use coordinator::{Clock, Coordinator};
use rusqlite::Connection;

pub const MASTER: u64 = 1001;
pub const A: u64 = 2001;
pub const B: u64 = 2002;
const SPEED: u64 = 5;
/// Lo que la hora del bróker adelanta a la del PC.
pub const OFFSET: i64 = 7_200_000;
/// Las posiciones cerradas que caben en un mensaje, como en el EA.
const BATCH: usize = 50;

pub struct Office {
    pub coordinator: Option<Coordinator>,
    pub log: Arc<Mutex<Vec<String>>>,
    pub clock: Clock,
    /// Hora del bróker cuando `clock` vale cero.
    broker: i64,
    pub port: u16,
    pub dir: tempfile::TempDir,
}

const SAME: &str = "modo = \"mismo\"";

/// El texto de un `config.toml`.
pub fn config(slaves: &[(u64, &str)], symbol: &str) -> String {
    let slave = |(a, lot): &(u64, &str)| {
        format!("[[seguidora]]\ncuenta = {a}\nservidor = \"Demo\"\nlotaje = {{ {lot} }}\n")
    };
    let slaves: String = slaves.iter().map(slave).collect();
    format!(
        "clave_local = \"k\"\ndivisa = \"USD\"\n[maestra]\ncuenta = {MASTER}\nservidor = \"Demo\"\n{slaves}\
         [simbolo.{symbol}]\ndesviacion_maxima = 0.3\n"
    )
}

pub fn settings(slaves: &[(u64, &str)], symbol: &str) -> Settings {
    Settings::parse(&config(slaves, symbol)).unwrap()
}

impl Office {
    pub fn open() -> Office {
        Office::with(config(&[(A, SAME), (B, SAME)], "GOLD"), print_to)
    }

    pub fn with(config: String, print: fn(Arc<Mutex<Vec<String>>>) -> Print) -> Office {
        let started = Instant::now();
        let clock: Clock = Arc::new(move || 1_000_000 + started.elapsed().as_millis() as u64 * SPEED);
        let broker = unix() + OFFSET - clock() as i64;
        let mut office =
            Office { coordinator: None, log: Arc::default(), clock, broker, port: 0, dir: tempfile::tempdir().unwrap() };
        office.start_with(config, print).unwrap();
        office
    }

    pub fn start(&mut self, slaves: &[u64]) -> coordinator::Result<()> {
        let slaves: Vec<_> = slaves.iter().map(|a| (*a, SAME)).collect();
        self.start_with(config(&slaves, "GOLD"), print_to)
    }

    pub fn start_with(&mut self, config: String, print: fn(Arc<Mutex<Vec<String>>>) -> Print) -> coordinator::Result<()> {
        std::fs::write(self.config(), config)?;
        self.restart(print)
    }

    /// Con la configuración que haya en el archivo.
    pub fn restart(&mut self, print: fn(Arc<Mutex<Vec<String>>>) -> Print) -> coordinator::Result<()> {
        let (file, settings) = SettingsFile::open(&self.config())?;
        let listener = TcpListener::bind(("127.0.0.1", self.port))?;
        self.port = listener.local_addr()?.port();
        let path = self.dir.path().join("registro.sqlite");
        self.coordinator = Some(Coordinator::start(file, settings, &path, listener, self.clock.clone(), print(self.log.clone()))?);
        Ok(())
    }

    pub fn config(&self) -> PathBuf {
        self.dir.path().join("config.toml")
    }

    pub fn change(&self, change: Change) -> Result<(), String> {
        self.coordinator.as_ref().unwrap().change(change)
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
        self.terminal_with(account, |_| {})
    }

    /// `prepare` actúa antes de la primera foto.
    pub fn terminal_with(&self, account: u64, prepare: impl FnOnce(&mut Inside)) -> Terminal {
        let now = (self.clock)();
        let mut inside = Inside {
            account,
            next_id: account * 1_000,
            balance: 1_000.0,
            symbols: vec!["GOLD".into()],
            broker: self.broker,
            now,
            ready_at: now + 5_000,
            ..Inside::default()
        };
        prepare(&mut inside);
        Terminal::start(self.port, inside, self.clock.clone())
    }

    /// Las tres terminales, ya estabilizadas.
    pub fn staffed(&self) -> [Terminal; 3] {
        let terminals = [MASTER, A, B].map(|a| self.terminal(a));
        thread::sleep(Duration::from_millis(6_500 / SPEED));
        terminals
    }
}

pub fn unix() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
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

    pub fn stream(&self) -> TcpStream {
        self.0.get_ref().try_clone().unwrap()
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
    /// Lo que pide el panel sobre sus posiciones, y con qué lo rechaza el bróker.
    pub manages: Vec<Manage>,
    pub rejection: Option<(u32, String)>,
    pub trade_problem: String,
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
    /// Lo que el bróker suma al SL o TP que le piden, al redondearlo.
    pub rounding: f64,
    /// Los que tiene su bróker, y si sus datos aún no han llegado.
    pub symbols: Vec<String>,
    pub mute_symbols: bool,
    /// Los símbolos pedidos con `welcome` o `symbols`, y cada `chart`.
    pub asked: Vec<String>,
    pub charts: Vec<Vec<String>>,
    pub account: u64,
    /// Posiciones cerradas y desde cuándo las muestra el historial.
    pub closings: Vec<(u64, ClosedPosition)>,
    /// Lo que tarda el historial en mostrar un cierre.
    pub history_delay: u64,
    /// Lo pedido con `closed_since`.
    pub requests: Vec<i64>,
    /// Mensajes `closed` que aún puede mandar; `None`, sin límite.
    pub batches: Option<usize>,
    /// Sin precios nuevos, la hora del bróker se detiene.
    pub stopped_at: Option<i64>,
    broker: i64,
    now: u64,
    /// Como el EA, no contesta a `closed_since` recién conectado.
    ready_at: u64,
    /// Identificadores que faltan por mandar de la petición en curso.
    pub asking: Option<Vec<u64>>,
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
    fn start(port: u16, inside: Inside, clock: Clock) -> Terminal {
        let stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.set_nodelay(true).unwrap();
        let account = inside.account;
        let inside = Arc::new(Mutex::new(inside));
        let mut writer = stream.try_clone().unwrap();
        writer.write_all(line(&FromTerminal::Hello(hello(account))).as_bytes()).unwrap();
        let (reader, shared, time) = (stream.try_clone().unwrap(), inside.clone(), clock.clone());
        let mut answers = stream.try_clone().unwrap();
        thread::spawn(move || {
            for text in BufReader::new(reader).lines().map_while(Result::ok) {
                let message = serde_json::from_str(&text).unwrap();
                if let ToTerminal::Order(WireOrder { magic, request, .. }) = &message {
                    let received = FromTerminal::Received { magic: *magic, request: *request, at: time() };
                    let _ = answers.write_all(line(&received).as_bytes());
                }
                if let Some(answer) = shared.lock().unwrap().receive(message, time()) {
                    let _ = answers.write_all(line(&answer).as_bytes());
                }
            }
            shared.lock().unwrap().closed = true;
        });

        let (shared, time) = (inside.clone(), clock.clone());
        thread::spawn(move || {
            for seq in 1.. {
                let messages = {
                    let mut inside = shared.lock().unwrap();
                    if inside.closed {
                        return;
                    }
                    inside.now = time();
                    match inside.muted {
                        true => [None, None],
                        false => [Some(FromTerminal::Snapshot(inside.snapshot(seq))), inside.answer()],
                    }
                };
                for message in messages.into_iter().flatten() {
                    let _ = writer.write_all(line(&message).as_bytes());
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
        self.open_in("GOLD", id, volume);
    }

    pub fn open_in(&self, symbol: &str, id: u64, volume: f64) {
        let now = (self.clock)() as i64;
        self.with(|t| t.open(id, 0, symbol, WireSide::Buy, volume, 3590.0, 3620.0, t.broker + now));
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
    fn open(&mut self, id: u64, magic: u64, symbol: &str, side: WireSide, volume: f64, sl: f64, tp: f64, opened_at: i64) {
        let symbol = symbol.into();
        let price = 3600.0 + self.slippage;
        self.positions.push(Position { id: Id(id), magic: Id(magic), symbol, side, volume, price, sl, tp, opened_at, current: price, profit: 0.0 });
        self.history.push(History { position: Id(id), magic: Id(magic), volume_in: volume, volume_out: 0.0 });
    }

    /// Una posición que no es de la maestra ni del copiador.
    pub fn open_by_hand(&mut self, id: u64) {
        self.open(id, 0, "GOLD", WireSide::Buy, 0.02, 0.0, 0.0, self.broker + self.now as i64);
    }

    pub fn reduce(&mut self, id: u64, remaining: f64) {
        if remaining == 0.0 {
            let closed_at = self.broker + self.now as i64;
            for p in self.positions.iter().filter(|p| p.id.0 == id) {
                let closed = ClosedPosition { magic: p.magic, volume: p.volume, ..closing(id, p.opened_at, closed_at) };
                self.closings.push((self.now + self.history_delay, closed));
            }
        }
        self.positions.iter_mut().filter(|p| p.id.0 == id).for_each(|p| p.volume = remaining);
        self.positions.retain(|p| p.volume > 0.0);
        self.history.iter_mut().filter(|h| h.position.0 == id).for_each(|h| h.volume_out = h.volume_in - remaining);
    }

    /// El `closed` siguiente de la petición en curso. Las que el historial no muestra faltan.
    fn answer(&mut self) -> Option<FromTerminal> {
        if self.now < self.ready_at || self.invalid || self.batches == Some(0) {
            return None;
        }
        let since = *self.requests.last()?;
        let left = self.asking.as_mut()?;
        if left.is_empty() {
            let shown = self.closings.iter().filter(|(at, p)| *at <= self.now && p.closed_at >= since);
            *left = shown.map(|(_, p)| p.id.0).collect();
            left.sort();
        }
        let batch: Vec<u64> = left.drain(..left.len().min(BATCH)).collect();
        let done = left.is_empty();
        if done {
            self.asking = None;
        }
        self.batches = self.batches.map(|n| n - 1);
        let positions = self.closings.iter().map(|(_, p)| p).filter(|p| batch.contains(&p.id.0)).cloned().collect();
        Some(FromTerminal::Closed { done, positions })
    }

    pub fn server_time(&self) -> i64 {
        self.stopped_at.unwrap_or(self.broker + self.now as i64)
    }

    fn snapshot(&self, seq: u64) -> Snapshot {
        let wanted = |h: &&History| self.tracked.0.contains(&h.position) || self.tracked.1.contains(&h.magic);
        Snapshot {
            account: Id(self.account),
            seq,
            taken_at: self.now,
            valid: !self.invalid,
            trading_allowed: true,
            server_time: self.server_time(),
            balance: self.balance,
            pending_orders: 0,
            trade_problem: self.trade_problem.clone(),
            positions: if self.blank { vec![] } else { self.positions.clone() },
            in_flight: vec![],
            history: self.history.iter().filter(|_| !self.blank).filter(wanted).cloned().collect(),
        }
    }

    fn receive(&mut self, message: ToTerminal, now: u64) -> Option<FromTerminal> {
        match message {
            ToTerminal::Ack { seq } => self.acks = seq,
            ToTerminal::Track { positions, magics, .. } => self.tracked = (positions, magics),
            ToTerminal::Alert { text } => self.alerts.push(text),
            ToTerminal::Order(order) => {
                self.orders.push(order.clone());
                let result = (!self.frozen).then(|| self.execute(order, now));
                return result.filter(|_| !self.mute_results).map(FromTerminal::Result);
            }
            ToTerminal::Welcome { symbols, .. } | ToTerminal::Symbols { symbols } => {
                self.asked = symbols;
                return (!self.mute_symbols).then(|| self.specs());
            }
            ToTerminal::Chart { symbols } => self.charts.push(symbols),
            ToTerminal::ClosedSince { since } => {
                self.requests.push(since);
                self.asking = Some(vec![]);
            }
            ToTerminal::Manage(manage) => {
                self.manages.push(manage.clone());
                let answer = (!self.frozen).then(|| self.manage(manage, now));
                return answer.filter(|_| !self.mute_results).map(FromTerminal::Managed);
            }
            ToTerminal::Refused { .. } => {}
        }
        None
    }

    /// Como el EA de la maestra.
    pub fn manage(&mut self, Manage { request, expires_at, action }: Manage, now: u64) -> Managed {
        let (ManageAction::Change { position, .. } | ManageAction::Close { position }) = action;
        let problem = match () {
            _ if !self.trade_problem.is_empty() => &self.trade_problem,
            _ if !self.positions.iter().any(|p| p.id == position) => "la posición no existe",
            _ if now > expires_at => "la petición llegó caducada",
            _ => "",
        };
        let not_sent = Managed { request, sent: false, retcode: 0, reason: problem.into() };
        if !problem.is_empty() {
            return not_sent;
        }
        if let Some((retcode, reason)) = self.rejection.clone() {
            return Managed { request, sent: true, retcode, reason };
        }
        let command = match action {
            ManageAction::Change { position, sl, tp } => WireCommand::Change { position, sl, tp },
            ManageAction::Close { position } => WireCommand::Close { position },
        };
        let done = self.execute(WireOrder { magic: Id(0), request, command }, now);
        Managed { request, sent: true, retcode: done.retcode, reason: done.reason }
    }

    /// Los datos de los pedidos que tiene su bróker.
    pub fn specs(&self) -> FromTerminal {
        let spec = |name: &String| Symbol {
            name: name.clone(),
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
        FromTerminal::Symbols { symbols: self.asked.iter().filter(|s| self.symbols.contains(s)).map(spec).collect() }
    }

    pub fn execute(&mut self, order: WireOrder, now: u64) -> OrderResult {
        match order.command {
            WireCommand::Open { symbol, side, volume, sl, tp, .. } => {
                self.next_id += 1;
                self.open(self.next_id, order.magic.0, &symbol, side, volume, sl, tp, self.broker + now as i64);
            }
            WireCommand::Close { position } => self.reduce(position.0, 0.0),
            WireCommand::Reduce { position, remaining } => self.reduce(position.0, remaining),
            WireCommand::Change { position, sl, tp } => {
                for p in self.positions.iter_mut().filter(|p| p.id == position) {
                    p.sl = sl.map_or(p.sl, |sl| sl + self.rounding);
                    p.tp = tp.map_or(p.tp, |tp| tp + self.rounding);
                }
            }
        }
        let (magic, request) = (order.magic, order.request);
        OrderResult { magic, request, sent: true, retcode: 10009, at: now + 200, reason: String::new() }
    }
}

/// Una posición que ganó 14,16, con horas del bróker.
pub fn closing(id: u64, opened_at: i64, closed_at: i64) -> ClosedPosition {
    ClosedPosition {
        id: Id(id),
        magic: Id(0),
        symbol: "GOLD".into(),
        side: WireSide::Buy,
        volume: 0.02,
        price: 3644.02,
        opened_at,
        close_price: 3651.1,
        closed_at,
        profit: 14.16,
        closed_by: ClosedBy::User,
    }
}

pub fn eventually(what: &str, mut condition: impl FnMut() -> bool) {
    let limit = Instant::now() + Duration::from_secs(5);
    while !condition() {
        assert!(Instant::now() < limit, "no ocurrió: {what}");
        thread::sleep(Duration::from_millis(10));
    }
}

/// La aplicación del panel: guarda todo lo que recibe.
pub struct Panel {
    stream: TcpStream,
    pub seen: Arc<Mutex<(Vec<ToPanel>, bool)>>,
}

impl Panel {
    pub fn open(office: &Office, read_only: bool) -> Panel {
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
        panel.send(&panel_hello(2, "k", read_only));
        panel
    }

    pub fn send(&self, line: &str) {
        (&self.stream).write_all(format!("{line}\n").as_bytes()).unwrap();
    }

    pub fn all<T>(&self, pick: impl FnMut(&ToPanel) -> Option<T>) -> Vec<T> {
        self.seen.lock().unwrap().0.iter().filter_map(pick).collect()
    }

    pub fn states(&self) -> Vec<PanelState> {
        self.all(|m| if let ToPanel::State(state) = m { Some(state.clone()) } else { None })
    }

    /// Cierto si el último estado cumple la condición.
    pub fn shows(&self, condition: impl Fn(&PanelState) -> bool) -> bool {
        self.states().last().is_some_and(condition)
    }

    /// `reset` y las horas de apertura de cada mensaje de velas de ese símbolo.
    pub fn candles(&self, name: &str) -> Vec<(bool, Vec<i64>)> {
        self.all(|m| match m {
            ToPanel::Candles(c) if c.symbol == name => Some((c.reset, c.candles.iter().map(|c| c.0).collect())),
            _ => None,
        })
    }

    /// La respuesta a esa petición: `ok` y el error.
    pub fn reply(&self, wanted: &str) -> (bool, String) {
        let find = || {
            self.all(|m| match m {
                ToPanel::Reply { id, ok, error, .. } if id == wanted => Some((*ok, error.clone().unwrap_or_default())),
                _ => None,
            })
        };
        eventually("se contesta", || !find().is_empty());
        find().remove(0)
    }

    pub fn outcomes(&self, wanted: &str) -> Vec<(bool, String)> {
        self.all(|m| match m {
            ToPanel::Outcome { id, ok, error } if id == wanted => Some((*ok, error.clone().unwrap_or_default())),
            _ => None,
        })
    }

    /// Lo que respondió la maestra a esa petición. Si se rechazó sin enviarla, no llegará nunca: se dice por qué.
    pub fn outcome(&self, wanted: &str) -> (bool, String) {
        let (accepted, error) = self.reply(wanted);
        assert!(accepted, "{wanted} no se envió: {error}");
        eventually("se sabe cómo acabó", || !self.outcomes(wanted).is_empty());
        self.outcomes(wanted).remove(0)
    }

    pub fn close(self) {
        let _ = self.stream.shutdown(Shutdown::Both);
    }
}

pub fn panel_hello(version: u32, key: &str, read_only: bool) -> String {
    format!(r#"{{"type":"panel","version":{version},"key":"{key}","read_only":{read_only}}}"#)
}
