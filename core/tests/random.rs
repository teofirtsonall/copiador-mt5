//! Secuencias aleatorias repetibles contra un bróker simulado. En cada paso se
//! comprueba lo que nunca puede pasar; al final, que no quede nada a medias.
//!
//! El bróker responde dentro de cinco minutos: más tarde es un riesgo aceptado.

mod common;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

use common::*;
use copier_core::*;
use proptest::prelude::*;

const ACCOUNTS: [AccountId; 3] = [MASTER, A, B];
const GLITCH_MS: u64 = 2_000;
const EA_SETTLE_MS: u64 = 5_000;

#[derive(Clone, Copy, Debug)]
enum Op {
    Open(u64),
    Close(usize),
    /// Deja este tanto por ciento.
    Reduce(usize, u64),
    Stop(usize, i64),
    ManualOpen(AccountId),
    ManualClose(AccountId),
    ManualStop(AccountId, i64),
    Wait(u64),
    /// Cómo tratará el bróker las próximas peticiones de esa cuenta.
    Fate(AccountId, Fate),
    Connect(AccountId, bool),
    Valid(AccountId, bool),
    Mute(AccountId, bool),
    StaleSnapshot(AccountId),
    /// Sin precios nuevos durante este tiempo: la hora del bróker se detiene.
    Quiet(u64),
    /// Pausa o reanuda esa seguidora, o todas.
    Pause(Option<AccountId>, bool),
    /// Abre en la maestra y reanuda todo pasado ese tiempo, antes de la foto siguiente.
    OpenAndResume(u64, u64),
    /// Lotaje nuevo, en tanto por ciento.
    Lot(AccountId, u64),
    /// El usuario cierra una copia, o lo intenta con una que ya no se puede.
    UserClose(usize),
    Restart,
    /// El coordinador cae tras ejecutar tantas acciones del próximo suceso que tenga más.
    CrashAfter(usize),
}

