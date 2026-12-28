use std::collections::{BTreeMap, BTreeSet};

use crate::copy::{self, Context};
use crate::link::Link;
use crate::opening;
use crate::types::*;

#[derive(Clone, Debug)]
pub struct State {
    pub(crate) config: Config,
    pub(crate) master: Link,
    /// En el mismo orden que `config.slaves`.
    pub(crate) slaves: Vec<Link>,
    pub(crate) trades: BTreeMap<TradeId, Trade>,
    /// Copias de operaciones ya terminadas que se están cerrando, por `magic`.
    late_closes: BTreeMap<Magic, Retry>,
    /// Posiciones ajenas de las que ya se avisó: cuenta y posición.
    foreign: BTreeSet<(AccountId, PositionId)>,
    /// Cuándo se reanudó cada seguidora, y si falta por mirar una foto de la maestra hecha después.
    /// No se guarda: tras un reinicio, lo ya abierto se ignora.
    pub(crate) resumed: BTreeMap<AccountId, (u64, bool)>,
    /// Hora del primer suceso, para avisar de las terminales que no llegan a conectar.
    started: Option<u64>,
}

/// Conectar, sincronizar y mandar la primera foto lleva unos segundos.
const STARTUP_MS: u64 = 10_000;

impl State {
    pub fn new(config: Config) -> State {
        let slaves = config.slaves.iter().map(|_| Link::default()).collect();
        State {
            config,
            master: Link::default(),
            slaves,
            trades: BTreeMap::new(),
            late_closes: BTreeMap::new(),
            foreign: BTreeSet::new(),
            resumed: BTreeMap::new(),
            started: None,
        }
    }

    /// Recupera las operaciones guardadas. Lo enviado antes de parar pasa a ser dudoso.
    pub fn restore(config: Config, trades: Vec<Trade>, now: u64) -> Result<State, RestoreError> {
        let mut state = State::new(config);
        for mut trade in trades {
            if let Some(copy) = trade.copy.as_ref().filter(|_| !trade.state.is_final()) {
                for account in [trade.id.master, copy.slave] {
                    if state.link(account).is_none() {
                        return Err(RestoreError::AccountRemoved { trade: trade.id, account });
                    }
                }
                trade.resume(now);
            }
            state.trades.insert(trade.id, trade);
        }
        Ok(state)
    }

    pub fn trades(&self) -> impl Iterator<Item = &Trade> {
        self.trades.values()
    }

    /// Lo que el EA de esa cuenta debe buscar en su historial.
    pub fn tracked(&self, account: AccountId) -> Vec<Track> {
        let unfinished = self.trades.values().filter(|t| !t.state.is_final());
        let mut tracked: Vec<Track> = unfinished
            .filter_map(|trade| {
                let copy = trade.copy.as_ref()?;
                if trade.id.master == account {
                    return Some(Track::Position(trade.id.position));
                }
                let search = Track::Magic { magic: copy.magic, since: copy.created_at };
                (copy.slave == account).then(|| copy.position.map_or(search, Track::Position))
            })
            .collect();
        tracked.dedup(); // la maestra, una vez aunque tenga varias copias
        tracked
    }

    /// Las operaciones abiertas no leen la configuración: siguen como empezaron.
    fn configure(&mut self, config: Config, now: u64) {
        let accounts = |c: &Config| (c.master, c.slaves.iter().map(|s| s.account).collect::<Vec<_>>());
        if accounts(&config) != accounts(&self.config) {
            return;
        }
        for (old, new) in self.config.slaves.iter().zip(&config.slaves) {
            if self.config.pauses(old) && !config.pauses(new) {
                self.resumed.insert(new.account, (now, true));
            }
        }
        self.config = config;
    }

    fn advance_trades(&mut self, now: u64, out: &mut Vec<Action>) {
        let unfinished: Vec<TradeId> = self.trades.values().filter(|t| !t.state.is_final()).map(|t| t.id).collect();
        unfinished.into_iter().for_each(|id| self.change_trade(id, now, out, copy::advance));
    }

    /// Cambia una operación sin terminar, con las últimas fotos de sus dos cuentas.
    fn change_trade(
        &mut self,
        id: TradeId,
        now: u64,
        out: &mut Vec<Action>,
        change: impl FnOnce(&mut Trade, &Context, &mut Vec<Action>),
    ) {
        let Some(trade) = self.trades.get_mut(&id).filter(|t| !t.state.is_final()) else { return };
        let account = trade.copy.as_ref().map(|c| c.slave);
        let Some(index) = self.config.slaves.iter().position(|s| Some(s.account) == account) else { return };
        let ctx = Context { now, master: &self.master, slave: &self.slaves[index] };
        copy::save_first(trade, out, |trade, out| change(trade, &ctx, out));
    }

