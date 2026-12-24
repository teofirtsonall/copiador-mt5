//! Un mundo pequeño: terminales que mandan fotos y un reloj que avanza a mano.
#![allow(dead_code)]

use std::collections::BTreeMap;

use copier_core::*;

pub const MASTER: AccountId = AccountId(1);
pub const A: AccountId = AccountId(21);
pub const B: AccountId = AccountId(22);
pub const GOLD: &str = "GOLD";
/// La hora del bróker no tiene relación con el contador de Windows.
pub const BROKER: i64 = 1_700_000_000_000;

pub fn lots(v: f64) -> Volume {
    Volume::lots(v)
}

pub fn price(v: f64) -> Price {
    Price::new(v)
}

pub fn slave(account: AccountId) -> SlaveConfig {
    SlaveConfig { account, lot: LotMode::Same, symbols: BTreeMap::new(), paused: false }
}

pub fn config(slaves: Vec<SlaveConfig>) -> Config {
    Config { master: MASTER, slaves, symbols: BTreeMap::from([(GOLD.into(), price(0.3))]), paused: false }
}

pub fn spec() -> SymbolSpec {
    SymbolSpec { min: lots(0.01), max: lots(50.0), step: lots(0.01), contract_size: 100, fok: false, ioc: true }
}

pub struct World {
    pub state: Option<State>,
    pub config: Config,
    pub now: u64,
    pub terminals: BTreeMap<AccountId, Snapshot>,
    entropy: u64,
}

impl World {
    /// Todo conectado y estabilizado.
    pub fn ready(config: Config) -> World {
        let mut w = World::cold(config);
        w.run(6_000);
        w
    }

    pub fn cold(config: Config) -> World {
        let accounts: Vec<AccountId> = std::iter::once(config.master).chain(config.slaves.iter().map(|s| s.account)).collect();
        let mut w = World { state: Some(State::new(config.clone())), config, now: 1_000, terminals: BTreeMap::new(), entropy: 7 };
        for account in accounts {
            let snapshot = Snapshot { valid: true, trading_allowed: true, balance: 100_000, ..Default::default() };
            w.terminals.insert(account, snapshot);
            w.connect(account);
        }
        w
    }

    pub fn connect(&mut self, account: AccountId) -> Vec<Action> {
        let mut actions = self.input(Input::Connected { account });
        actions.extend(self.specs(account, spec()));
        actions
    }

    pub fn specs(&mut self, account: AccountId, spec: SymbolSpec) -> Vec<Action> {
        self.input(Input::Symbols { account, specs: BTreeMap::from([(GOLD.into(), spec)]) })
    }

    pub fn input(&mut self, input: Input) -> Vec<Action> {
        self.entropy += 1;
        let event = Event { now: self.now, entropy: self.entropy, input };
        let (state, actions) = step(self.state.take().unwrap(), event);
        self.state = Some(state);
        actions
    }

    /// Cambia la configuración en marcha.
    pub fn configure(&mut self, change: impl FnOnce(&mut Config)) -> Vec<Action> {
        change(&mut self.config);
        self.input(Input::Configure { config: self.config.clone() })
    }

    /// Pausa o reanuda una seguidora, o todas.
    pub fn pause(&mut self, account: Option<AccountId>, paused: bool) -> Vec<Action> {
        self.configure(|config| match account {
            None => config.paused = paused,
            Some(account) => config.slaves.iter_mut().filter(|s| s.account == account).for_each(|s| s.paused = paused),
        })
    }

    pub fn terminal(&mut self, account: AccountId) -> &mut Snapshot {
        self.terminals.get_mut(&account).unwrap()
    }

    pub fn snap(&mut self, account: AccountId) -> Vec<Action> {
        let (now, time) = (self.now, self.broker_time());
        let terminal = self.terminal(account);
        terminal.seq += 1;
        terminal.taken_at = now;
        terminal.server_time = time;
        let snapshot = terminal.clone();
        self.input(Input::Snapshot { account, snapshot })
    }

    /// Avanza el reloj con fotos de todas las terminales cada medio segundo.
    pub fn run(&mut self, ms: u64) -> Vec<Action> {
        let accounts: Vec<AccountId> = self.terminals.keys().copied().collect();
        self.run_only(ms, &accounts)
    }

    pub fn run_only(&mut self, ms: u64, accounts: &[AccountId]) -> Vec<Action> {
        let end = self.now + ms;
        let mut actions = Vec::new();
        while self.now < end {
            self.now = (self.now + 500).min(end);
            for &account in accounts {
                actions.extend(self.snap(account));
            }
            actions.extend(self.input(Input::Tick));
        }
        actions
    }

    pub fn broker_time(&self) -> i64 {
        BROKER + self.now as i64
    }

    pub fn position(&self, id: u64, volume: f64) -> Position {
        Position {
            id: PositionId(id),
            magic: Magic(0),
            symbol: GOLD.into(),
            side: Side::Buy,
            volume: lots(volume),
            open_price: price(3600.0),
            sl: price(3590.0),
            tp: price(3620.0),
            opened_at: self.broker_time(),
        }
    }

    /// La maestra abre y manda su foto 100 ms después.
    pub fn master_opens(&mut self, id: u64, volume: f64) -> Vec<Action> {
        let position = self.position(id, volume);
        self.terminal(MASTER).positions.push(position);
        self.now += 100;
        self.snap(MASTER)
    }