#[derive(Clone, Copy, Debug)]
struct Fate {
    delay: u64,
    answer: Answer,
    /// La respuesta se pierde y el EA olvida la petición, pero el bróker la ejecuta.
    lost: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Answer {
    Fill,
    HalfFill,
    Reject,
    Retry,
}

const GOOD: Fate = Fate { delay: 200, answer: Answer::Fill, lost: false };

#[derive(Clone, Debug)]
struct Pending {
    at: u64,
    order: Order,
    /// Volumen que se cerrará: el bróker no sabe de valores finales.
    amount: Volume,
    fate: Fate,
}

struct Terminal {
    connected: bool,
    valid: bool,
    muted: bool,
    /// Desde cuándo se está sincronizando con el bróker.
    synced_at: u64,
    fate: Fate,
    seq: u64,
    positions: Vec<Position>,
    history: Vec<History>,
    pending: Vec<Pending>,
    last: Option<Snapshot>,
}

/// Lo que llegó a pasar en todas las secuencias: sin esto, una operación que no hiciera nada no se notaría.
#[derive(Debug)]
struct Counts {
    quiet: AtomicUsize,
    /// Copiadas con la hora del bróker por detrás de la de apertura.
    copied_with_old_price: AtomicUsize,
    skipped_by_pause: AtomicUsize,
    /// De esas, las vistas ya sin pausa.
    skipped_after_resuming: AtomicUsize,
    /// Abiertas en pausa y copiadas: una lista vacía las ocultó al reanudar, y su hora no lo desmentía.
    hidden_after_resuming: AtomicUsize,
    followed_in_pause: AtomicUsize,
    closed_in_pause: AtomicUsize,
    opened_with_new_lot: AtomicUsize,
    reduced_after_new_lot: AtomicUsize,
    closed_by_user: AtomicUsize,
    user_close_refused: AtomicUsize,
}

static COUNTS: Counts = Counts {
    quiet: AtomicUsize::new(0),
    copied_with_old_price: AtomicUsize::new(0),
    skipped_by_pause: AtomicUsize::new(0),
    skipped_after_resuming: AtomicUsize::new(0),
    hidden_after_resuming: AtomicUsize::new(0),
    followed_in_pause: AtomicUsize::new(0),
    closed_in_pause: AtomicUsize::new(0),
    opened_with_new_lot: AtomicUsize::new(0),
    reduced_after_new_lot: AtomicUsize::new(0),
    closed_by_user: AtomicUsize::new(0),
    user_close_refused: AtomicUsize::new(0),
};

fn count(counter: &AtomicUsize) {
    counter.fetch_add(1, Relaxed);
}

struct Sim {
    state: Option<State>,
    /// La que el coordinador tiene guardada: también vale tras un reinicio.
    config: Config,
    disk: BTreeMap<TradeId, Trade>,
    now: u64,
    /// Hora del último precio, y hasta cuándo no llega otro.
    last_price: i64,
    last_price_at: u64,
    quiet_until: u64,
    /// Cuándo se conectó la maestra o mandó una foto no válida: lo que aparece en 5 s no se copia.
    master_broken_at: u64,
    entropy: u64,
    next_id: u64,
    crash_after: Option<usize>,
    terminals: BTreeMap<AccountId, Terminal>,
    /// Aperturas ejecutadas de cada operación de la maestra en cada seguidora.
    fills: BTreeMap<(PositionId, AccountId), u32>,
    /// Volumen de cada operación de la maestra al verse por primera vez, y de cada copia al abrirse.
    initial: BTreeMap<PositionId, Volume>,
    seen: BTreeSet<PositionId>,
    /// Copias con un rechazo o un cambio manual: no tienen por qué igualar a la maestra.
    disturbed: BTreeSet<Magic>,
    /// Lo que se abrió en la maestra con cada seguidora en pausa.
    opened_in_pause: BTreeSet<(PositionId, AccountId)>,
    /// De esas, las que faltaron en una foto válida ya sin pausa.
    hidden: BTreeSet<(PositionId, AccountId)>,
    resumed_at: BTreeMap<AccountId, u64>,
    /// Copias abiertas que el usuario mandó cerrar.
    user_closed: BTreeSet<TradeId>,
    /// El lotaje con el que se abrió cada copia.
    lots: BTreeMap<Magic, LotMode>,
    copied: usize,
}

impl Sim {
    fn new() -> Sim {
        let terminal = |a| {
            let t = Terminal {
                connected: false,
                valid: true,
                muted: false,
                synced_at: 0,
                fate: GOOD,
                seq: 0,
                positions: vec![],
                history: vec![],
                pending: vec![],
                last: None,
            };
            (a, t)
        };
        let mut sim = Sim {
            state: Some(State::new(config(vec![slave(A), slave(B)]))),
            config: config(vec![slave(A), slave(B)]),
            disk: BTreeMap::new(),
            now: 10_000,
            last_price: 0,
            last_price_at: 0,
            quiet_until: 0,
            master_broken_at: 0,
            entropy: 0,
            next_id: 1_000,
            crash_after: None,
            terminals: ACCOUNTS.map(terminal).into(),
            fills: BTreeMap::new(),
            initial: BTreeMap::new(),
            seen: BTreeSet::new(),
            disturbed: BTreeSet::new(),
            opened_in_pause: BTreeSet::new(),
            hidden: BTreeSet::new(),
            resumed_at: BTreeMap::new(),
            user_closed: BTreeSet::new(),
            lots: BTreeMap::new(),
            copied: 0,
        };
        ACCOUNTS.iter().for_each(|&a| sim.connect(a));
        sim.wait(6_000);
        sim
    }

    fn slave(&self, account: AccountId) -> &SlaveConfig {
        self.config.slaves.iter().find(|s| s.account == account).unwrap()
    }

    fn paused(&self, account: AccountId) -> bool {
        self.config.paused || self.slave(account).paused
    }

    fn t(&mut self, account: AccountId) -> &mut Terminal {
        self.terminals.get_mut(&account).unwrap()
    }

    fn id(&mut self) -> PositionId {
        self.next_id += 1;
        PositionId(self.next_id)
    }

