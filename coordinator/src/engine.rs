//! Un solo hilo atiende todos los sucesos: los pasa a las reglas, guarda y envía.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::Path;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

use copier_core::{
    AccountId, Action, Config, Event, Input, LotMode, Notice, Order, Outcome, PositionId, Snapshot, State, Track, Trade,
    TradeId, TradeState, step,
};

use crate::Result;
use crate::config::{Settings, multiplier};
use crate::file::Change;
use crate::manage::{self, Answered, Orders, Sent};
use crate::notice::{self, Names};
use crate::panel::{Lot, PanelAction, PanelHello, PanelLink, Panels, Request, ToPanel, reply};
use crate::protocol::{self, ClosedPosition, FromTerminal, Hello, ManageAction, Managed, Position, Role, ToTerminal, WireSide};
use crate::results::Results;
use crate::server::{Clock, Link};
use crate::store::{Moment, Store, unix_ms};
use crate::view::{self, Account};

const TICK: Duration = Duration::from_millis(100);
/// Pasado este tiempo se contesta que no se sabe si el cambio se guardó. El panel espera 5 s.
pub const SAVE_LIMIT: Duration = Duration::from_secs(3);
/// Y lo que espera un cambio a que se guarde el anterior. Los dos plazos juntos no llegan a esos 5 s.
const WAIT_LIMIT: Duration = Duration::from_millis(1_500);
/// Sin fotos válidas en este tiempo, otra terminal puede ocupar su sitio, y el panel no puede mover ni cerrar nada.
const REPLACEABLE_MS: u64 = 3_000;
/// Los avisos que ve el panel.
const NOTICES_SHOWN: usize = 20;
const NOT_A_SLAVE: &str = "Esa cuenta no es una seguidora.";

pub const HELP: &str = "Comandos: estado | terminar <operación> <seguidora> | salir";

/// Recibe si un cambio de ajustes se guardó y se aplicó, o por qué no. Se ejecuta en el hilo del motor: no puede
/// esperar a nada ni fallar. Si el motor se detiene antes, no se llama nunca.
pub type Answer = Box<dyn FnOnce(std::result::Result<(), String>) + Send>;

pub enum Message {
    Hello(u64, Hello, Link),
    Terminal(u64, std::result::Result<FromTerminal, String>),
    Closed(u64),
    Panel(u64, PanelHello, PanelLink),
    /// Y cuándo llegó, en el contador de Windows: el motor puede tardar en atenderla.
    Request(u64, Request, u64),
    PanelClosed(u64),
    /// Algo que decir en la consola.
    Log(String),
    Command(String, Sender<String>),
    Change(Change, Answer),
    /// Cómo acabó de guardarse el cambio en curso; vacío si un fallo interno lo interrumpió. Si no se guardó, también
    /// lo que dice el archivo, si se pudo leer.
    Saved(Option<std::result::Result<Settings, String>>, Option<Config>),
    /// Lo que dice el archivo después de quitar esa pausa sin necesitarlo.
    Found(Option<AccountId>, std::result::Result<Config, String>),
}

/// Lo que se pide a quien guarda. Solo él toca el archivo.
pub enum Job {
    Save(Change),
    Look(Option<AccountId>),
}

pub struct Engine {
    /// Lo que se aplica: `filed` con las pausas de `pauses`. Las reglas de `state` son siempre las mismas: cambian a
    /// la vez, en `refresh`.
    settings: Settings,
    /// Lo que dice config.toml, que se sepa.
    filed: Config,
    /// Las pausas que mandan sobre las del archivo, por cuenta; la general, sin ella.
    pauses: BTreeMap<Option<AccountId>, Held>,
    /// Los cambios de ajustes que esperan a que se guarde el anterior.
    changes: VecDeque<Waiting>,
    /// Cuántos se han pedido: es el número de cada uno.
    asked: u64,
    /// El que se está guardando, en otro hilo: el disco no frena la copia.
    saving: Option<Saving>,
    save: Sender<Job>,
    save_limit: Duration,
    wait_limit: Duration,
    /// Solo está vacío mientras `step` lo usa.
    state: Option<State>,
    store: Store,
    clock: Clock,
    print: Sender<String>,
    connections: BTreeMap<AccountId, Connection>,
    /// Cuentas de las que se avisó que no responden.
    down: BTreeSet<AccountId>,
    inputs: VecDeque<Input>,
    results: Results,
    /// Las veces que se han guardado resultados nuevos.
    stored: u64,
    /// Copias confirmadas sin avisar aún: su operación, y en qué seguidoras.
    copied: BTreeMap<TradeId, BTreeSet<AccountId>>,
    /// Avisos sin guardar: esperan a que las reglas terminen.
    notices: Vec<(i64, String)>,
    /// Ya se dijo que no se puede guardar lo del panel.
    unsaved: bool,
    panels: Panels,
    /// Lo que el panel pide sobre las posiciones de la maestra.
    orders: Orders,
    /// Lo último que se supo de cada cuenta, para el panel.
    accounts: BTreeMap<AccountId, Account>,
    /// Los últimos avisos, el más reciente primero: construir el estado no lee el disco.
    recent: VecDeque<(i64, String)>,
}

/// Pausar vale en el acto, antes de guardarse y aunque no se pueda.
struct Held {
    /// Falso si el archivo dice que está en pausa y el usuario la quitó.
    paused: bool,
    /// El número del cambio que lo pidió.
    number: u64,
    /// El archivo no dice lo mismo, y ya se avisó.
    told: bool,
}

struct Waiting {
    number: u64,
    change: Change,
    answer: Answer,
    since: Instant,
}

struct Saving {
    number: u64,
    change: Change,
    /// Vacío si ya se contestó que no se sabe: aún puede guardarse, y entonces se aplica.
    answer: Option<Answer>,
    since: Instant,
}

struct Connection {
    id: u64,
    link: Link,
    /// Última foto válida o, si aún no hay, el momento de conectar.
    last_valid: u64,
    /// Cuándo hizo el EA la última foto válida de esta conexión.
    photo: Option<u64>,
    tracked: Vec<Track>,
    /// Los últimos símbolos que se le pidieron, y de cuáles quiere velas el panel.
    symbols: Vec<String>,
    charted: BTreeSet<String>,
}

/// La pausa general o, con cuenta, la suya.
fn pauses(rules: &Config, account: Option<AccountId>) -> bool {
    match account {
        None => rules.paused,
        Some(account) => rules.slaves.iter().any(|s| s.account == account && s.paused),
    }
}

impl Engine {
    pub fn new(settings: Settings, db: &Path, clock: Clock, print: Sender<String>, save: Sender<Job>) -> Result<Engine> {
        let (store, trades) = Store::open(db)?;
        let state = State::restore(settings.rules.clone(), trades, clock()).map_err(|e| notice::restore_error(&e))?;
        let recent = store.notices(NOTICES_SHOWN).unwrap_or_default().into();
        Ok(Engine {
            filed: settings.rules.clone(),
            pauses: BTreeMap::new(),
            asked: 0,
            settings,
            changes: VecDeque::new(),
            saving: None,
            save,
            save_limit: SAVE_LIMIT,
            wait_limit: WAIT_LIMIT,
            state: Some(state),
            store,
            clock,
            print,
            connections: BTreeMap::new(),
            down: BTreeSet::new(),
            inputs: VecDeque::new(),
            results: Results::default(),
            stored: 0,
            copied: BTreeMap::new(),
            notices: Vec::new(),
            unsaved: false,
            panels: Panels::default(),
            orders: Orders::new(getrandom::u64()? >> 12), // no coincide con los de otro arranque
            accounts: BTreeMap::new(),
            recent,
        })
    }

    /// Un error al guardar una operación detiene el programa: sin registro no se puede operar
    /// con seguridad. Los resultados y avisos no: solo los usa el panel.
    pub fn run(mut self, messages: Receiver<Message>) -> Result<()> {
        let result = self.serve(messages).and_then(|()| self.warn_unfinished());
        self.connections.values().for_each(|c| c.link.close());
        self.panels.close();
        result
    }