    /// Abre en la maestra y ejecuta la copia en `A`. Devuelve su `magic`.
    pub fn copied(&mut self, id: u64, volume: f64) -> Magic {
        let actions = self.master_opens(id, volume);
        let (account, magic, open) = opening(&actions);
        self.fill(account, magic, &open, COPY);
        self.snap(account);
        assert_eq!(self.trade(id).state, TradeState::Open);
        magic
    }

    /// El bróker ejecuta la apertura, sin mandar foto.
    pub fn fill(&mut self, account: AccountId, magic: Magic, open: &Open, id: PositionId) {
        let (volume, opened_at) = (open.volume, self.broker_time());
        let position = Position {
            id,
            magic,
            symbol: open.symbol.clone(),
            side: open.side,
            volume,
            open_price: open.reference,
            sl: open.sl,
            tp: open.tp,
            opened_at,
        };
        let terminal = self.terminal(account);
        terminal.positions.push(position);
        terminal.history.push(History { position: id, magic, volume_in: volume, volume_out: Volume(0) });
    }

    /// La posición deja de existir y el historial lo confirma, sin mandar foto.
    pub fn close(&mut self, account: AccountId, id: PositionId) {
        let terminal = self.terminal(account);
        let position = terminal.positions.iter().find(|p| p.id == id).unwrap().clone();
        terminal.positions.retain(|p| p.id != id);
        terminal.history.retain(|h| h.position != id);
        let (magic, volume_in) = (position.magic, position.volume);
        terminal.history.push(History { position: id, magic, volume_in, volume_out: volume_in });
    }

    /// La de `A`, o la única si no se copió en ninguna.
    pub fn trade(&self, position: u64) -> Trade {
        let mut trades = self.state.as_ref().unwrap().trades();
        trades.find(|t| t.id.position.0 == position && t.id.slave.is_none_or(|s| s == A)).unwrap().clone()
    }

    pub fn trade_in(&self, account: AccountId, position: u64) -> Trade {
        let id = trade_id(account, position);
        self.state.as_ref().unwrap().trades().find(|t| t.id == id).unwrap().clone()
    }

    pub fn result(&mut self, account: AccountId, order: &Order, outcome: Outcome) -> Vec<Action> {
        self.input(Input::Result { account, magic: order.magic, request: order.request, outcome })
    }

    /// Reinicia el coordinador con lo que había en disco y reconecta las terminales.
    pub fn restart(&mut self, config: Config) -> Vec<Action> {
        let saved = self.state.as_ref().unwrap().trades().cloned().collect();
        self.now += 5_000;
        self.config = config.clone();
        self.state = Some(State::restore(config, saved, self.now).unwrap());
        let accounts: Vec<AccountId> = self.terminals.keys().copied().collect();
        accounts.into_iter().flat_map(|account| self.connect(account)).collect()
    }
}

/// Los cambios enviados, sin la cuenta.
pub fn changes(actions: &[Action]) -> Vec<Command> {
    let change = |(_, order): (AccountId, Order)| {
        matches!(order.command, Command::Change { .. } | Command::Reduce { .. }).then_some(order.command)
    };
    sends(actions).into_iter().filter_map(change).collect()
}

/// Identificador de la posición copiada.
pub const COPY: PositionId = PositionId(500);

pub fn closes(actions: &[Action]) -> Vec<(AccountId, PositionId)> {
    let close = |(account, order): (AccountId, Order)| match order.command {
        Command::Close { position } => Some((account, position)),
        _ => None,
    };
    sends(actions).into_iter().filter_map(close).collect()
}

pub fn sends(actions: &[Action]) -> Vec<(AccountId, Order)> {
    let send = |a: &Action| match a {
        Action::Send { account, order } => Some((*account, order.clone())),
        _ => None,
    };
    actions.iter().filter_map(send).collect()
}

/// La única apertura de la lista.
pub fn opening(actions: &[Action]) -> (AccountId, Magic, Open) {
    match sends(actions).as_slice() {
        [(account, Order { magic, command: Command::Open(open), .. })] => (*account, *magic, open.clone()),
        other => panic!("se esperaba una apertura: {other:?} en {actions:?}"),
    }
}

pub fn notices(actions: &[Action]) -> Vec<Notice> {
    let notice = |a: &Action| match a {
        Action::Notify(n) => Some(n.clone()),
        _ => None,
    };
    actions.iter().filter_map(notice).collect()
}

pub fn trade_id(slave: AccountId, position: u64) -> TradeId {
    TradeId { master: MASTER, position: PositionId(position), slave: Some(slave) }
}

pub fn openings(actions: &[Action]) -> Vec<(AccountId, Magic, Open)> {
    let open = |(account, order): (AccountId, Order)| match order.command {
        Command::Open(open) => Some((account, order.magic, open)),
        _ => None,
    };
    sends(actions).into_iter().filter_map(open).collect()
}

/// Operación, seguidoras que no la copiaron (ninguna si el motivo es común) y motivo.
pub fn skipped(actions: &[Action]) -> Vec<(u64, Vec<AccountId>, Reason)> {
    let reason = |n: Notice| match n {
        Notice::NotCopied { position, slaves, reason } => Some((position.0, slaves, reason)),
        _ => None,
    };
    notices(actions).into_iter().filter_map(reason).collect()
}

pub fn not_copied(actions: &[Action]) -> Vec<(u64, Reason)> {
    let reason = |n: Notice| match n {
        Notice::NotCopied { position, reason, .. } => Some((position.0, reason)),
        _ => None,
    };
    notices(actions).into_iter().filter_map(reason).collect()
}