    fn connect(&mut self, account: AccountId) {
        if account == MASTER {
            self.master_broken_at = self.now;
        }
        let t = self.t(account);
        t.connected = true;
        t.seq = 0;
        t.last = None;
        self.input(Input::Connected { account });
        self.input(Input::Symbols { account, specs: BTreeMap::from([(GOLD.into(), spec())]) });
    }

    fn restart(&mut self) {
        let saved = self.disk.values().cloned().collect();
        self.state = Some(State::restore(self.config.clone(), saved, self.now).unwrap());
        for account in ACCOUNTS {
            if self.t(account).connected {
                self.connect(account);
            }
        }
    }

    fn input(&mut self, input: Input) {
        self.entropy += 1;
        let event = Event { now: self.now, entropy: self.entropy, input };
        let (state, mut actions) = step(self.state.take().unwrap(), event);
        self.state = Some(state);
        let crash = self.crash_after.filter(|&n| actions.len() > n);
        actions.truncate(crash.unwrap_or(actions.len()));
        for action in actions {
            match action {
                Action::Save(trade) => {
                    let old = self.disk.get(&trade.id);
                    if old.is_none() && trade.reason == Some(Reason::Paused) {
                        count(&COUNTS.skipped_by_pause);
                        if !self.paused(trade.id.slave.unwrap()) {
                            count(&COUNTS.skipped_after_resuming);
                        }
                    }
                    if trade.state == TradeState::Closed && trade.reason == Some(Reason::ClosedByUser) {
                        count(&COUNTS.closed_by_user);
                    }
                    self.disk.insert(trade.id, trade);
                }
                Action::Send { account, order } => self.send(account, order),
                Action::Notify(_) => {}
            }
        }
        if crash.is_some() {
            self.crash_after = None;
            self.restart();
        }
    }

    /// Reglas sobre lo que ordena el coordinador, y después el EA.
    fn send(&mut self, account: AccountId, order: Order) {
        let copy_of = |t: &&Trade| t.copy.as_ref().is_some_and(|c| c.magic == order.magic);
        let trade = self.disk.values().find(copy_of).expect("se envió sin guardar").clone();
        assert!(trade.copy.as_ref().unwrap().last_request >= order.request, "petición sin guardar");
        let now = self.now;
        let master = self.t(MASTER).positions.iter().find(|p| p.id == trade.id.position).cloned();
        let (paused, lot) = (self.paused(account), self.slave(account).lot);
        match &order.command {
            Command::Open(open) => {
                assert!(!paused, "apertura en pausa");
                let key = (trade.id.position, account);
                if self.opened_in_pause.contains(&key) {
                    // Riesgo conocido: faltó en una foto posterior a reanudar, y por la hora del bróker, que
                    // nunca va por delante, pudo abrirse después. Con una de las dos señales, no se copia.
                    let age = master.as_ref().map_or(0, |p| (self.last_price - p.opened_at).max(0) as u64);
                    let could_be_later = now - age > self.resumed_at[&account];
                    assert!(self.hidden.contains(&key) && could_be_later, "se copió lo abierto en pausa");
                    count(&COUNTS.hidden_after_resuming);
                }
                let percent = if let LotMode::Multiplier(factor) = lot { factor / (UNIT / 100) } else { 100 };
                let step = lots(0.01).0;
                let expected = self.initial[&trade.id.position].0 / step * percent / 100 * step;
                assert_eq!(open.volume, Volume(expected), "no es el lotaje de ahora");
                self.lots.insert(order.magic, lot);
                if lot != LotMode::Same {
                    count(&COUNTS.opened_with_new_lot);
                }
                if let Some(master) = master {
                    // Con la hora del bróker, que es la única que hay: la real puede pasar del límite en menos de un
                    // segundo por el redondeo, y en lo que lleve sin llegar un precio.
                    assert!(self.last_price - master.opened_at <= 3_000, "apertura tardía");
                    let (real, quiet) = (BROKER + now as i64 - master.opened_at, (now - self.last_price_at) as i64);
                    assert!(real <= 3_000 + 1_000 + quiet, "apertura tardía en tiempo real");
                    if self.last_price < master.opened_at {
                        count(&COUNTS.copied_with_old_price);
                    }
                }
            }
            Command::Close { .. } => {
                let asked = self.user_closed.contains(&trade.id);
                assert!(trade.state.is_final() || master.is_none() || asked, "cierre sin confirmar");
                if paused {
                    count(&COUNTS.closed_in_pause);
                }
            }
            Command::Change { .. } | Command::Reduce { .. } => {
                if paused {
                    count(&COUNTS.followed_in_pause);
                }
                if matches!(order.command, Command::Reduce { .. }) && self.lots[&order.magic] != lot {
                    count(&COUNTS.reduced_after_new_lot);
                }
            }
        }

        let t = self.t(account);
        if !t.connected {
            return;
        }
        let settled = t.valid && now >= t.synced_at + EA_SETTLE_MS;
        let busy = t.pending.iter().any(|p| !p.fate.lost && !matches!(p.order.command, Command::Close { .. } | Command::Change { .. }));
        let mut amount = Volume(0);
        let accepted = match &order.command {
            Command::Open(open) => {
                let used = t.history.iter().any(|h| h.magic == order.magic);
                settled && !busy && !used && t.positions.is_empty() && now <= open.expires_at
            }
            Command::Close { position } | Command::Change { position, .. } | Command::Reduce { position, .. } => {
                let found = t.positions.iter().find(|p| p.id == *position);
                if let Some(p) = found {
                    assert_eq!(p.magic, order.magic, "se tocó una posición ajena");
                    if let Command::Reduce { remaining, .. } = order.command {
                        amount = Volume(p.volume.0.saturating_sub(remaining.0));
                    }
                }
                let reduce = matches!(order.command, Command::Reduce { .. });
                found.is_some() && t.valid && !(reduce && (busy || amount.0 == 0))
            }
        };
        if accepted {
            let fate = t.fate;
            t.pending.push(Pending { at: now + fate.delay, order, amount, fate });
        } else {
            self.disturbed.insert(order.magic);
            self.input(Input::Result { account, magic: order.magic, request: order.request, outcome: Outcome::NotSent });
        }
    }