    fn serve(&mut self, messages: Receiver<Message>) -> Result<()> {
        let mut last_tick = Instant::now();
        loop {
            match messages.recv_timeout(TICK.saturating_sub(last_tick.elapsed())) {
                Ok(Message::Hello(id, hello, link)) => self.hello(id, hello, link)?,
                Ok(Message::Terminal(id, message)) => self.terminal(id, message)?,
                Ok(Message::Closed(id)) => {
                    if let Some(account) = self.account_of(id) {
                        self.drop_connection(account)?;
                    }
                }
                Ok(Message::Panel(id, hello, link)) => {
                    if let Err(reason) = self.panels.add(id, &hello, &self.settings.key, link.clone()) {
                        self.log(&format!("Panel rechazado: {reason}"))?;
                        link.refuse(&reason);
                    }
                }
                Ok(Message::Request(id, request, at)) => {
                    if let Some((request, link)) = self.panels.request(id, request) {
                        self.request(request, link, at)?;
                    }
                }
                Ok(Message::PanelClosed(id)) => self.panels.remove(id),
                Ok(Message::Log(text)) => self.log(&text)?,
                Ok(Message::Command(text, reply)) => {
                    let answer = self.command(&text)?;
                    let stop = answer.is_none();
                    let _ = reply.send(answer.unwrap_or_else(|| "Cerrando".into()));
                    if stop {
                        return Ok(());
                    }
                }
                Ok(Message::Change(change, answer)) => self.change(change, answer)?,
                Ok(Message::Saved(result, found)) => self.settings_saved(result, found)?,
                Ok(Message::Found(account, found)) => self.pause_checked(account, found)?,
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return Ok(()),
            }
            if last_tick.elapsed() >= TICK {
                last_tick = Instant::now();
                self.input(Input::Tick)?;
                self.check_saving()?;
                self.check_order()?;
            }
            self.save_notices()?;
            self.update_panels()?;
        }
    }

    // --- Conexiones ---

    fn hello(&mut self, id: u64, hello: Hello, link: Link) -> Result<()> {
        let account = AccountId(hello.account.0);
        if let Err(reason) = self.check(&hello) {
            self.log(&format!("Conexión rechazada de la cuenta {}: {reason}", account.0))?;
            link.refuse(&reason);
            return Ok(());
        }
        if self.connections.contains_key(&account) {
            self.drop_connection(account)?;
        }
        let symbols = self.symbols_of(account);
        link.send(&ToTerminal::Welcome { version: protocol::VERSION, symbols: symbols.clone() });
        let (tracked, charted) = Default::default();
        let connection = Connection { id, link, last_valid: (self.clock)(), photo: None, tracked, symbols, charted };
        self.connections.insert(account, connection);
        self.input(Input::Connected { account })?;
        let known = self.store.last_closed(account).and_then(|at| Ok((at, self.store.offset(account)?)));
        let (last_closed, offset) = known.unwrap_or_default(); // si no se puede leer, se pide todo
        self.results.connected(account, last_closed, offset, unix_ms()?);
        Ok(())
    }

    /// Los de la configuración, siempre, y después los de sus copias sin terminar y sus posiciones abiertas.
    fn symbols_of(&self, account: AccountId) -> Vec<String> {
        let mut symbols = self.settings.symbols_of(account);
        let copies = self.unfinished().filter_map(|t| t.copy.as_ref()).filter(|c| c.slave == account).map(|c| &c.symbol);
        let open = self.accounts.get(&account).into_iter().flat_map(|a| &a.positions).map(|p| &p.symbol);
        let others: BTreeSet<&String> = copies.chain(open).filter(|s| !symbols.contains(s)).collect();
        let others: Vec<String> = others.into_iter().cloned().collect();
        symbols.extend(others);
        symbols
    }

    fn update_symbols(&mut self, account: AccountId) {
        let symbols = self.symbols_of(account);
        if let Some(connection) = self.connections.get_mut(&account).filter(|c| c.symbols != symbols) {
            connection.link.send(&ToTerminal::Symbols { symbols: symbols.clone() });
            connection.symbols = symbols;
        }
    }

    fn check(&self, hello: &Hello) -> std::result::Result<(), String> {
        let account = AccountId(hello.account.0);
        if hello.version != protocol::VERSION {
            return Err(format!("la versión del EA es {} y se espera la {}", hello.version, protocol::VERSION));
        }
        if hello.key != self.settings.key {
            return Err("la clave local no coincide".into());
        }
        let Some(server) = self.settings.servers.get(&account) else {
            return Err("la cuenta no está en la configuración".into());
        };
        if hello.server != *server {
            return Err(format!("el servidor es '{}' y en la configuración pone '{server}'", hello.server));
        }
        let role = if account == self.settings.rules.master { Role::Master } else { Role::Slave };
        if hello.role != role {
            return Err("el papel del EA, maestra o seguidora, no es el de la configuración".into());
        }
        if !hello.demo && !self.settings.real.contains(&account) {
            return Err("la cuenta no es demo y en config.toml no tiene real = true".into());
        }
        if !hello.hedging {
            return Err("la cuenta no es hedging".into());
        }
        if hello.currency != self.settings.currency {
            return Err(format!("la divisa es {} y se espera {}", hello.currency, self.settings.currency));
        }
        let now = (self.clock)();
        if self.connections.get(&account).is_some_and(|c| now.saturating_sub(c.last_valid) <= REPLACEABLE_MS) {
            return Err("esa cuenta ya está conectada desde otra terminal".into());
        }
        Ok(())
    }

    fn account_of(&self, id: u64) -> Option<AccountId> {
        self.connections.iter().find(|(_, c)| c.id == id).map(|(account, _)| *account)
    }

    fn drop_connection(&mut self, account: AccountId) -> Result<()> {
        if let Some(connection) = self.connections.remove(&account) {
            connection.link.close();
        }
        self.input(Input::Disconnected { account })
    }

    fn terminal(&mut self, id: u64, message: std::result::Result<FromTerminal, String>) -> Result<()> {
        // Una conexión rechazada o sustituida puede tener mensajes en la cola.
        let Some(account) = self.account_of(id) else { return Ok(()) };
        match message {
            Ok(FromTerminal::Snapshot(snapshot)) => {
                if AccountId(snapshot.account.0) != account {
                    self.log(&format!("La terminal de {} cambió de cuenta: se desconecta", account.0))?;
                    return self.drop_connection(account);
                }
                let seq = snapshot.seq;
                let valid = snapshot.valid;
                let seen = snapshot.clone();
                let snapshot = match snapshot.into_core() {
                    Ok(snapshot) => snapshot,
                    Err(error) => return self.reject_message(account, &error),
                };
                let connection = self.connections.get_mut(&account).expect("acaba de encontrarse");
                if valid {
                    connection.last_valid = (self.clock)();
                    connection.photo = Some(seen.taken_at);
                }
                connection.link.send(&ToTerminal::Ack { seq });
                self.input(Input::Snapshot { account, snapshot: snapshot.clone() })?;
                self.accounts.entry(account).or_default().see(&seen);
                self.update_symbols(account);
                self.ask_results(account, &snapshot)
            }
            Ok(FromTerminal::Symbols { symbols }) => {
                self.accounts.entry(account).or_default().symbols = Some(symbols.clone());
                self.input(Input::Symbols { account, specs: protocol::specs(symbols) })
            }
            Ok(FromTerminal::Result(result)) => {
                let (magic, request, outcome) = (copier_core::Magic(result.magic.0), result.request, result.outcome());
                if request == 1 {
                    self.store.answered(account, magic, result.at)?;
                }
                if outcome != Outcome::Done {
                    let detail = if result.sent { format!("código {}", result.retcode) } else { "no enviada".into() };
                    let detail = format!("{detail}, {}", result.reason);
                    self.log(&format!("Cuenta {}: petición {request} de {}: {detail}", account.0, magic.0))?;
                }
                self.input(Input::Result { account, magic, request, outcome })
            }
            Ok(FromTerminal::Received { magic, request, at }) => match request {
                1 => self.store.received(account, copier_core::Magic(magic.0), at),
                _ => Ok(()),
            },
            Ok(FromTerminal::Closed { positions, .. }) if !positions.iter().all(ClosedPosition::sane) => {
                self.reject_message(account, "el cierre contiene un número imposible")
            }
            Ok(FromTerminal::Candles(candles)) if !candles.sane() => {
                self.reject_message(account, "las velas contienen un número imposible")
            }
            Ok(FromTerminal::Closed { positions, done }) => self.save_results(account, positions, done),
            Ok(FromTerminal::Candles(candles)) => {
                if let Some(connection) = self.connections.get(&account) {
                    self.panels.candles(candles, &connection.charted); // solo se piden a la maestra
                }
                Ok(())
            }
            Ok(FromTerminal::Managed(answer)) => self.managed(account, &answer),
            Ok(FromTerminal::Hello(_)) => self.reject_message(account, "saludo repetido"),
            Err(error) => self.reject_message(account, &error),
        }
    }

    fn reject_message(&mut self, account: AccountId, error: &str) -> Result<()> {
        self.log(&format!("Mensaje no válido de la cuenta {}: {error}. Se desconecta", account.0))?;
        self.drop_connection(account)
    }

