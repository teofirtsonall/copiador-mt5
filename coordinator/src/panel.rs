//! El panel: sus mensajes, su conexión y las velas que mira.
//!
//! La copia nunca lo espera. A cada conexión le escribe su propio hilo, y lo que no
//! cabe en su cola la cierra. `protocol/` tiene los ejemplos y `docs/protocolo.md`, la explicación.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io::Write;
use std::net::{Shutdown, TcpStream};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::protocol::{Candle, Candles, Id, ManageAction, Role, ToTerminal, WireSide, line};

/// La del saludo del panel.
const VERSION: u32 = 2;
/// Mensajes sin salir que caben en la cola de una conexión.
const MAX_WAITING: usize = 256;
/// Lo que se espera a que un panel rechazado lea el motivo.
const REFUSED_WAIT: Duration = Duration::from_secs(2);
const MAX_PANELS: usize = 8;
const MAX_ID: usize = 100;
/// Símbolos que puede mirar cada panel, y las letras de cada uno en MT5.
const MAX_SYMBOLS: usize = 8;
pub(crate) const MAX_NAME: usize = 31;
const CANDLES_KEPT: usize = 120;
const STATE_EVERY: Duration = Duration::from_millis(250);
/// Aunque nada cambie se manda uno cada 2 s: así el panel sabe que seguimos vivos. Se mira cada
/// 250 ms, o 350 con lo que tarda el motor en volver.
const HEARTBEAT: Duration = Duration::from_millis(1_650);
/// Cada lista nueva hace que el EA de la maestra vuelva a leer todas las velas.
const CHART_EVERY: Duration = Duration::from_secs(1);

/// Los identificadores que se recuerdan, para no hacer dos veces lo mismo.
const MAX_SEEN: usize = 10_000;

const READ_ONLY: &str = "Esta conexión solo puede consultar";
const REPEATED: &str = "Esa petición ya se recibió: no se repite.";
const BAD_SYMBOLS: &str = "Esos símbolos no se pueden mostrar";
pub const NOT_UNDERSTOOD: &str = "No se entiende la petición";

/// Del panel al coordinador.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum FromPanel {
    Panel(PanelHello),
    Request(Request),
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PanelHello {
    pub version: u32,
    pub key: String,
    pub read_only: bool,
}

impl PanelHello {
    /// Falla si no se puede admitir, y dice por qué.
    pub fn check(&self, key: &str) -> Result<(), String> {
        if self.version != VERSION {
            return Err(format!("la versión del panel es {} y se espera la {VERSION}", self.version));
        }
        if self.key != key {
            return Err("la clave local no coincide".into());
        }
        Ok(())
    }
}

/// La acción y sus datos, en el mismo nivel que `id`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Request {
    pub id: String,
    #[serde(flatten)]
    pub action: PanelAction,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum PanelAction {
    /// Símbolos de los que quiere velas; sustituye a la lista anterior.
    Chart { symbols: Vec<String> },
    History { from: i64, to: i64 },
    /// Un campo ausente no se toca.
    Move {
        position: Id,
        #[serde(skip_serializing_if = "Option::is_none", default)]
        sl: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none", default)]
        tp: Option<f64>,
    },
    Close { position: Id },
    CloseCopy { position: Id, account: Id },
    /// Sin cuenta, todas.
    Pause { account: Option<Id>, paused: bool },
    Lot {
        account: Id,
        #[serde(flatten)]
        lot: Lot,
    },
    /// `aliases`: cuenta -> cómo se llama en ella.
    Symbol { name: String, max_deviation: f64, aliases: BTreeMap<String, String> },
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum Lot {
    Same,
    Multiplier { factor: f64 },
    Proportional,
}

/// Del coordinador al panel.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ToPanel {
    Refused { reason: String },
    State(PanelState),
    Candles(Candles),
    /// Si se acepta una petición.
    Reply { id: String, ok: bool, error: Option<String>, data: Option<Value> },
    /// Lo que respondió la maestra a una petición aceptada.
    Outcome { id: String, ok: bool, error: Option<String> },
}