    fn execute(&mut self, account: AccountId, pending: Pending) {
        let Pending { order, amount, fate, .. } = pending;
        let outcome = match fate.answer {
            Answer::Reject => Outcome::Rejected,
            Answer::Retry => Outcome::Retryable,
            Answer::Fill | Answer::HalfFill => Outcome::Done,
        };
        let half = fate.answer == Answer::HalfFill;
        let part = |v: Volume| if half { Volume((v.0 / 2 / lots(0.01).0).max(1) * lots(0.01).0) } else { v };
        if outcome == Outcome::Done {
            match order.command {
                Command::Open(open) => {
                    let (id, opened_at) = (self.id(), BROKER + self.now as i64);
                    let volume = part(open.volume);
                    let owner = self.disk.values().find(|t| t.copy.as_ref().is_some_and(|c| c.magic == order.magic));
                    let master = owner.unwrap().id.position;
                    assert_eq!(owner.unwrap().id.slave, Some(account), "copia en otra cuenta");
                    let fills = self.fills.entry((master, account)).or_default();
                    *fills += 1;
                    assert!(*fills == 1, "dos copias de la misma operación en una cuenta");
                    assert!(volume <= self.initial[&master], "más volumen del debido");
                    self.initial.insert(id, volume);
                    self.copied += 1;
                    let position = Position {
                        id,
                        magic: order.magic,
                        symbol: open.symbol,
                        side: open.side,
                        volume,
                        open_price: open.reference,
                        sl: open.sl,
                        tp: open.tp,
                        opened_at,
                    };
                    self.open(account, position);
                }
                Command::Close { position } => self.close(account, position, Volume(u64::MAX)),
                Command::Reduce { position, .. } => self.close(account, position, part(amount)),
                Command::Change { position, sl, tp } => {
                    if let Some(p) = self.t(account).positions.iter_mut().find(|p| p.id == position) {
                        p.sl = sl.unwrap_or(p.sl);
                        p.tp = tp.unwrap_or(p.tp);
                    }
                }
            }
        } else {
            self.disturbed.insert(order.magic);
        }
        if !fate.lost && self.t(account).connected {
            self.input(Input::Result { account, magic: order.magic, request: order.request, outcome });
        }
    }