    // --- Lo que pide el panel ---

    fn request(&mut self, request: Request, link: PanelLink, at: u64) -> Result<()> {
        let Request { id, action } = request;
        let account = |id: protocol::Id| AccountId(id.0);
        let change = match action {
            PanelAction::Move { position, sl, tp } => return self.order_master(id, link, at, position, Some((sl, tp))),
            PanelAction::Close { position } => return self.order_master(id, link, at, position, None),
            PanelAction::CloseCopy { position, account } => {
                let result = self.close_copy(PositionId(position.0), AccountId(account.0), at)?;
                link.push(&reply(id, result.err().as_deref()));
                return Ok(());
            }
            PanelAction::Pause { account: slave, paused } => Change::Pause { account: slave.map(account), paused },
            PanelAction::Lot { account: slave, lot } => {
                let lot = match lot {
                    Lot::Same => LotMode::Same,
                    Lot::Multiplier { factor } => multiplier(factor),
                    Lot::Proportional => LotMode::Proportional,
                };
                Change::Lot { account: account(slave), lot }
            }
            PanelAction::Symbol { name, max_deviation, aliases } => {
                // Escrita de otra forma, la misma cuenta podría venir dos veces.
                let number = |text: &String| text.parse().ok().filter(|n: &u64| n.to_string() == *text).map(AccountId);
                let known = aliases.iter().map(|(slave, alias)| Some((number(slave)?, alias.clone()))).collect();
                let Some(aliases) = known else {
                    link.push(&reply(id, Some(NOT_A_SLAVE)));
                    return Ok(());
                };
                Change::Symbol { name, max_deviation, aliases }
            }
            PanelAction::Chart { .. } | PanelAction::History { .. } => return Ok(()), // nunca llegan aquí
        };
        self.change(change, Box::new(move |result| link.push(&reply(id, result.err().as_deref()))))
    }

    /// Lo último que se sabe de esa cuenta, si está conectada y es reciente.
    fn seen(&self, account: AccountId) -> Option<&Account> {
        let photo = self.connections.get(&account)?.photo?;
        let recent = (self.clock)().saturating_sub(photo) <= REPLACEABLE_MS;
        self.accounts.get(&account).filter(|_| recent)
    }

    /// Mueve o, sin `change`, cierra una posición de la maestra.
    fn order_master(
        &mut self,
        id: String,
        link: PanelLink,
        at: u64,
        position: protocol::Id,
        change: Option<(Option<f64>, Option<f64>)>,
    ) -> Result<()> {
        let (action, operation) = match self.master_action(at, position, change) {
            Ok(ready) => ready,
            Err(error) => {
                link.push(&reply(id, Some(&error)));
                return Ok(());
            }
        };
        let message = self.orders.start(action, at + manage::LIMIT_MS, operation, id.clone(), link.clone()).clone();
        let master = self.connections.get(&self.settings.rules.master);
        if !master.is_some_and(|c| c.link.send(&ToTerminal::Manage(message.clone()))) {
            self.orders.take();
            link.push(&reply(id, Some(manage::DOWN)));
            return Ok(());
        }
        link.push(&reply(id, None));
        let what = if change.is_some() { "mover" } else { "cerrar" };
        self.log(&format!("Panel: {what} la operación {} en la maestra, petición {}", position.0, message.request))
    }

    /// Lo que hay que mandar y la operación en palabras, o por qué no se manda nada.
    fn master_action(
        &self,
        at: u64,
        position: protocol::Id,
        change: Option<(Option<f64>, Option<f64>)>,
    ) -> std::result::Result<(ManageAction, String), String> {
        self.orders.check_free(change.is_some())?;
        if (self.clock)() > at + manage::LIMIT_MS {
            return Err(manage::TOO_LATE.into());
        }
        let master = self.settings.rules.master;
        let photo = self.connections.get(&master).and_then(|c| c.photo);
        let master = self.seen(master).ok_or(manage::DOWN)?;
        self.orders.check_seen(photo)?;
        if !master.trade_problem.is_empty() {
            return Err(manage::problem(&master.trade_problem));
        }
        let position: &Position = master.positions.iter().find(|p| p.id == position).ok_or(manage::GONE)?;
        let action = match change {
            None => ManageAction::Close { position: position.id },
            Some((sl, tp)) => {
                self.orders.check_shown(position, (self.clock)())?;
                let spec = master.symbols.iter().flatten().find(|s| s.name == position.symbol);
                manage::change(position, spec, sl, tp)?
            }
        };
        let side = if position.side == WireSide::Buy { "Compra" } else { "Venta" };
        Ok((action, format!("{side} de {}", position.symbol)))
    }

    fn managed(&mut self, account: AccountId, answer: &Managed) -> Result<()> {
        if account != self.settings.rules.master {
            return self.log(&format!("La cuenta {} contesta a una petición de la maestra: se ignora", account.0));
        }
        let Managed { request, sent, retcode, reason } = answer;
        let detail = if *sent { format!("código {retcode} {reason}") } else { format!("no enviada, {reason}") };
        let now = (self.clock)();
        match self.orders.answered(*request, now) {
            Answered::Now(order) => {
                self.log(&format!("Maestra: petición {request}: {detail}"))?;
                let result = manage::outcome(&order.message.action, answer);
                if result.is_ok() {
                    self.orders.done(&order.message.action, now);
                }
                let notice = order.notice(&result);
                order.link.push(&ToPanel::Outcome { id: order.id, ok: result.is_ok(), error: result.err() });
                self.say(notice)
            }
            Answered::Late(order) => {
                self.log(&format!("Maestra: petición {request}: {detail}"))?;
                let result = manage::outcome(&order.message.action, answer);
                if result.is_ok() {
                    self.orders.done(&order.message.action, now);
                }
                let known = result != Err(manage::unconfirmed(&order.message.action));
                if known || !order.told { self.say(order.late_notice(&result)) } else { Ok(()) } // eso ya se avisó
            }
            Answered::Unknown => {
                self.log(&format!("La maestra contesta a una petición desconocida ({request}): {detail}. Se ignora"))
            }
        }
    }

    /// Pasado el plazo, el EA ya no puede enviarla: se dice que no se sabe y no se repite.
    /// El aviso espera a su respuesta, que aún puede llegar.
    fn check_order(&mut self) -> Result<()> {
        let now = (self.clock)();
        if let Some(order) = self.orders.expired(now) {
            let error = manage::unconfirmed(&order.message.action);
            let request = order.message.request;
            order.link.push(&ToPanel::Outcome { id: order.id.clone(), ok: false, error: Some(error) });
            self.log(&format!("Maestra: petición {request}: sin respuesta"))?;
        }
        let Some(notice) = self.orders.unanswered(now).map(Sent::unknown_notice) else { return Ok(()) };
        self.say(notice)
    }

    /// Las reglas no dicen nada cuando no pueden cerrarla: se mira antes, y después si lo han hecho.
    fn close_copy(&mut self, position: PositionId, slave: AccountId, at: u64) -> Result<std::result::Result<(), String>> {
        if let Err(error) = self.can_close_copy(position, slave, at) {
            return Ok(Err(error));
        }
        let trade = TradeId { master: self.settings.rules.master, position, slave: Some(slave) };
        self.log(&format!("Panel: cerrar la copia de {} en {}", position.0, slave.0))?;
        self.input(Input::CloseCopy { trade })?;
        let closing = matches!(self.store.state(trade), Some(TradeState::Closing | TradeState::Closed));
        Ok(if closing { Ok(()) } else { Err("No se ha podido pedir el cierre. No se ha enviado nada.".into()) })
    }

    fn can_close_copy(&self, position: PositionId, slave: AccountId, at: u64) -> std::result::Result<(), String> {
        if !self.settings.rules.slaves.iter().any(|s| s.account == slave) {
            return Err(NOT_A_SLAVE.into());
        }
        if (self.clock)() > at + manage::LIMIT_MS {
            return Err(manage::TOO_LATE.into());
        }
        let name = self.name(Some(slave)).unwrap_or_default();
        let id = TradeId { master: self.settings.rules.master, position, slave: Some(slave) };
        let trade = self.state.iter().flat_map(State::trades).find(|t| t.id == id);
        match trade.map(|t| t.state) {
            Some(TradeState::Open) => {}
            Some(TradeState::Sent | TradeState::Unknown) => {
                return Err(format!("Aún no se sabe si esa copia se abrió en {name}. Espera a que se confirme."));
            }
            Some(TradeState::Closing) => return Err(format!("Esa copia ya se está cerrando en {name}.")),
            Some(TradeState::Closed) => return Err(format!("Esa copia ya está cerrada en {name}.")),
            None | Some(TradeState::Ignored | TradeState::Discarded | TradeState::Rejected) => {
                return Err(format!("Esa operación no se copió en {name}."));
            }
        }
        let account = self.seen(slave).ok_or_else(|| format!("{name} no responde. No se ha enviado nada."))?;
        if !account.trade_problem.is_empty() {
            return Err(format!("{name} no puede operar: {}.", account.trade_problem));
        }
        let copy = trade.and_then(|t| t.copy.as_ref()?.position);
        if !account.positions.iter().any(|p| copy == Some(PositionId(p.id.0))) {
            return Err(format!("Esa copia ya no aparece abierta en {name}."));
        }
        Ok(())
    }