/// Todas las horas son del PC, en milisegundos desde 1970.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PanelState {
    pub at: i64,
    pub paused: bool,
    /// Las pausas puestas no son las que dice config.toml: al reiniciar cambiarían.
    pub pause_unsaved: bool,
    /// Crece cada vez que se guardan resultados de cierres: el historial ha cambiado.
    pub results: u64,
    /// Lo que se está haciendo en la maestra.
    pub master_order: Option<ManageAction>,
    pub accounts: Vec<AccountState>,
    pub copies: Vec<CopyState>,
    pub symbols: Vec<SymbolState>,
    /// El más reciente, primero.
    pub notices: Vec<NoticeState>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AccountState {
    pub account: Id,
    pub name: String,
    pub role: Role,
    pub up: bool,
    /// Vacío si responde o aún no se sabe.
    pub down_since: Option<i64>,
    /// Desde que arrancó el coordinador ya se guardó lo que cerró sin verlo. Hasta entonces puede faltar algo.
    pub recovered: bool,
    pub balance: Option<f64>,
    pub trade_problem: String,
    pub paused: bool,
    /// Vacío en la maestra.
    pub lot: Option<Lot>,
    pub positions: Vec<PositionState>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PositionState {
    pub id: Id,
    /// Con el nombre que tiene en esa cuenta.
    pub symbol: String,
    pub side: WireSide,
    pub volume: f64,
    pub price: f64,
    pub current: f64,
    pub sl: f64,
    pub tp: f64,
    pub profit: f64,
    /// Vacío mientras no se conozca la hora del bróker.
    pub opened_at: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CopyState {
    /// Posición de la maestra.
    pub master: Id,
    pub account: Id,
    pub status: CopyStatus,
    /// Posición de la copia, si se conoce.
    pub position: Option<Id>,
    /// Nombre de `Reason`.
    pub reason: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CopyStatus {
    Same,
    Changing,
    SlDiffers,
    TpDiffers,
    MovesOnReturn,
    Closing,
    ClosesOnReturn,
    Unconfirmed,
    NotCopied,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SymbolState {
    pub name: String,
    pub configured: bool,
    pub max_deviation: Option<f64>,
    pub digits: Option<u32>,
    pub tick_size: Option<f64>,
    pub tick_value: Option<f64>,
    pub aliases: BTreeMap<String, String>,
    pub missing_in: Vec<Id>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct NoticeState {
    pub at: i64,
    pub text: String,
}

/// Una línea del panel ya admitido. Si no se entiende, el identificador al que contestar. Un campo que falta o que
/// sobra, o un `id` vacío, tampoco se entiende: puede que se pidiera otra cosa.
pub fn request(bytes: &[u8]) -> Result<Request, String> {
    let value: Value = serde_json::from_slice(bytes).unwrap_or_default();
    let id = value["id"].as_str().filter(|id| id.len() <= MAX_ID).unwrap_or_default().to_string();
    let fields = |value: &Value| value.as_object().map(|o| o.keys().cloned().collect::<BTreeSet<_>>());
    let sent = fields(&value);
    match serde_json::from_value(value) {
        Ok(message @ FromPanel::Request(_)) if fields(&serde_json::to_value(&message).unwrap_or_default()) == sent => match message {
            FromPanel::Request(request) if request.id == id && !id.is_empty() => Ok(request),
            _ => Err(id),
        },
        _ => Err(id),
    }
}

pub(crate) fn reply(id: String, error: Option<&str>) -> ToPanel {
    ToPanel::Reply { id, ok: error.is_none(), error: error.map(Into::into), data: None }
}

// --- La conexión ---

/// El lado de escritura de la conexión de un panel. Nada de lo que hace espera a la red.
#[derive(Clone)]
pub struct PanelLink(Arc<Shared>);

struct Shared {
    queue: Mutex<Queue>,
    ready: Condvar,
    stream: TcpStream,
}

#[derive(Default)]
struct Queue {
    state: Option<String>,
    messages: VecDeque<String>,
    /// Una respuesta de historial: pueden ser grandes, y solo hay una a la vez.
    history: Option<String>,
    /// No se admite nada más; al vaciarse, se cierra.
    ended: bool,
}

impl PanelLink {
    pub(crate) fn new(stream: &TcpStream) -> std::io::Result<PanelLink> {
        let link = PanelLink(Arc::new(Shared { queue: Mutex::default(), ready: Condvar::new(), stream: stream.try_clone()? }));
        let writer = link.clone();
        thread::spawn(move || writer.write());
        Ok(link)
    }

    fn write(&self) {
        while let Some(line) = self.next() {
            if (&self.0.stream).write_all(line.as_bytes()).is_err() {
                return self.close();
            }
        }
        if self.0.stream.shutdown(Shutdown::Write).is_ok() {
            thread::sleep(REFUSED_WAIT);
        }
        let _ = self.0.stream.shutdown(Shutdown::Both);
    }

    /// Lo siguiente que hay que escribir. Espera a que lo haya, o a que la conexión acabe.
    fn next(&self) -> Option<String> {
        let mut queue = self.0.queue.lock().unwrap();
        loop {
            if let Some(line) = queue.state.take() {
                return Some(line);
            }
            if let Some(line) = queue.messages.pop_front() {
                return Some(line);
            }
            if let Some(line) = queue.history.take() {
                self.0.ready.notify_all(); // la siguiente ya cabe
                return Some(line);
            }
            if queue.ended {
                return None;
            }
            queue = self.0.ready.wait(queue).unwrap();
        }
    }

    fn change(&self, change: impl FnOnce(&mut Queue)) {
        let mut queue = self.0.queue.lock().unwrap();
        if !queue.ended {
            change(&mut queue);
            self.0.ready.notify_all();
        }
    }

    /// Sustituye al estado que aún no haya salido.
    pub fn state(&self, line: String) {
        self.change(|queue| queue.state = Some(line));
    }

    /// Se envían en orden. Si ya hay demasiados sin salir, cierra la conexión.
    pub fn push(&self, message: &ToPanel) {
        let line = line(message);
        let mut full = false;
        self.change(|queue| {
            full = queue.messages.len() >= MAX_WAITING;
            if !full {
                queue.messages.push_back(line);
            }
        });
        if full {
            self.close();
        }
    }

    /// Una respuesta de historial. Espera a que salga la anterior o a que la conexión acabe:
    /// solo puede usarlo el hilo de las consultas.
    pub(crate) fn history(&self, message: &ToPanel) {
        let line = line(message);
        let queue = self.0.queue.lock().unwrap();
        drop(self.0.ready.wait_while(queue, |queue| queue.history.is_some() && !queue.ended).unwrap());
        self.change(|queue| queue.history = Some(line));
    }

    /// Explica el motivo y cierra, dejando tiempo a que el panel lo lea.
    pub fn refuse(&self, reason: &str) {
        let refused = line(&ToPanel::Refused { reason: reason.into() });
        self.change(|queue| *queue = Queue { messages: [refused].into(), ended: true, ..Queue::default() });
    }

    pub fn close(&self) {
        self.change(|queue| *queue = Queue { ended: true, ..Queue::default() });
        let _ = self.0.stream.shutdown(Shutdown::Both);
    }

    pub fn is_closing(&self) -> bool {
        self.0.queue.lock().unwrap().ended
    }
}

// --- Los paneles conectados ---

#[derive(Default)]
pub struct Panels {
    open: BTreeMap<u64, Panel>,
    /// Los `id` de lo pedido por cualquier conexión, los últimos: también los de las que ya no están.
    seen: VecDeque<String>,
    /// Las últimas velas de los símbolos pedidos a la maestra, en hora del bróker.
    candles: BTreeMap<String, Vec<Candle>>,
    /// La diferencia horaria con la que se han enviado.
    offset: Option<i64>,
    charted_at: Option<Instant>,
    state: Option<PanelState>,
    state_at: Option<Instant>,
    /// Cuándo se envió el último a todos.
    sent_at: Option<Instant>,
}

struct Panel {
    link: PanelLink,
    read_only: bool,
    symbols: BTreeSet<String>,
    /// Símbolos de los que ya tiene todas las velas y solo necesita las nuevas.
    started: BTreeSet<String>,
    /// Aún no ha recibido ningún estado.
    new: bool,
}

impl Panels {
    /// Admite el panel o dice por qué no.
    pub fn add(&mut self, id: u64, hello: &PanelHello, key: &str, link: PanelLink) -> Result<(), String> {
        hello.check(key)?;
        if self.open.len() >= MAX_PANELS {
            return Err("ya hay demasiados paneles conectados".into());
        }
        let (symbols, started) = Default::default();
        self.open.insert(id, Panel { link, read_only: hello.read_only, symbols, started, new: true });
        Ok(())
    }

    pub fn remove(&mut self, id: u64) {
        if let Some(panel) = self.open.remove(&id) {
            panel.link.close();
        }
    }

    pub fn close(&self) {
        self.open.values().for_each(|p| p.link.close());
    }

    /// Atiende lo de las gráficas y devuelve lo demás, con a quién contestar, si se admite.
    pub fn request(&mut self, id: u64, request: Request) -> Option<(Request, PanelLink)> {
        // Una conexión rechazada puede tener peticiones en la cola.
        let panel = self.open.get_mut(&id)?;
        let error = match request.action {
            PanelAction::History { .. } => return None, // la atiende `history`, sin pasar por aquí
            _ if panel.read_only => Some(READ_ONLY),
            PanelAction::Chart { symbols } => {
                // Un carácter de control cortaría la conexión de la maestra cada vez que lo recibiera.
                let valid = |s: &String| (1..=MAX_NAME).contains(&s.chars().count()) && !s.contains(char::is_control);
                if symbols.len() <= MAX_SYMBOLS && symbols.iter().all(valid) {
                    panel.symbols = symbols.into_iter().collect();
                    panel.started.retain(|s| panel.symbols.contains(s));
                    None
                } else {
                    Some(BAD_SYMBOLS)
                }
            }
            _ if self.seen.contains(&request.id) => Some(REPEATED),
            _ => {
                self.seen.truncate(MAX_SEEN - 1);
                self.seen.push_front(request.id.clone());
                return Some((request, panel.link.clone()));
            }
        };
        panel.link.push(&reply(request.id, error));
        None
    }

    /// Lo que hay que pedir a la maestra. `charted` es lo último que se le pidió, si está conectada.
    pub fn chart(&mut self, charted: Option<&mut BTreeSet<String>>) -> Option<ToTerminal> {
        let wanted: BTreeSet<String> = self.open.values().flat_map(|p| &p.symbols).cloned().collect();
        if let Some(charted) = charted {
            if wanted == *charted || self.charted_at.is_some_and(|at| at.elapsed() < CHART_EVERY) {
                return None;
            }
            self.charted_at = Some(Instant::now());
            *charted = wanted.clone();
            self.candles.retain(|symbol, _| wanted.contains(symbol));
            return Some(ToTerminal::Chart { symbols: wanted.into_iter().collect() });
        }
        self.candles.retain(|symbol, _| wanted.contains(symbol));
        None
    }

    /// Velas de la maestra. Las de un símbolo que ya no se le pide se tiran.
    pub fn candles(&mut self, message: Candles, charted: &BTreeSet<String>) {
        let Candles { symbol, reset, mut candles } = message;
        if !charted.contains(&symbol) {
            return;
        }
        keep_last(&mut candles);
        if reset {
            self.candles.insert(symbol.clone(), candles);
            self.open.values_mut().for_each(|p| _ = p.started.remove(&symbol)); // las manda `send_candles`
            return;
        }
        let Some(kept) = self.candles.get_mut(&symbol) else { return };
        for candle in &candles {
            match kept.iter().position(|c| c.0 == candle.0) {
                Some(index) => kept[index] = *candle,
                None if kept.last().is_none_or(|last| last.0 < candle.0) => kept.push(*candle),
                None => {}
            }
        }
        keep_last(kept);
        let Some(offset) = self.offset else { return };
        let message = in_pc_time(symbol.clone(), false, &candles, offset);
        self.open.values().filter(|p| p.started.contains(&symbol)).for_each(|p| p.link.push(&message));
    }

    /// Da todas las velas a quien acaba de empezar a mirar. Sin la hora del bróker, esperan.
    pub fn send_candles(&mut self, offset: Option<i64>) {
        if self.offset != offset {
            self.offset = offset;
            self.open.values_mut().for_each(|p| p.started.clear());
        }
        let Some(offset) = offset else { return };
        for panel in self.open.values_mut() {
            for symbol in panel.symbols.difference(&panel.started).cloned().collect::<Vec<_>>() {
                if let Some(candles) = self.candles.get(&symbol) {
                    panel.link.push(&in_pc_time(symbol.clone(), true, candles, offset));
                    panel.started.insert(symbol);
                }
            }
        }
    }

    /// Cierto si toca construir el estado: hay alguien y pasó el tiempo mínimo.
    pub fn state_due(&self) -> bool {
        !self.open.is_empty() && self.state_at.is_none_or(|at| at.elapsed() >= STATE_EVERY)
    }

    /// Lo envía a todos si cambió algo más que la hora o toca el latido, y siempre a los nuevos.
    pub fn send_state(&mut self, state: PanelState) {
        self.state_at = Some(Instant::now());
        let changed = self.state.as_ref().is_none_or(|old| *old != PanelState { at: old.at, ..state.clone() });
        let all = changed || self.sent_at.is_none_or(|at| at.elapsed() >= HEARTBEAT);
        if !all && !self.open.values().any(|p| p.new) {
            return;
        }
        if all {
            self.sent_at = self.state_at;
        }
        let line = line(&ToPanel::State(state.clone()));
        for panel in self.open.values_mut().filter(|p| all || p.new) {
            panel.link.state(line.clone());
            panel.new = false;
        }
        self.state = Some(state);
    }
}

fn keep_last(candles: &mut Vec<Candle>) {
    candles.drain(..candles.len().saturating_sub(CANDLES_KEPT));
}

fn in_pc_time(symbol: String, reset: bool, candles: &[Candle], offset: i64) -> ToPanel {
    let candles = candles.iter().map(|&(at, open, high, low, close)| (at - offset, open, high, low, close)).collect();
    ToPanel::Candles(Candles { symbol, reset, candles })
}

#[cfg(test)]
pub(crate) mod tests {
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;

    use super::*;

    /// Una conexión cuyo hilo de escritura está atascado con una línea enorme.
    pub fn stuck() -> (PanelLink, BufReader<TcpStream>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let link = PanelLink::new(&listener.accept().unwrap().0).unwrap();
        link.state("x".repeat(50_000_000) + "\n");
        while link.0.queue.lock().unwrap().state.is_some() {
            thread::sleep(Duration::from_millis(1));
        }
        (link, BufReader::new(client))
    }

    #[test]
    fn a_slow_panel_gets_only_the_latest_state_and_every_message() {
        let (link, reader) = stuck();
        ["uno\n", "dos\n"].into_iter().for_each(|s| link.state(s.into()));
        (0..MAX_WAITING).for_each(|n| link.push(&reply(n.to_string(), None)));
        let lines: Vec<String> = reader.lines().skip(1).take(1 + MAX_WAITING).map(Result::unwrap).collect();
        assert_eq!(lines[0], "dos");
        for (n, text) in lines[1..].iter().enumerate() {
            assert_eq!(*text, line(&reply(n.to_string(), None)).trim_end());
        }
        assert!(!link.is_closing());
    }

    #[test]
    fn too_many_messages_without_leaving_close_the_connection() {
        let (link, _reader) = stuck();
        (0..MAX_WAITING).for_each(|_| link.push(&reply("a".into(), None)));
        assert!(!link.is_closing());
        link.push(&reply("a".into(), None));
        assert!(link.is_closing() && link.0.queue.lock().unwrap().messages.is_empty());
    }
}