    fn open(&mut self, account: AccountId, p: Position) {
        let history = History { position: p.id, magic: p.magic, volume_in: p.volume, volume_out: Volume(0) };
        let t = self.t(account);
        t.positions.push(p);
        t.history.push(history);
    }

    fn close(&mut self, account: AccountId, id: PositionId, amount: Volume) {
        let t = self.t(account);
        let Some(p) = t.positions.iter_mut().find(|p| p.id == id) else { return };
        let amount = amount.min(p.volume);
        p.volume.0 -= amount.0;
        t.history.iter_mut().find(|h| h.position == id).unwrap().volume_out.0 += amount.0;
        t.positions.retain(|p| p.volume.0 > 0);
    }

    fn snapshot(&mut self, account: AccountId) {
        let tracked = self.state.as_ref().unwrap().tracked(account);
        // Como el EA: la del último precio, en segundos enteros. Las posiciones llevan milisegundos.
        if self.now >= self.quiet_until {
            self.last_price = (BROKER + self.now as i64) / 1_000 * 1_000;
            self.last_price_at = self.now;
        }
        let (now, server_time) = (self.now, self.last_price);
        let t = self.t(account);
        if !t.connected || t.muted {
            return;
        }
        t.seq += 1;
        // Al reconectar con el bróker, MT5 puede dar por buena una lista vacía.
        let complete = t.valid && now >= t.synced_at + GLITCH_MS;
        let wanted = |h: &&History| {
            tracked.iter().any(|track| match track {
                Track::Position(id) => h.position == *id,
                Track::Magic { magic, .. } => h.magic == *magic,
            })
        };
        let known = |p: &&Pending| !p.fate.lost && matches!(p.order.command, Command::Open(_) | Command::Reduce { .. });
        let snapshot = Snapshot {
            seq: t.seq,
            taken_at: now,
            valid: t.valid,
            trading_allowed: true,
            server_time,
            balance: 100_000,
            positions: if complete { t.positions.clone() } else { vec![] },
            pending_orders: 0,
            in_flight: t.pending.iter().filter(known).map(|p| p.order.magic).collect(),
            history: if complete { t.history.iter().filter(wanted).cloned().collect() } else { vec![] },
        };
        t.last = Some(snapshot.clone());
        if account == MASTER && !snapshot.valid {
            self.master_broken_at = now;
        }
        if account == MASTER && snapshot.valid && !complete && now >= self.master_broken_at + 5_000 {
            // Un corte con el bróker que ninguna foto vio y, ya reanudado, una lista vacía dada por buena.
            let hidden = self.opened_in_pause.iter().filter(|(p, a)| !self.seen.contains(p) && !self.paused(*a));
            self.hidden.extend(hidden.copied().collect::<Vec<_>>());
        }
        if account == MASTER {
            for p in &snapshot.positions {
                if self.seen.insert(p.id) {
                    self.initial.insert(p.id, p.volume);
                }
            }
        }
        self.input(Input::Snapshot { account, snapshot });
    }

    fn wait(&mut self, ms: u64) {
        let end = self.now + ms;
        while self.now < end {
            self.now = (self.now + if ms > 300_000 { 1_000 } else { 250 }).min(end);
            for account in ACCOUNTS {
                let now = self.now;
                let t = self.t(account);
                let (due, later) = std::mem::take(&mut t.pending).into_iter().partition(|p| p.at <= now);
                t.pending = later;
                let due: Vec<Pending> = due;
                due.into_iter().for_each(|p| self.execute(account, p));
                self.snapshot(account);
            }
            self.input(Input::Tick);
            self.check();
        }
    }