    /// Posiciones que no pertenecen a ninguna operación viva: copias tardías y ajenas.
    fn check_strays(&mut self, now: u64, out: &mut Vec<Action>) {
        for (slave, link) in self.config.slaves.iter().zip(&self.slaves) {
            let account = slave.account;
            for position in link.view(now).into_iter().flat_map(|v| &v.positions) {
                let owner = self.trades.values().find(|t| t.is_copy(account, position.magic));
                let Some(trade) = owner else {
                    if self.foreign.insert((account, position.id)) {
                        out.push(Action::Notify(Notice::ForeignPosition { account, position: position.id }));
                    }
                    continue;
                };
                if !trade.state.is_final() {
                    continue;
                }
                let retry = self.late_closes.entry(position.magic).or_insert_with(|| {
                    out.push(Action::Notify(Notice::LateCopy { trade: trade.id }));
                    Retry::default()
                });
                if retry.due(now) {
                    let command = Command::Close { position: position.id };
                    // El cero no es de ninguna petición: la respuesta no cambia nada.
                    out.push(Action::Send { account, order: Order { magic: position.magic, request: 0, command } });
                }
            }
        }
    }

    fn check_terminals(&mut self, now: u64, out: &mut Vec<Action>) {
        let overdue = now.saturating_sub(*self.started.get_or_insert(now)) >= STARTUP_MS;
        let accounts = std::iter::once(self.config.master).chain(self.config.slaves.iter().map(|s| s.account));
        let links = std::iter::once(&mut self.master).chain(&mut self.slaves);
        for (account, link) in accounts.zip(links) {
            let up = link.view(now).is_some();
            if link.up != Some(up) && (up || link.up.is_some() || overdue) {
                link.up = Some(up);
                out.push(Action::Notify(match up {
                    true => Notice::TerminalUp { account },
                    false => Notice::TerminalDown { account },
                }));
            }
            // El de la maestra solo hace falta para moverla o cerrarla desde el panel: sin él se copia igual.
            if let Some(allowed) = link.view(now).map(|v| v.trading_allowed).filter(|_| account != self.config.master) {
                if !allowed && !link.trading_off {
                    out.push(Action::Notify(Notice::TradingOff { account }));
                }
                link.trading_off = !allowed;
            }
        }
    }

    fn link(&mut self, account: AccountId) -> Option<&mut Link> {
        if account == self.config.master {
            return Some(&mut self.master);
        }
        let index = self.config.slaves.iter().position(|s| s.account == account)?;
        Some(&mut self.slaves[index])
    }
}

pub fn step(mut state: State, event: Event) -> (State, Vec<Action>) {
    let mut out = Vec::new();
    let now = event.now;
    match event.input {
        Input::Tick => {}
        Input::Result { account, magic, request, outcome } => {
            if let Some(id) = state.trades.values().find(|t| t.is_copy(account, magic)).map(|t| t.id) {
                state.change_trade(id, now, &mut out, |trade, _, out| copy::answer(trade, request, outcome, now, out));
            }
        }
        Input::Finish { trade } => state.change_trade(trade, now, &mut out, copy::finish),
        Input::Configure { config } => state.configure(config, now),
        Input::CloseCopy { trade } => state.change_trade(trade, now, &mut out, copy::close),
        Input::Connected { account } => {
            if let Some(link) = state.link(account) {
                link.connect();
            }
        }
        Input::Disconnected { account } => {
            if let Some(link) = state.link(account) {
                link.disconnect();
            }
        }
        Input::Symbols { account, specs } => {
            if let Some(link) = state.link(account) {
                link.specs = specs;
            }
        }
        Input::Snapshot { account, snapshot } if account == state.config.master => {
            let settled = state.master.settled();
            let previous = state.master.last_valid();
            let taken_at = snapshot.taken_at.min(now);
            if state.master.receive(now, snapshot) {
                let timing = opening::Timing { now, taken_at, settled, gap: taken_at.saturating_sub(previous) };
                opening::copy_new_trades(&mut state, timing, event.entropy, &mut out);
            }
        }
        Input::Snapshot { account, snapshot } => {
            if let Some(link) = state.link(account) {
                link.receive(now, snapshot);
            }
        }
    }
    state.advance_trades(now, &mut out);
    state.check_strays(now, &mut out);
    state.check_terminals(now, &mut out);
    (state, out)
}