    // --- Ajustes ---

    /// Se contesta cuando esté guardado y aplicado, al fallar o si tarda demasiado. Cada uno espera al anterior.
    /// Una pausa, en cambio, se aplica ya: es un botón de seguridad, y guardarla solo sirve para el próximo arranque.
    fn change(&mut self, change: Change, answer: Answer) -> Result<()> {
        self.asked += 1;
        let number = self.asked;
        if let Change::Pause { account, paused: true } = change
            && account.is_none_or(|a| self.filed.slaves.iter().any(|s| s.account == a))
        {
            let told = self.pauses.get(&account).is_some_and(|h| h.paused && h.told);
            self.pauses.insert(account, Held { paused: true, number, told });
            self.refresh(&change)?;
        }
        self.changes.push_back(Waiting { number, change, answer, since: Instant::now() });
        self.save_next()
    }

    fn save_next(&mut self) -> Result<()> {
        // Mientras se guarda uno solo sale de la cola el que ya no puede esperar más.
        while self.saving.as_ref().is_none_or(|s| s.answer.is_none())
            || self.changes.front().is_some_and(|c| c.since.elapsed() >= self.wait_limit)
        {
            let Some(Waiting { number, change, answer, .. }) = self.changes.pop_front() else { return Ok(()) };
            // Una pausa que el archivo no tiene se quita sin necesitarlo.
            if let Change::Pause { account, paused: false } = change
                && !pauses(&self.filed, account)
                && self.pauses.get(&account).is_some_and(|h| h.paused)
            {
                self.pauses.retain(|key, held| *key != account || held.number > number);
                self.refresh(&change)?;
                answer(Ok(()));
                // Puede que el usuario la haya escrito a mano, como le dijo el aviso.
                if self.save.send(Job::Look(account)).is_err() {
                    self.pause_checked(account, Err("No se puede leer hasta reiniciar el coordinador.".into()))?;
                }
                continue;
            }
            let refused = if self.saving.is_some() {
                "Otro cambio no termina de guardarse en config.toml."
            } else if self.save.send(Job::Save(change.clone())).is_err() {
                "No se puede guardar config.toml hasta reiniciar el coordinador."
            } else {
                self.saving = Some(Saving { number, change, answer: Some(answer), since: Instant::now() });
                return Ok(());
            };
            self.refuse(&change, answer, refused, false, None)?;
        }
        Ok(())
    }

    fn check_saving(&mut self) -> Result<()> {
        if let Some(saving) = self.saving.as_mut().filter(|s| s.since.elapsed() >= self.save_limit)
            && let Some(answer) = saving.answer.take()
        {
            let change = saving.change.clone();
            self.refuse(&change, answer, "config.toml tarda demasiado en guardarse. Si termina, habrá un aviso.", true, None)?;
        }
        self.save_next()
    }

    fn settings_saved(&mut self, result: Option<std::result::Result<Settings, String>>, mut found: Option<Config>) -> Result<()> {
        let Some(Saving { number, change, answer, .. }) = self.saving.take() else { return Ok(()) };
        match (result, answer) {
            (Some(Ok(settings)), answer) => {
                self.filed = settings.rules;
                self.settle(number, &change, answer.is_none())?;
                self.refresh(&change)?;
                found = Some(self.filed.clone());
                answer.into_iter().for_each(|answer| answer(Ok(())));
            }
            (Some(Err(error)), Some(answer)) => self.refuse(&change, answer, &error, false, found.as_ref())?,
            (None, Some(answer)) => self.refuse(&change, answer, "Fallo interno al guardar config.toml.", true, found.as_ref())?,
            // Ya se había dicho que no se sabía.
            (result, None) => {
                let error = result.and_then(|r| r.err()).unwrap_or_else(|| "Fallo interno al guardar config.toml.".into());
                self.say(format!("El cambio que tardaba en guardarse no se ha guardado. {error}"))?;
            }
        }
        if let Some(found) = found {
            self.compare(&found)?;
        }
        self.save_next()
    }

    fn pause_checked(&mut self, account: Option<AccountId>, found: std::result::Result<Config, String>) -> Result<()> {
        match found {
            Ok(found) => self.compare(&found),
            Err(_) if pauses(&self.settings.rules, account) => Ok(()), // ya la ha vuelto a poner
            Err(error) => self.say(notice::resume_unchecked(self.name(account), &error)),
        }
    }

    /// Avisa de las pausas puestas que no son las que dice el archivo. No lo cambia: lo habrá escrito el usuario.
    fn compare(&mut self, found: &Config) -> Result<()> {
        let slaves = self.filed.slaves.iter().map(|s| Some(s.account));
        for account in std::iter::once(None).chain(slaves).collect::<Vec<_>>() {
            let paused = pauses(&self.settings.rules, account);
            let same = pauses(found, account) == paused;
            let waiting = self.changes.iter().map(|c| &c.change).chain(self.saving.as_ref().map(|s| &s.change));
            let waiting = waiting.into_iter().any(|c| matches!(c, Change::Pause { account: a, .. } if *a == account));
            if !same && waiting {
                continue; // aún puede guardarse, y entonces se dirá
            }
            let told = self.pauses.get(&account).is_some_and(|h| h.told);
            if told == !same {
                continue;
            }
            self.pauses.entry(account).or_insert(Held { paused, number: 0, told }).told = !same;
            let reason = "El archivo no es como lo guardó el coordinador.";
            match (same, paused) {
                (true, true) => self.say(notice::pause_saved(self.name(account)))?,
                (true, false) => {}
                (false, true) => self.say(notice::pause_unsaved(self.name(account), false, reason))?,
                (false, false) => self.say(notice::pause_left_in_file(self.name(account), reason))?,
            }
        }
        Ok(())
    }

    /// Límite conocido: si una pausa tarda en guardarse, el usuario la quita y cierra el coordinador antes de que
    /// termine, el archivo se queda en pausa. Aquí ya no se puede saber ni corregir: solo se dice.
    fn warn_unfinished(&mut self) -> Result<()> {
        for order in self.orders.unfinished() {
            self.say(order.stopped_notice())?;
            self.save_notices()?;
        }
        if let Some(Saving { change: Change::Pause { account, paused: true }, .. }) = self.saving
            && !pauses(&self.settings.rules, account)
        {
            self.say(notice::pause_may_stay(self.name(account)))?;
            self.save_notices()?;
        }
        Ok(())
    }

    /// Olvida las pausas que el archivo ya dice. `late`: ya se había contestado que no se sabía.
    fn settle(&mut self, number: u64, change: &Change, late: bool) -> Result<()> {
        if let Change::Pause { account, paused: true } = *change
            && !pauses(&self.settings.rules, account)
        {
            // Mientras tanto, el usuario la quitó: hay que quitarla también del archivo.
            self.asked += 1;
            self.pauses.insert(account, Held { paused: false, number: self.asked, told: false });
            let (number, change) = (self.asked, Change::Pause { account, paused: false });
            self.changes.push_front(Waiting { number, change, answer: Box::new(|_| ()), since: Instant::now() });
            return Ok(());
        }
        let mut saved = Vec::new();
        self.pauses.retain(|account, held| {
            let about = |c: &Change| matches!(c, Change::Pause { account: a, .. } if a == account);
            let waiting = self.changes.iter().any(|c| about(&c.change));
            let same = pauses(&self.filed, *account) == held.paused;
            let done = (about(change) && held.number <= number) || (same && !waiting);
            if done && same && held.paused && (held.told || (late && about(change))) {
                saved.push(*account);
            }
            !done
        });
        for account in saved {
            self.say(notice::pause_saved(self.name(account)))?;
        }
        Ok(())
    }

