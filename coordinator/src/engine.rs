//! Un solo hilo atiende todos los sucesos: los pasa a las reglas, guarda y envía.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::Path;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::time::Duration;

use copier_core::{
    AccountId, Action, Event, Input, Notice, Order, Outcome, PositionId, Snapshot, State, Track, Trade, TradeId,
    TradeState, step,
};

use crate::Result;
use crate::config::Settings;
use crate::file::Change;
use crate::notice::{self, Names};
use crate::panel::{PanelHello, PanelLink, Panels, Request};
use crate::protocol::{self, ClosedPosition, FromTerminal, Hello, Role, ToTerminal};
use crate::results::Results;
use crate::server::{Clock, Link};
use crate::store::{Moment, Store, unix_ms};
use crate::view::{self, Account};

const TICK: Duration = Duration::from_millis(100);
/// Sin fotos válidas en este tiempo, otra terminal puede ocupar su sitio.
const REPLACEABLE_MS: u64 = 3_000;
/// Los avisos que ve el panel.
const NOTICES_SHOWN: usize = 20;

pub const HELP: &str = "Comandos: estado | terminar <operación> <seguidora> | salir";

/// Recibe si un cambio de ajustes se guardó y se aplicó, o por qué no.
pub type Answer = Box<dyn FnOnce(std::result::Result<(), String>) + Send>;

pub enum Message {
    Hello(u64, Hello, Link),
    Terminal(u64, std::result::Result<FromTerminal, String>),
    Closed(u64),
    Panel(u64, PanelHello, PanelLink),
    Request(u64, Request),
    PanelClosed(u64),
    /// Algo que decir en la consola.
    Log(String),
    Command(String, Sender<String>),
    Change(Change, Answer),
    /// Cómo acabó de guardarse el cambio en curso.
    Saved(std::result::Result<Settings, String>),
}

pub struct Engine {
    /// Sus reglas son siempre las mismas que las de `state`: cambian a la vez, en `configure`.
    settings: Settings,
    /// Los cambios de ajustes, en orden. El primero se está guardando, en otro hilo: el disco no frena la copia.
    changes: VecDeque<(Change, Answer)>,
    save: Sender<Change>,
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
    /// Lo último que se supo de cada cuenta, para el panel.
    accounts: BTreeMap<AccountId, Account>,
    /// Los últimos avisos, el más reciente primero: construir el estado no lee el disco.
    recent: VecDeque<(i64, String)>,
}

struct Connection {
    id: u64,
    link: Link,
    /// Última foto válida o, si aún no hay, el momento de conectar.
    last_valid: u64,
    tracked: Vec<Track>,
    /// Los últimos símbolos que se le pidieron, y de cuáles quiere velas el panel.
    symbols: Vec<String>,
    charted: BTreeSet<String>,
}

impl Engine {
    pub fn new(settings: Settings, db: &Path, clock: Clock, print: Sender<String>, save: Sender<Change>) -> Result<Engine> {
        let (store, trades) = Store::open(db)?;
        let state = State::restore(settings.rules.clone(), trades, clock()).map_err(|e| notice::restore_error(&e))?;
        let recent = store.notices(NOTICES_SHOWN).unwrap_or_default().into();
        Ok(Engine {
            settings,
            changes: VecDeque::new(),
            save,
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
            accounts: BTreeMap::new(),
            recent,
        })
    }

    /// Un error al guardar una operación detiene el programa: sin registro no se puede operar
    /// con seguridad. Los resultados y avisos no: solo los usa el panel.
    pub fn run(mut self, messages: Receiver<Message>) -> Result<()> {
        let result = self.serve(messages);
        self.connections.values().for_each(|c| c.link.close());
        self.panels.close();
        result
    }