    fn check(&self) {
        let master = &self.terminals[&MASTER].positions;
        for account in [A, B] {
            let copies: Vec<_> = self.terminals[&account].positions.iter().filter(|p| p.magic != Magic(0)).collect();
            assert!(copies.len() <= 1, "dos posiciones del sistema en {account:?}");
            for copy in copies {
                let trade = self.disk.values().find(|t| t.copy.as_ref().is_some_and(|c| c.magic == copy.magic)).unwrap();
                if trade.state.is_final() {
                    continue;
                }
                if let Some(source) = master.iter().find(|p| p.id == trade.id.position) {
                    assert!(copy.volume >= self.expected(copy, source), "se recortó de más");
                }
            }
        }
    }

    /// Parte proporcional a lo que le queda a la maestra, en pasos enteros.
    fn expected(&self, copy: &Position, source: &Position) -> Volume {
        let step = lots(0.01).0;
        let steps = |v: Volume| v.0 / step;
        let share = steps(self.initial[&copy.id]) * steps(source.volume) / steps(self.initial[&source.id]);
        Volume(share.max(1) * step)
    }

    fn apply(&mut self, op: Op) {
        let pick = |list: &Vec<Position>, i: usize| (!list.is_empty()).then(|| list[i % list.len()].id);
        let now = self.now;
        match op {
            Op::Open(steps) => {
                let volume = Volume(steps * lots(0.01).0);
                let id = self.id();
                self.initial.insert(id, volume);
                let p = self.new_position(id, volume);
                self.open(MASTER, p);
                let paused = [A, B].into_iter().filter(|a| self.paused(*a)).map(|a| (id, a)).collect::<Vec<_>>();
                self.opened_in_pause.extend(paused);
            }
            Op::Close(i) => {
                if let Some(id) = pick(&self.t(MASTER).positions, i) {
                    self.close(MASTER, id, Volume(u64::MAX));
                }
            }
            Op::Reduce(i, percent) => {
                if let Some(id) = pick(&self.t(MASTER).positions, i) {
                    let p = self.t(MASTER).positions.iter().find(|p| p.id == id).unwrap();
                    let step = lots(0.01).0;
                    let keep = (p.volume.0 / step * percent / 100).max(1) * step;
                    let amount = Volume(p.volume.0 - keep);
                    self.close(MASTER, id, amount);
                }
            }
            Op::Stop(i, sl) => {
                let list = &mut self.t(MASTER).positions;
                if !list.is_empty() {
                    let i = i % list.len();
                    list[i].sl = price(3500.0 + sl as f64);
                }
            }
            Op::ManualOpen(account) => {
                let id = self.id();
                let p = self.new_position(id, lots(0.05));
                self.open(account, p);
            }
            Op::ManualClose(account) => {
                if let Some(id) = pick(&self.t(account).positions, 0) {
                    self.close(account, id, Volume(u64::MAX));
                }
            }
            Op::ManualStop(account, sl) => {
                if let Some(p) = self.t(account).positions.first_mut() {
                    p.sl = price(3400.0 + sl as f64);
                    let magic = p.magic;
                    self.disturbed.insert(magic);
                }
            }
            Op::Wait(ms) => self.wait(ms),
            Op::Fate(account, fate) => self.t(account).fate = fate,
            Op::Connect(account, true) if !self.t(account).connected => self.connect(account),
            Op::Connect(account, false) if self.t(account).connected => {
                self.t(account).connected = false;
                self.input(Input::Disconnected { account });
            }
            Op::Connect(..) => {}
            Op::Valid(account, valid) => {
                let t = self.t(account);
                if valid && !t.valid {
                    t.synced_at = now;
                }
                t.valid = valid;
            }
            Op::Mute(account, muted) => self.t(account).muted = muted,
            Op::StaleSnapshot(account) => {
                if let Some(snapshot) = self.t(account).last.clone().filter(|_| self.terminals[&account].connected) {
                    self.input(Input::Snapshot { account, snapshot });
                }
            }
            Op::Quiet(ms) => {
                self.quiet_until = now + ms;
                count(&COUNTS.quiet);
            }
            Op::Pause(account, paused) => {
                let before = [A, B].map(|a| (a, self.paused(a)));
                match account {
                    None => self.config.paused = paused,
                    Some(account) => self.config.slaves.iter_mut().filter(|s| s.account == account).for_each(|s| s.paused = paused),
                }
                for account in before.into_iter().filter(|(a, before)| *before && !self.paused(*a)).map(|b| b.0).collect::<Vec<_>>() {
                    self.resumed_at.insert(account, now);
                    self.hidden.retain(|(_, hidden)| *hidden != account); // lo de una reanudación anterior no vale para esta
                }
                self.input(Input::Configure { config: self.config.clone() });
            }
            Op::OpenAndResume(steps, ms) => {
                self.apply(Op::Open(steps));
                self.now += ms;
                [None, Some(A), Some(B)].into_iter().for_each(|account| self.apply(Op::Pause(account, false)));
            }
            Op::Lot(account, percent) => {
                let lot = LotMode::Multiplier(UNIT / 100 * percent);
                self.config.slaves.iter_mut().filter(|s| s.account == account).for_each(|s| s.lot = lot);
                self.input(Input::Configure { config: self.config.clone() });
            }
            Op::UserClose(i) => {
                // Una de cada cuatro veces vale cualquiera, también las terminadas.
                let wanted = |t: &&Trade| i % 4 == 0 || !t.state.is_final();
                let trades: Vec<(TradeId, TradeState)> = self.disk.values().filter(wanted).map(|t| (t.id, t.state)).collect();
                if let Some(&(trade, state)) = trades.get(i / 4 % trades.len().max(1)) {
                    let connected = trade.slave.is_some_and(|a| self.terminals[&a].connected);
                    if state == TradeState::Open && connected {
                        self.user_closed.insert(trade);
                    } else {
                        count(&COUNTS.user_close_refused);
                    }
                    self.input(Input::CloseCopy { trade });
                }
            }
            Op::Restart => self.restart(),
            Op::CrashAfter(n) => self.crash_after = Some(n),
        }
    }