    /// Contesta que no se ha guardado, y qué pasa entonces. `unknown`: puede que sí. `found`: lo que dice el archivo.
    fn refuse(
        &mut self,
        change: &Change,
        answer: Answer,
        reason: &str,
        mut unknown: bool,
        found: Option<&Config>,
    ) -> Result<()> {
        if let Change::Pause { account, paused } = *change
            && pauses(&self.settings.rules, account) == paused
            && self.filed.slaves.iter().any(|s| account.is_none_or(|a| s.account == a))
        {
            if found.is_some_and(|f| pauses(f, account) == paused) {
                // El archivo ya dice lo que se pide, aunque no lo haya escrito el coordinador.
                let told = self.pauses.get_mut(&account).is_some_and(|h| std::mem::take(&mut h.told));
                if paused {
                    self.say(notice::pause_saved(self.name(account)))?;
                } else if told {
                    self.log("config.toml ya no dice que está en pausa.")?;
                }
                answer(Ok(()));
                return Ok(());
            }
            // Si se está quitando del archivo, no se sabe cómo quedará.
            let removing = self.saving.as_ref().map(|s| &s.change);
            let removing = removing.is_some_and(|c| matches!(c, Change::Pause { account: a, paused: false } if *a == account));
            unknown |= removing;
            if paused && !removing && found.is_none() && pauses(&self.filed, account) {
                let text = notice::pause_unchecked(self.name(account), reason);
                self.log(&text)?;
                answer(Err(text));
                return Ok(());
            }
        }
        let held = match change {
            Change::Pause { account, paused } => self.pauses.get_mut(account).filter(|h| h.paused == *paused),
            _ => None,
        };
        let first = held.is_some_and(|h| !std::mem::replace(&mut h.told, true));
        let text = match *change {
            Change::Pause { account, paused: true } if self.pauses.contains_key(&account) => {
                notice::pause_unsaved(self.name(account), unknown, reason)
            }
            Change::Pause { account, paused: false } if self.pauses.get(&account).is_some_and(|h| !h.paused) => {
                notice::pause_left_in_file(self.name(account), reason)
            }
            Change::Pause { account, paused: false } if pauses(&self.settings.rules, account) => {
                format!("{reason} {} sigue en pausa.", self.name(account).unwrap_or("El copiado"))
            }
            Change::Pause { .. } => reason.into(),
            _ if unknown => format!("{reason} No se sabe si se ha guardado."),
            _ => format!("{reason} No se ha cambiado nada."),
        };
        if first {
            self.say(text.clone())?;
        } else {
            self.log(&text)?;
        }
        answer(Err(text));
        Ok(())
    }

    fn name(&self, account: Option<AccountId>) -> Option<&str> {
        account.and_then(|a| self.settings.names.get(&a)).map(String::as_str)
    }

    /// En la consola y en los avisos del panel.
    fn say(&mut self, text: String) -> Result<()> {
        self.log(&text)?;
        self.remember(unix_ms()?, text);
        Ok(())
    }

    /// Lo puesto no es lo que dice config.toml: al reiniciar cambiaría.
    fn pause_unsaved(&self) -> bool {
        self.pauses.values().any(|h| h.told)
    }

    /// Aplica lo que dice el archivo con las pausas que mandan sobre él, por el cambio que lo provoca.
    fn refresh(&mut self, change: &Change) -> Result<()> {
        let mut settings = Settings { rules: self.filed.clone(), ..self.settings.clone() };
        for (account, held) in &self.pauses {
            match account {
                None => settings.rules.paused = held.paused,
                Some(account) => {
                    let slave = settings.rules.slaves.iter_mut().filter(|s| s.account == *account);
                    slave.for_each(|s| s.paused = held.paused);
                }
            }
        }
        if settings.rules == self.settings.rules {
            return Ok(()); // ya estaba así
        }
        let old = std::mem::replace(&mut self.settings, settings).rules;
        self.input(Input::Configure { config: self.settings.rules.clone() })?;
        for account in self.connections.keys().copied().collect::<Vec<_>>() {
            self.update_symbols(account);
        }
        self.log(&notice::changed(change, &old, &|account| format!("Cuenta {}", account.0)))?;
        self.remember(unix_ms()?, notice::changed(change, &old, &|account| self.settings.names[&account].clone()));
        Ok(())
    }

    // --- Reglas ---

    fn input(&mut self, input: Input) -> Result<()> {
        self.inputs.push_back(input);
        while let Some(input) = self.inputs.pop_front() {
            let now = (self.clock)();
            let detected_at = match &input {
                Input::Snapshot { snapshot, .. } => snapshot.taken_at,
                _ => now,
            };
            let state = self.state.take().expect("las reglas siempre devuelven el estado");
            let (state, actions) = step(state, Event { now, entropy: getrandom::u64()?, input });
            self.state = Some(state);
            self.perform(actions, Moment { detected_at, decided_at: now })?;
            self.update_tracking();
        }
        Ok(())
    }

    /// Ninguna orden sale antes de que lo anterior esté en disco.
    fn perform(&mut self, actions: Vec<Action>, moment: Moment) -> Result<()> {
        let mut unsaved: Vec<Trade> = Vec::new();
        let mut notices = Vec::new();
        for action in actions {
            match action {
                Action::Save(trade) => {
                    self.note_copied(&trade);
                    unsaved.push(trade);
                }
                Action::Send { account, order } => {
                    self.save(&mut unsaved, moment)?;
                    self.send(account, order);
                }
                Action::Notify(notice) => notices.push(notice),
            }
        }
        self.save(&mut unsaved, moment)?;
        // Lo que ocurre en la maestra se repite por cada copia: basta con decirlo una vez.
        notices.dedup_by_key(|n| notice::text(n));
        notices.iter().try_for_each(|n| self.notify(n))?;
        self.announce_copies()
    }

    fn save(&mut self, trades: &mut Vec<Trade>, moment: Moment) -> Result<()> {
        if !trades.is_empty() {
            self.store.save(trades, moment)?;
            trades.clear();
        }
        Ok(())
    }

    fn send(&mut self, account: AccountId, order: Order) {
        let sent = self.connections.get(&account).is_some_and(|c| c.link.send(&ToTerminal::order(&order)));
        if !sent {
            let Order { magic, request, .. } = order;
            self.inputs.push_back(Input::Result { account, magic, request, outcome: Outcome::NotSent });
        }
    }

    fn update_tracking(&mut self) {
        let Some(state) = &self.state else { return };
        for (account, connection) in &mut self.connections {
            let tracked = state.tracked(*account);
            if tracked != connection.tracked {
                connection.link.send(&ToTerminal::track(&tracked));
                connection.tracked = tracked;
            }
        }
    }

    // --- Para el panel: siempre después de las reglas, y si falla se sigue copiando ---

    /// Se compara con lo guardado: así no se repite tras un reinicio.
    fn note_copied(&mut self, trade: &Trade) {
        let confirmed = trade.copy.as_ref().filter(|c| c.position.is_some());
        let waited = matches!(self.store.state(trade.id), Some(TradeState::Sent | TradeState::Unknown));
        if let Some(copy) = confirmed.filter(|_| waited) {
            self.copied.entry(TradeId { slave: None, ..trade.id }).or_default().insert(copy.slave);
        }
    }

    /// Un aviso por operación, cuando ya no se espera respuesta de ninguna seguidora. Una dudosa
    /// puede tardar mucho: no se la espera, y tendrá el suyo.
    fn announce_copies(&mut self) -> Result<()> {
        if self.copied.is_empty() {
            return Ok(());
        }
        let sent = self.unfinished().filter(|t| t.state == TradeState::Sent);
        let sent: BTreeSet<TradeId> = sent.map(|t| TradeId { slave: None, ..t.id }).collect();
        let (waiting, ready) = std::mem::take(&mut self.copied).into_iter().partition(|(operation, _)| sent.contains(operation));
        self.copied = waiting;
        let ready: BTreeMap<TradeId, BTreeSet<AccountId>> = ready;
        for (operation, copied) in ready {
            let slaves = self.settings.rules.slaves.iter().map(|s| s.account);
            let accounts: Vec<AccountId> = slaves.filter(|a| copied.contains(a)).collect();
            let total = self.settings.rules.slaves.len();
            let text = self.with_names(|names| notice::copied(operation.position, &accounts, total, names));
            self.remember(unix_ms()?, text);
        }
        Ok(())
    }

    fn with_names(&self, say: impl FnOnce(&Names) -> String) -> String {
        let source = |p: PositionId| {
            self.state.iter().flat_map(State::trades).find(|t| t.id.position == p).map(|t| &t.source)
        };
        say(&Names { accounts: &self.settings.names, source: &source })
    }

    fn remember(&mut self, at: i64, text: String) {
        self.notices.push((at, text.clone()));
        self.recent.push_front((at, text));
        self.recent.truncate(NOTICES_SHOWN);
    }