    fn serve(&mut self, messages: Receiver<Message>) -> Result<()> {
        let mut last_tick = std::time::Instant::now();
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
                Ok(Message::Request(id, request)) => self.panels.request(id, request),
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
                Ok(Message::Change(change, answer)) => self.change(change, answer),
                Ok(Message::Saved(result)) => self.settings_saved(result)?,
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return Ok(()),
            }
            if last_tick.elapsed() >= TICK {
                last_tick = std::time::Instant::now();
                self.input(Input::Tick)?;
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
        let connection = Connection { id, link, last_valid: (self.clock)(), tracked, symbols, charted };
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
        if !hello.demo {
            return Err("la cuenta no es demo".into());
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
            Ok(FromTerminal::Managed(_)) => Ok(()), // todavía no se usa
            Ok(FromTerminal::Hello(_)) => self.reject_message(account, "saludo repetido"),
            Err(error) => self.reject_message(account, &error),
        }
    }

    fn reject_message(&mut self, account: AccountId, error: &str) -> Result<()> {
        self.log(&format!("Mensaje no válido de la cuenta {}: {error}. Se desconecta", account.0))?;
        self.drop_connection(account)
    }

    // --- Ajustes ---

    /// Se contesta cuando esté guardado y aplicado, o al fallar. Cada uno espera a que termine el anterior.
    fn change(&mut self, change: Change, answer: Answer) {
        self.changes.push_back((change, answer));
        if self.changes.len() == 1 {
            self.save_next();
        }
    }

    fn save_next(&self) {
        if let Some((change, _)) = self.changes.front() {
            let _ = self.save.send(change.clone());
        }
    }

    fn settings_saved(&mut self, result: std::result::Result<Settings, String>) -> Result<()> {
        let Some((change, answer)) = self.changes.pop_front() else { return Ok(()) };
        let result = match result {
            Ok(settings) => {
                self.configure(&change, settings)?;
                Ok(())
            }
            Err(error) => Err(error),
        };
        answer(result);
        self.save_next();
        Ok(())
    }

    fn configure(&mut self, change: &Change, settings: Settings) -> Result<()> {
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
            let state = view::state(&self.settings, &self.accounts, trades, results, self.stored, notices, unix_ms()?);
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
    use std::thread;

    use super::*;

    const CONFIG: &str = "clave_local = 'k'\ndivisa = 'USD'\nmaestra = { cuenta = 1001, servidor = 'D' }\nsimbolo = {}\n\
                          [[seguidora]]\ncuenta = 2001\nservidor = 'D'\nlotaje = { modo = 'mismo' }\n";

    #[test]
    fn changes_are_saved_one_at_a_time_and_the_engine_goes_on() {
        let dir = tempfile::tempdir().unwrap();
        let ((print, _lines), (save, saving), (tx, rx)) = (channel(), channel(), channel());
        let settings = Settings::parse(CONFIG).unwrap();
        let engine = Engine::new(settings.clone(), &dir.path().join("r.sqlite"), Arc::new(|| 1), print, save).unwrap();
        let engine = thread::spawn(move || engine.run(rx));
        let (answer, answers) = channel();
        for (name, paused) in [("uno", true), ("dos", false)] {
            let answer = answer.clone();
            let change = Change::Pause { account: None, paused };
            tx.send(Message::Change(change, Box::new(move |result| answer.send((name, result)).unwrap()))).unwrap();
        }
        let command = |text: &str| {
            let (reply, answer) = channel();
            tx.send(Message::Command(text.into(), reply)).unwrap();
            answer.recv_timeout(Duration::from_secs(5)).unwrap()
        };
        // Nadie termina de guardar el primero: el motor sigue, y el segundo espera su turno.
        command("estado");
        assert!(matches!(saving.try_recv(), Ok(Change::Pause { paused: true, .. })));
        assert!(saving.try_recv().is_err() && answers.try_recv().is_err());
        tx.send(Message::Saved(Err("disco lleno".into()))).unwrap();
        command("estado");
        assert_eq!(answers.try_recv(), Ok(("uno", Err("disco lleno".into()))));
        assert!(matches!(saving.try_recv(), Ok(Change::Pause { paused: false, .. })) && answers.try_recv().is_err());
        tx.send(Message::Saved(Ok(settings))).unwrap();
        command("estado");
        assert_eq!(answers.try_recv(), Ok(("dos", Ok(()))));
        command("salir");
        engine.join().unwrap().unwrap();
    }
}
