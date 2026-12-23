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
    late: BTreeMap<u64, Retry>,
    /// Posiciones ajenas de las que ya se avisó: cuenta y posición.
    foreign: BTreeSet<(u64, u64)>,
}

impl State {
    pub fn new(config: Config) -> State {
        let slaves = config.slaves.iter().map(|_| Link::default()).collect();
        State {
            config,
            master: Link::default(),
            slaves,
            trades: BTreeMap::new(),
            late: BTreeMap::new(),
            foreign: BTreeSet::new(),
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
    pub fn tracked(&self, account: u64) -> Vec<Track> {
        let unfinished = self.trades.values().filter(|t| !t.state.is_final());
        unfinished
            .filter_map(|trade| {
                let copy = trade.copy.as_ref()?;
                if trade.id.master == account {
                    return Some(Track::Position(trade.id.position));
                }
                let search = Track::Magic { magic: copy.magic, since: copy.created_at };
                (copy.slave == account).then(|| copy.position.map_or(search, Track::Position))
            })
            .collect()
    }

    fn advance_trades(&mut self, now: u64, out: &mut Vec<Action>) {
        for trade in self.trades.values_mut().filter(|t| !t.state.is_final()) {
            let account = trade.copy.as_ref().map(|c| c.slave);
            let Some(index) = self.config.slaves.iter().position(|s| Some(s.account) == account) else { continue };
            copy::advance(trade, &Context { now, master: &self.master, slave: &self.slaves[index] }, out);
        }
    }

    /// Posiciones que no pertenecen a ninguna operación viva: copias tardías y ajenas.
    fn check_strays(&mut self, now: u64, out: &mut Vec<Action>) {
        for (slave, link) in self.config.slaves.iter().zip(&self.slaves) {
            let account = slave.account;
            for position in link.view(now).into_iter().flat_map(|v| &v.positions) {
                let owner = self.trades.values().find(|t| {
                    t.copy.as_ref().is_some_and(|c| c.slave == account && c.magic == position.magic)
                });
                let Some(trade) = owner else {
                    if self.foreign.insert((account, position.id)) {
                        out.push(Action::Notify(Notice::ForeignPosition { account, position: position.id }));
                    }
                    continue;
                };
                if !trade.state.is_final() {
                    continue;
                }
                let retry = self.late.entry(position.magic).or_insert_with(|| {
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
        let accounts = std::iter::once(self.config.master).chain(self.config.slaves.iter().map(|s| s.account));
        let links = std::iter::once(&mut self.master).chain(&mut self.slaves);
        for (account, link) in accounts.zip(links) {
            let up = link.view(now).is_some();
            if up != link.up {
                link.up = up;
                out.push(Action::Notify(match up {
                    true => Notice::TerminalUp { account },
                    false => Notice::TerminalDown { account },
                }));
            }
        }
    }

    fn link(&mut self, account: u64) -> Option<&mut Link> {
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
            let trade = state.trades.values_mut().filter(|t| !t.state.is_final()).find(|t| {
                t.copy.as_ref().is_some_and(|c| (c.slave, c.magic) == (account, magic))
            });
            if let Some(trade) = trade {
                let (before, mut effects) = (trade.clone(), Vec::new());
                copy::answer(trade, request, outcome, now, &mut effects);
                if *trade != before {
                    out.push(Action::Save(trade.clone()));
                }
                out.append(&mut effects);
            }
        }
        Input::Finish { trade } => {
            if let Some(trade) = state.trades.get_mut(&trade).filter(|t| !t.state.is_final()) {
                trade.state = TradeState::Closed;
                trade.reason = Some(Reason::FinishedByUser);
                out.push(Action::Save(trade.clone()));
            }
        }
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
            if state.master.receive(now, snapshot) {
                let timing = opening::Timing { now, settled, gap: now.saturating_sub(previous) };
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