    fn ask_results(&mut self, account: AccountId, snapshot: &Snapshot) -> Result<()> {
        let known = self.results.offset(account);
        let request = self.results.snapshot(account, snapshot, (self.clock)(), unix_ms()?);
        if let (Some(request), Some(connection)) = (request, self.connections.get(&account)) {
            connection.link.send(&request);
        }
        match self.results.offset(account) {
            Some(offset) if known != Some(offset) => {
                let saved = self.store.save_offset(account, offset);
                self.saved("la hora del bróker", saved)
            }
            _ => Ok(()),
        }
    }

    fn save_results(&mut self, account: AccountId, positions: Vec<ClosedPosition>, done: bool) -> Result<()> {
        let Some((offset, positions)) = self.results.received(account, positions, done) else { return Ok(()) };
        let saved = self.store.save_results(account, &positions, offset);
        if let Ok(new) = saved {
            self.results.closed(account, &positions);
            self.stored += u64::from(new > 0);
        }
        self.saved("el resultado de las operaciones", saved.map(drop))
    }

    fn save_notices(&mut self) -> Result<()> {
        for (at, text) in std::mem::take(&mut self.notices) {
            let saved = self.store.save_notice(at, &text);
            self.saved("un aviso", saved)?;
        }
        Ok(())
    }

    /// Dice el primer fallo, y no se repite hasta que algo se vuelva a guardar.
    fn saved(&mut self, what: &str, result: Result<()>) -> Result<()> {
        let failed = result.is_err();
        if let Err(error) = result
            && !self.unsaved
        {
            self.log(&format!("No se pudo guardar {what}: {error}. Se sigue copiando"))?;
        }
        self.unsaved = failed;
        Ok(())
    }

    /// Lo que hayan pedido los paneles y el estado, si toca. Sin paneles no hace nada.
    fn update_panels(&mut self) -> Result<()> {
        let master = self.settings.rules.master;
        let connection = self.connections.get_mut(&master);
        let (link, charted) = connection.map(|c| (&c.link, &mut c.charted)).unzip();
        if let (Some(request), Some(link)) = (self.panels.chart(charted), link) {
            link.send(&request);
        }
        self.panels.send_candles(self.results.offset(master));
        if self.panels.state_due() {
            let trades = self.state.iter().flat_map(State::trades);
            let results = |account| (self.results.offset(account), self.results.recovered(account));
            let notices = self.recent.iter().cloned();
            let mut state = view::state(&self.settings, &self.accounts, trades, results, self.stored, notices, unix_ms()?);
            state.pause_unsaved = self.pause_unsaved();
            state.master_order = self.orders.action().cloned();
            self.panels.send_state(state);
        }
        Ok(())
    }

    // --- Avisos y comandos ---

    fn notify(&mut self, notice: &Notice) -> Result<()> {
        let text = notice::text(notice);
        self.log(&text)?;
        let at = unix_ms()?;
        self.remember(at, self.with_names(|names| notice::for_panel(notice, names)));
        match notice {
            Notice::TerminalUp { account } => {
                self.down.remove(account);
                let seen = self.accounts.entry(*account).or_default();
                (seen.up, seen.down_since) = (true, None);
                return Ok(()); // buena noticia: basta con la consola
            }
            Notice::TerminalDown { account } => {
                self.down.insert(*account);
                let seen = self.accounts.entry(*account).or_default();
                (seen.up, seen.down_since) = (false, Some(at));
            }
            _ => {}
        }
        let master = self.settings.rules.master;
        let master_sees_it = self.connections.contains_key(&master) && !self.down.contains(&master);
        for (_, connection) in self.connections.iter().filter(|(a, _)| (**a == master) == master_sees_it) {
            connection.link.send(&ToTerminal::Alert { text: text.clone() });
        }
        Ok(())
    }

    fn log(&self, text: &str) -> Result<()> {
        let _ = self.print.send(format!("{}  {text}", self.store.local_time()?));
        Ok(())
    }

    /// `None` si hay que parar.
    fn command(&mut self, text: &str) -> Result<Option<String>> {
        let answer = match text.split_whitespace().collect::<Vec<_>>().as_slice() {
            ["salir"] => return Ok(None),
            ["estado"] => self.status(),
            ["terminar", position, slave, confirmation @ ..] => {
                let trade = position.parse().ok().zip(slave.parse().ok()).map(|(p, s)| TradeId {
                    master: self.settings.rules.master,
                    position: PositionId(p),
                    slave: Some(AccountId(s)),
                });
                match trade.filter(|id| self.unfinished().any(|t| t.id == *id)) {
                    None => format!("No hay ninguna operación {position} sin terminar en {slave}"),
                    Some(trade) if *confirmation == ["confirmar"] => {
                        self.input(Input::Finish { trade })?;
                        "Hecho. Comprueba el resultado con: estado".into()
                    }
                    Some(_) => format!(
                        "El copiador dejará de vigilar la operación {position} en {slave}. Hazlo solo si has comprobado en \
                         esa terminal que su copia está cerrada. Para seguir: terminar {position} {slave} confirmar"
                    ),
                }
            }
            _ => HELP.into(),
        };
        Ok(Some(answer))
    }

    fn unfinished(&self) -> impl Iterator<Item = &Trade> {
        self.state.iter().flat_map(State::trades).filter(|t| !t.state.is_final())
    }