    fn new_position(&self, id: PositionId, volume: Volume) -> Position {
        Position {
            id,
            magic: Magic(0),
            symbol: GOLD.into(),
            side: Side::Buy,
            volume,
            open_price: price(3600.0),
            sl: price(3590.0),
            tp: price(3620.0),
            opened_at: BROKER + self.now as i64,
        }
    }

    /// Todo vuelve a funcionar: no debe quedar nada huérfano, distinto ni bloqueado.
    /// Las pausas siguen puestas: solo impiden copiar lo nuevo.
    fn settle(&mut self) {
        self.crash_after = None;
        self.quiet_until = 0;
        for account in ACCOUNTS {
            self.apply(Op::Fate(account, GOOD));
            self.apply(Op::Connect(account, true));
            self.apply(Op::Valid(account, true));
            self.apply(Op::Mute(account, false));
        }
        self.wait(700_000);
        let master = self.t(MASTER).positions.clone();
        for account in [A, B] {
            for copy in self.t(account).positions.clone().iter().filter(|p| p.magic != Magic(0)) {
                let trade = self.disk.values().find(|t| t.copy.as_ref().is_some_and(|c| c.magic == copy.magic)).unwrap();
                let source = master.iter().find(|p| p.id == trade.id.position);
                let source = source.unwrap_or_else(|| panic!("copia huérfana: {trade:?}"));
                assert_eq!(trade.state, TradeState::Open);
                if !self.disturbed.contains(&copy.magic) {
                    assert_eq!((copy.sl, copy.tp), (source.sl, source.tp), "SL o TP sin copiar: {trade:?}");
                    assert_eq!(copy.volume, self.expected(copy, source), "recorte sin aplicar: {trade:?}");
                }
            }
        }
        while !self.t(MASTER).positions.is_empty() {
            self.apply(Op::Close(0));
        }
        for account in [A, B] {
            let manual: Vec<PositionId> = self.t(account).positions.iter().filter(|p| p.magic == Magic(0)).map(|p| p.id).collect();
            manual.into_iter().for_each(|id| self.close(account, id, Volume(u64::MAX)));
        }
        self.wait(20_000);
        assert!(self.disk.values().all(|t| t.state.is_final()), "operación bloqueada");
        for account in [None, Some(A), Some(B)] {
            self.apply(Op::Pause(account, false));
        }
        self.wait(1_000);
        let before = self.copied;
        self.apply(Op::Open(10));
        self.wait(2_000);
        assert_eq!(self.copied, before + 2, "alguna cuenta no quedó libre");
    }
}

fn ops() -> impl Strategy<Value = Vec<Op>> {
    let account = prop::sample::select(ACCOUNTS.to_vec());
    let slave = prop::sample::select(vec![A, B]);
    let answer = prop::sample::select(vec![Answer::Fill, Answer::Fill, Answer::HalfFill, Answer::Reject, Answer::Retry]);
    let delay = prop_oneof![3 => 0..1_000u64, 1 => 1_000..60_000u64];
    let fate = (delay, answer, any::<bool>()).prop_map(|(delay, answer, lost)| Fate { delay, answer, lost });
    let whom = prop::sample::select(vec![None, None, Some(A), Some(B)]);
    let op = prop_oneof![
        8 => (1..100u64).prop_map(Op::Open),
        4 => any::<usize>().prop_map(Op::Close),
        5 => (any::<usize>(), 1..100u64).prop_map(|(i, p)| Op::Reduce(i, p)),
        5 => (any::<usize>(), 0..90i64).prop_map(|(i, p)| Op::Stop(i, p)),
        1 => slave.clone().prop_map(Op::ManualOpen),
        2 => slave.clone().prop_map(Op::ManualClose),
        1 => (slave.clone(), 0..90i64).prop_map(|(a, p)| Op::ManualStop(a, p)),
        12 => (50..2_500u64).prop_map(Op::Wait),
        3 => (5_000..40_000u64).prop_map(Op::Wait),
        1 => Just(Op::Wait(310_000)),
        4 => (500..5_000u64).prop_map(Op::Quiet),
        5 => (whom, prop::bool::weighted(0.4)).prop_map(|(a, on)| Op::Pause(a, on)),
        4 => (1..100u64, 0..900u64).prop_map(|(steps, ms)| Op::OpenAndResume(steps, ms)),
        5 => (slave.clone(), 10..=100u64).prop_map(|(a, percent)| Op::Lot(a, percent)),
        3 => any::<usize>().prop_map(Op::UserClose),
        5 => (slave, fate).prop_map(|(a, f)| Op::Fate(a, f)),
        3 => (account.clone(), any::<bool>()).prop_map(|(a, on)| Op::Connect(a, on)),
        3 => (account.clone(), any::<bool>()).prop_map(|(a, on)| Op::Valid(a, on)),
        2 => (account.clone(), any::<bool>()).prop_map(|(a, on)| Op::Mute(a, on)),
        1 => account.prop_map(Op::StaleSnapshot),
        2 => Just(Op::Restart),
        2 => (0..4usize).prop_map(Op::CrashAfter),
    ];
    prop::collection::vec(op, 1..80)
}

#[test]
fn nothing_forbidden_ever_happens() {
    sequences();
    println!("{COUNTS:#?}");
    // Seguir con otro lotaje o en pausa pasa pocas veces: con 256 secuencias podría faltar por azar.
    let Counts { quiet, copied_with_old_price, skipped_by_pause, skipped_after_resuming, closed_in_pause, opened_with_new_lot, closed_by_user, user_close_refused, .. } = &COUNTS;
    let all = [quiet, copied_with_old_price, skipped_by_pause, skipped_after_resuming, closed_in_pause, opened_with_new_lot, closed_by_user, user_close_refused];
    assert!(all.iter().all(|n| n.load(Relaxed) > 0), "algo nuevo no llegó a pasar en ninguna secuencia: {COUNTS:#?}");
}

proptest! {
    fn sequences(ops in ops()) {
        let mut sim = Sim::new();
        for op in ops {
            sim.apply(op);
        }
        sim.settle();
    }
}