    fn status(&self) -> String {
        let mut lines = Vec::new();
        for account in self.settings.servers.keys() {
            let role = if *account == self.settings.rules.master { "maestra" } else { "seguidora" };
            let state = match self.connections.contains_key(account) {
                false => "sin conexión",
                true if self.down.contains(account) => "conectada, pero no responde",
                true => "conectada",
            };
            lines.push(format!("{} ({role}): {state}", account.0));
        }
        for trade in self.unfinished() {
            let slave = notice::slave(&trade.id).0;
            lines.push(format!("operación {}: {} en {slave}", trade.id.position.0, notice::state(trade.state)));
        }
        lines.join("\n")
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::mpsc::channel;
    use std::thread::{self, JoinHandle};

    use super::*;

    const CONFIG: &str = "clave_local = 'k'\ndivisa = 'USD'\nmaestra = { cuenta = 1001, servidor = 'D' }\nsimbolo = {}\n\
                          [[seguidora]]\ncuenta = 2001\nservidor = 'D'\nlotaje = { modo = 'mismo' }\n";
    const PAUSED: &str = "El copiado está en pausa, pero";

    type Answered = (&'static str, std::result::Result<(), String>);

    /// Un motor sin terminales, y en el sitio de quien guarda, la prueba.
    struct Desk {
        engine: JoinHandle<Result<()>>,
        tx: Sender<Message>,
        saving: Receiver<Job>,
        lines: Receiver<String>,
        answers: (Sender<Answered>, Receiver<Answered>),
        _dir: tempfile::TempDir,
    }

    impl Desk {
        fn new(limit: Duration) -> Desk {
            let dir = tempfile::tempdir().unwrap();
            let ((print, lines), (save, saving), (tx, rx)) = (channel(), channel(), channel());
            let db = dir.path().join("r.sqlite");
            let mut engine = Engine::new(settings(false), &db, Arc::new(|| 1), print, save).unwrap();
            (engine.save_limit, engine.wait_limit) = (limit, limit);
            Desk { engine: thread::spawn(move || engine.run(rx)), tx, saving, lines, answers: channel(), _dir: dir }
        }

        fn pause(&self, name: &'static str, paused: bool) {
            let answer = self.answers.0.clone();
            let change = Change::Pause { account: None, paused };
            self.tx.send(Message::Change(change, Box::new(move |result| answer.send((name, result)).unwrap()))).unwrap();
        }

        /// Al volver, el motor ya ha atendido todo lo anterior.
        fn command(&self, text: &str) {
            let (reply, answer) = channel();
            self.tx.send(Message::Command(text.into(), reply)).unwrap();
            answer.recv_timeout(Duration::from_secs(5)).unwrap();
        }

        fn saved(&self, result: Option<std::result::Result<Settings, String>>) {
            self.tx.send(Message::Saved(result, None)).unwrap();
            self.command("estado");
        }

        fn answer(&self) -> Answered {
            self.answers.1.recv_timeout(Duration::from_secs(5)).expect("no se contesta")
        }

        fn logged(&self, text: &str) -> bool {
            self.lines.try_iter().any(|line| line.contains(text))
        }

        fn quiet(&self) -> bool {
            self.saving.try_recv().is_err() && self.answers.1.try_recv().is_err()
        }
    }

    fn settings(paused: bool) -> Settings {
        Settings::parse(&format!("pausada = {paused}\n{CONFIG}")).unwrap()
    }

    const LONG: Duration = Duration::from_secs(60);

    #[test]
    fn changes_are_saved_one_at_a_time_and_the_engine_goes_on() {
        let desk = Desk::new(LONG);
        desk.pause("uno", true);
        desk.pause("dos", false);
        // Nadie termina de guardar el primero: el motor sigue, y el segundo espera su turno.
        desk.command("estado");
        assert!(matches!(desk.saving.try_recv(), Ok(Job::Save(Change::Pause { paused: true, .. }))) && desk.quiet());
        desk.saved(Some(Ok(settings(true))));
        assert_eq!(desk.answer(), ("uno", Ok(())));
        assert!(matches!(desk.saving.try_recv(), Ok(Job::Save(Change::Pause { paused: false, .. }))) && desk.quiet());
        desk.saved(Some(Ok(settings(false))));
        assert_eq!(desk.answer(), ("dos", Ok(())));
        desk.command("salir");
        desk.engine.join().unwrap().unwrap();
    }

    #[test]
    fn if_nobody_can_save_every_change_is_answered() {
        let mut desk = Desk::new(LONG);
        desk.pause("en curso", true);
        desk.pause("en espera", true);
        desk.command("estado");
        desk.saving = channel().1; // muere quien guarda
        desk.saved(None); // con el primero a medias
        let (name, error) = desk.answer();
        let error = error.unwrap_err();
        assert!(name == "en curso" && error.contains("no se sabe si se ha guardado") && error.contains(PAUSED), "{error}");
        desk.pause("después", true);
        for expected in ["en espera", "después"] {
            let (name, error) = desk.answer();
            let error = error.unwrap_err();
            assert!(name == expected && error.contains("no se ha guardado") && error.contains(PAUSED), "{error}");
        }
        assert!(desk.logged("guardar"));
    }

    #[test]
    fn closing_while_a_pause_is_still_being_saved_says_it_may_stay() {
        for resumed in [true, false] {
            let desk = Desk::new(Duration::ZERO);
            desk.pause("pausa", true);
            assert!(desk.answer().1.is_err());
            if resumed {
                desk.pause("reanudar", false);
                assert_eq!(desk.answer(), ("reanudar", Ok(())));
            }
            desk.command("salir");
            desk.engine.join().unwrap().unwrap();
            assert_eq!(desk.lines.try_iter().any(|line| line.contains("puede que config.toml")), resumed);
        }
    }

    /// Sin hilos: la prueba decide cuándo acaba cada guardado.
    struct Bench {
        engine: Engine,
        saving: Receiver<Job>,
        lines: Receiver<String>,
        answers: (Sender<Answered>, Receiver<Answered>),
        _dir: tempfile::TempDir,
    }

    impl Bench {
        fn new() -> Bench {
            let dir = tempfile::tempdir().unwrap();
            let ((print, lines), (save, saving)) = (channel(), channel());
            let mut engine = Engine::new(settings(false), &dir.path().join("r.sqlite"), Arc::new(|| 1), print, save).unwrap();
            (engine.save_limit, engine.wait_limit) = (LONG, LONG);
            Bench { engine, saving, lines, answers: channel(), _dir: dir }
        }

        fn send(&mut self, name: &'static str, change: Change) {
            let answer = self.answers.0.clone();
            self.engine.change(change, Box::new(move |result| answer.send((name, result)).unwrap())).unwrap();
            self.agrees();
        }

        fn pause(&mut self, name: &'static str, paused: bool) {
            self.send(name, Change::Pause { account: None, paused });
        }

        fn late(&mut self) {
            (self.engine.save_limit, self.engine.wait_limit) = (Duration::ZERO, Duration::ZERO);
            self.engine.check_saving().unwrap();
            (self.engine.save_limit, self.engine.wait_limit) = (LONG, LONG);
            self.agrees();
        }

        /// Pasa el tiempo que un cambio puede esperar a que se guarde el anterior.
        fn waited(&mut self) {
            self.engine.wait_limit = Duration::ZERO;
            self.engine.check_saving().unwrap();
            self.engine.wait_limit = LONG;
            self.agrees();
        }

        fn saved(&mut self, result: Option<std::result::Result<Settings, String>>) {
            self.engine.settings_saved(result, None).unwrap();
            self.agrees();
        }

        /// Las reglas usan la misma configuración que el resto del motor.
        fn agrees(&self) {
            let state = format!("{:?}", self.engine.state);
            assert!(state.contains(&format!("{:?}", self.engine.settings.rules)));
        }

        fn paused(&self) -> (bool, bool) {
            (self.engine.settings.rules.paused, self.engine.pause_unsaved())
        }

        fn answer(&self) -> Answered {
            self.answers.1.try_recv().expect("no se contesta")
        }

        fn logged(&self, text: &str) -> bool {
            self.lines.try_iter().any(|line| line.contains(text))
        }
    }

    const DISK: &str = "disco lleno";

    #[test]
    fn a_save_that_takes_too_long_is_answered_and_may_still_arrive() {
        let mut bench = Bench::new();
        bench.pause("en curso", true);
        bench.send("en espera", Change::Lot { account: AccountId(2001), lot: LotMode::Proportional });
        bench.late();
        let (name, error) = bench.answer();
        let error = error.unwrap_err();
        assert!(name == "en curso" && error.contains("no se sabe si se ha guardado") && error.contains(PAUSED), "{error}");
        // El otro no ha empezado: de ese sí se sabe, y no se queda esperando.
        let (name, error) = bench.answer();
        assert!(name == "en espera" && error.unwrap_err().contains("No se ha cambiado nada"));
        assert_eq!((bench.saving.try_iter().count(), bench.paused()), (1, (true, true)));
        // Se guardó tarde, y se dice. Nadie recibe otra respuesta.
        bench.saved(Some(Ok(settings(true))));
        assert!(bench.logged("ya está guardada") && bench.answers.1.try_recv().is_err());
        assert_eq!(bench.paused(), (true, false));
        // Y ya se puede volver a cambiar, desde lo que hay de verdad.
        bench.pause("reanudar", false);
        bench.late();
        let error = bench.answer().1.unwrap_err();
        assert!(error.contains("El copiado sigue en pausa") && !error.contains("No se ha cambiado nada"), "{error}");
        bench.saved(Some(Err(DISK.into())));
        assert!(bench.logged(DISK) && bench.paused() == (true, false));
    }

    #[test]
    fn a_pause_saved_after_resuming_is_taken_out_of_the_file() {
        for works in [true, false] {
            let mut bench = Bench::new();
            bench.pause("pausa", true);
            bench.late();
            bench.pause("reanudar", false);
            assert!(bench.answer().1.is_err());
            assert_eq!((bench.answer(), bench.paused()), (("reanudar", Ok(())), (false, false)));
            assert!(matches!(bench.saving.try_iter().collect::<Vec<_>>()[..], [Job::Save(_), Job::Look(None)]));
            // Llega tarde al archivo: manda lo último que pidió el usuario.
            bench.saved(Some(Ok(settings(true))));
            assert!(!bench.paused().0 && matches!(bench.saving.try_recv(), Ok(Job::Save(Change::Pause { paused: false, .. }))));
            bench.saved(Some(if works { Ok(settings(false)) } else { Err(DISK.into()) }));
            assert_eq!(bench.paused(), (false, !works));
            assert_eq!(bench.logged("config.toml dice que está en pausa"), !works);
            // De ahí se sale con cualquiera de los dos botones.
            if !works {
                bench.pause("otra vez", true);
                bench.saved(Some(Ok(settings(true))));
                assert_eq!((bench.answer(), bench.paused()), (("otra vez", Ok(())), (true, false)));
            }
        }
    }

    #[test]
    fn a_pause_wins_over_a_resume_that_was_not_finished() {
        let mut bench = Bench::new();
        bench.pause("1", true);
        bench.saved(Some(Ok(settings(true))));
        bench.pause("2", false);
        bench.pause("3", true);
        bench.saved(Some(Ok(settings(false))));
        assert!(bench.paused().0 && !bench.logged("reanudado"));
        bench.saved(Some(Ok(settings(true))));
        assert_eq!(bench.paused(), (true, false));
        assert_eq!([bench.answer(), bench.answer(), bench.answer()], ["1", "2", "3"].map(|n| (n, Ok(()))));
    }

    #[test]
    fn a_pause_refused_while_another_is_being_saved_is_saved_with_it() {
        let mut bench = Bench::new();
        bench.pause("1", true);
        bench.late();
        bench.pause("2", true);
        assert_eq!(bench.paused(), (true, true));
        bench.saved(Some(Ok(settings(true))));
        assert_eq!(bench.paused(), (true, false));
        assert!(bench.logged("La pausa general ya está guardada"));
    }

    #[test]
    fn pausing_again_while_the_file_cannot_be_read_says_it_was_saved() {
        let mut bench = Bench::new();
        bench.pause("1", true);
        bench.saved(Some(Ok(settings(true))));
        bench.answer().1.unwrap();
        bench.pause("2", true);
        bench.late();
        let error = bench.answer().1.unwrap_err();
        assert!(error.contains("Ya estaba guardada") && !error.contains("perde") && !bench.paused().1, "{error}");
        // Como se prometió, se avisa cuando termina.
        bench.saved(Some(Ok(settings(true))));
        assert!(bench.logged("La pausa general ya está guardada"));
    }

    #[test]
    fn pausing_again_while_the_resume_is_being_saved_is_not_called_saved() {
        let mut bench = Bench::new();
        bench.pause("1", true);
        bench.saved(Some(Ok(settings(true))));
        bench.answer().1.unwrap();
        bench.pause("2", false);
        bench.late();
        bench.answer().1.unwrap_err();
        bench.pause("3", true);
        let error = bench.answer().1.unwrap_err();
        assert!(error.contains("no se sabe si se ha guardado"), "{error}");
        // Se guarda tarde lo de reanudar: la pausa sigue, y ya no está en el archivo.
        bench.saved(Some(Ok(settings(false))));
        assert_eq!(bench.paused(), (true, true));
    }

    #[test]
    fn a_resume_is_answered_even_if_nobody_can_look_at_the_file() {
        let mut bench = Bench::new();
        bench.saving = channel().1;
        bench.pause("pausa", true);
        assert!(bench.answer().1.is_err());
        bench.pause("reanudar", false);
        assert_eq!((bench.answer(), bench.paused()), (("reanudar", Ok(())), (false, false)));
        assert!(bench.logged("no se ha podido comprobar"));
        // Si ya la ha vuelto a poner, no viene a cuento.
        bench.pause("otra vez", true);
        bench.engine.pause_checked(None, Err("no se lee".into())).unwrap();
        assert!(!bench.logged("no se ha podido comprobar"));
    }

    /// Guardados que salen bien, fallan, se interrumpen o tardan al azar, y cuya respuesta puede llegar cuando el
    /// archivo ya es otro; un usuario que pulsa sin parar y, a veces, escribe o borra una pausa a mano. Tras cada paso,
    /// lo que se dice es verdad.
    #[test]
    fn whatever_is_pressed_or_written_by_hand_what_is_said_is_true() {
        let mut seed = 7_u64;
        let mut dice = |sides: u64| {
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
            (seed >> 33) % sides
        };
        let both = |rules: &Config| [rules.paused, rules.slaves[0].paused];
        for round in 0..300 {
            let mut bench = Bench::new();
            // Lo que hay en el archivo, y lo que cree quien guarda.
            let (mut file, mut known) = (settings(false), settings(false));
            let mut pressed = [false; 2];
            let mut refused = [false; 2]; // se le dijo que la última reanudación no se pudo hacer
            let by_hand = round % 2 == 0;
            let mut jobs = VecDeque::new();
            // Lo hecho por quien guarda que el motor aún no sabe, y las pausas que vio en el archivo, si pudo leerlo.
            let mut answers: VecDeque<(Message, Option<[bool; 2]>)> = VecDeque::new();
            let mut touched = false; // a mano, desde que se miró por última vez
            let mut trace = Vec::new();
            for _ in 0..40 {
                let before = both(&bench.engine.settings.rules);
                let mut found = None; // lo que el motor acaba de saber del archivo
                match dice(12) {
                    n @ 0..=3 => {
                        let who = n as usize % 2;
                        let (account, paused) = ([None, Some(AccountId(2001))][who], dice(2) == 0);
                        (pressed[who], refused[who]) = (paused, false);
                        trace.push(format!("pulsa {who} {paused}"));
                        bench.send(["general", "suya"][who], Change::Pause { account, paused });
                    }
                    4 => {
                        let lot = [LotMode::Same, LotMode::Proportional][dice(2) as usize];
                        trace.push(format!("{lot:?}"));
                        bench.send("lote", Change::Lot { account: AccountId(2001), lot });
                    }
                    5 => {
                        trace.push("tarda".into());
                        bench.late();
                    }
                    6 => {
                        trace.push("espera demasiado".into());
                        bench.waited();
                    }
                    7 if by_hand && dice(3) == 0 => {
                        let paused = match dice(2) {
                            0 => &mut file.rules.paused,
                            _ => &mut file.rules.slaves[0].paused,
                        };
                        *paused = !*paused;
                        touched = true;
                        trace.push(format!("a mano {:?}", both(&file.rules)));
                    }
                    7..=9 => match jobs.pop_front() {
                        Some(Job::Save(change)) => {
                            let how = dice(5);
                            let result = match how {
                                0..=2 if file != known => Some(Err("Has cambiado config.toml.".to_string())),
                                0..=2 => {
                                    match &change {
                                        Change::Pause { account: None, paused } => file.rules.paused = *paused,
                                        Change::Pause { paused, .. } => file.rules.slaves[0].paused = *paused,
                                        Change::Lot { lot, .. } => file.rules.slaves[0].lot = *lot,
                                        Change::Symbol { .. } => {}
                                    }
                                    known = file.clone();
                                    Some(Ok(file.clone()))
                                }
                                3 => Some(Err(DISK.into())),
                                _ => None,
                            };
                            let (saved, read) = (matches!(result, Some(Ok(_))), dice(4) > 0);
                            trace.push(format!("{change:?}: {how}, lee {read}"));
                            let rules = (read && !saved).then(|| file.rules.clone());
                            answers.push_back((Message::Saved(result, rules), (read || saved).then(|| both(&file.rules))));
                            touched = false;
                        }
                        Some(Job::Look(account)) => {
                            let read = dice(4) > 0;
                            trace.push(format!("mira {account:?} {read}"));
                            let rules = if read { Ok(file.rules.clone()) } else { Err("no se lee".into()) };
                            answers.push_back((Message::Found(account, rules), read.then(|| both(&file.rules))));
                            touched = false;
                        }
                        None => continue,
                    },
                    _ => {
                        let Some((message, seen)) = answers.pop_front() else { continue };
                        trace.push("llega".into());
                        found = seen;
                        match message {
                            Message::Saved(result, found) => bench.engine.settings_saved(result, found).unwrap(),
                            Message::Found(account, found) => bench.engine.pause_checked(account, found).unwrap(),
                            _ => unreachable!(),
                        }
                    }
                }
                bench.agrees();
                jobs.extend(bench.saving.try_iter());
                let (now, written) = (both(&bench.engine.settings.rules), both(&file.rules));
                let busy = bench.engine.saving.is_some() || !bench.engine.changes.is_empty();
                let idle = !busy && jobs.is_empty() && answers.is_empty();
                for who in 0..2 {
                    assert!(!pressed[who] || now[who], "no está en pausa tras pulsarla: {trace:?}");
                    assert!(before[who] || !now[who] || pressed[who], "se pausa sin pedirlo: {trace:?}");
                }
                for (name, result) in bench.answers.1.try_iter().filter(|(name, _)| *name != "lote") {
                    let who = usize::from(name == "suya");
                    match result {
                        Ok(()) => assert!(!idle || now[who] == (pressed[who] || refused[who]), "se contestó que sí: {trace:?}"),
                        Err(text) => {
                            refused[who] |= text.contains("sigue en pausa");
                            // Al contestar una pausa puede tocarle, en el mismo paso, a la reanudación que esperaba.
                            let says = ["está en pausa, pero", "está en pausa. Ya", "sigue en pausa"].iter().any(|s| text.contains(s));
                            assert!(!says || text.contains("no está en pausa") || before[who] || now[who], "{text} {trace:?}");
                            assert!(!(text.contains("se perderá") && found.is_some_and(|f| f[who])), "{text} {trace:?}");
                        }
                    }
                }
                if !idle {
                    continue;
                }
                if !by_hand {
                    assert_eq!(both(&bench.engine.filed), written, "{trace:?}");
                }
                if !by_hand || (!touched && found.is_some()) {
                    let (says, differs) = (bench.engine.pause_unsaved(), now != written);
                    // Solo puede sobrar, y si no se pudo leer el archivo tras un guardado fallido.
                    assert!(says == differs || (says && found.is_none()), "{says} {now:?} {written:?} {trace:?}");
                }
            }
        }
    }
}
