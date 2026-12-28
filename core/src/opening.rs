//! Qué posiciones nuevas de la maestra se copian, en qué cuentas y con qué volumen.

use crate::state::State;
use crate::types::*;

const MAX_GAP_MS: u64 = 2_000;
const MAX_AGE_MS: i64 = 3_000;
const MAX_AHEAD_MS: i64 = 2_000;
const EXPIRY_MS: u64 = 2_000;

pub struct Timing {
    pub now: u64,
    /// Cuándo se hizo la foto: es la hora de detección.
    pub taken_at: u64,
    /// La maestra ya estaba estabilizada antes de esta foto.
    pub settled: bool,
    /// Tiempo desde la foto válida anterior.
    pub gap: u64,
}

pub fn copy_new_trades(state: &mut State, timing: Timing, entropy: u64, out: &mut Vec<Action>) {
    let Some(snapshot) = state.master.view(timing.now) else { return };
    let (server_time, balance) = (snapshot.server_time, snapshot.balance);
    let mut new: Vec<Position> = snapshot.positions.clone();
    new.retain(|p| !already_seen(state, p.id));
    new.sort_by_key(|p| (p.opened_at, p.id));

    let mut magics = (0..).map(|i| magic(entropy, i));
    // Todo se guarda de una vez y después salen las órdenes: ninguna cuenta espera al disco por otra.
    let mut sends = Vec::new();
    for position in new {
        let age = server_time.saturating_sub(position.opened_at);
        let opened_at = timing.taken_at.saturating_sub(age.max(0) as u64);
        let late = too_late(&timing, age);
        let unknown = (!state.config.symbols.contains_key(&position.symbol)).then_some(Reason::SymbolNotConfigured);
        if let Some(reason) = late.or(unknown) {
            let outcome = if late.is_some() { TradeState::Ignored } else { TradeState::Discarded };
            record(state, &position, None, outcome, Err(reason), out);
            out.push(Action::Notify(Notice::NotCopied { position: position.id, slaves: vec![], reason }));
            continue;
        }
        let mut skipped: Vec<(Reason, Vec<AccountId>)> = Vec::new();
        for index in 0..state.slaves.len() {
            let account = state.config.slaves[index].account;
            let copied = prepare(state, index, &position, opened_at, balance, &timing, magics.next().expect("no se acaban"));
            match copied {
                Ok((mut copy, open)) => {
                    sends.push(copy.order(Command::Open(open)));
                    record(state, &position, Some(account), TradeState::Sent, Ok(copy), out);
                }
                Err(reason) => {
                    record(state, &position, Some(account), TradeState::Discarded, Err(reason), out);
                    match skipped.iter_mut().find(|(r, _)| *r == reason) {
                        Some((_, accounts)) => accounts.push(account),
                        None => skipped.push((reason, vec![account])),
                    }
                }
            }
        }
        for (reason, slaves) in skipped {
            out.push(Action::Notify(Notice::NotCopied { position: position.id, slaves, reason }));
        }
    }
    out.append(&mut sends);
    // Lo que falte en una foto posterior a la reanudación se abrirá ya sin pausa, salvo que su hora lo desmienta.
    for (at, waiting) in state.resumed.values_mut() {
        *waiting &= timing.taken_at <= *at;
    }
}

/// Una operación se decide una sola vez para todas las seguidoras: la que no pudo copiarla no la abre después.
fn already_seen(state: &State, position: PositionId) -> bool {
    let first = TradeId { master: state.config.master, position, slave: None };
    let next = state.trades.range(first..).next();
    next.is_some_and(|(id, _)| (id.master, id.position) == (first.master, position))
}

fn record(
    state: &mut State,
    p: &Position,
    slave: Option<AccountId>,
    outcome: TradeState,
    copied: Result<Copy, Reason>,
    out: &mut Vec<Action>,
) {
    let id = TradeId { master: state.config.master, position: p.id, slave };
    let source = Source {
        symbol: p.symbol.clone(),
        side: p.side,
        volume: p.volume,
        price: p.open_price,
        opened_at: p.opened_at,
    };
    let (copy, reason) = match copied {
        Ok(copy) => (Some(copy), None),
        Err(reason) => (None, Some(reason)),
    };
    let trade = Trade { id, state: outcome, reason, source, copy };
    out.push(Action::Save(trade.clone()));
    state.trades.insert(id, trade);
}

fn too_late(timing: &Timing, age: i64) -> Option<Reason> {
    if !timing.settled {
        Some(Reason::Settling)
    } else if timing.gap > MAX_GAP_MS {
        Some(Reason::Gap)
    } else if age > MAX_AGE_MS || timing.now >= timing.taken_at + EXPIRY_MS {
        Some(Reason::Late)
    } else if age < -MAX_AHEAD_MS {
        Some(Reason::StaleClock)
    } else {
        None
    }
}

/// La copia y la orden de apertura para esa seguidora, o por qué no se puede. `opened_at` es cuándo se abrió en
/// la maestra, con el contador de Windows: la hora del bróker va atrasada, así que pudo ser antes, no después.
fn prepare(
    state: &State,
    index: usize,
    p: &Position,
    opened_at: u64,
    master_balance: i64,
    timing: &Timing,
    magic: Magic,
) -> Result<(Copy, Open), Reason> {
    let max_deviation = *state.config.symbols.get(&p.symbol).ok_or(Reason::SymbolNotConfigured)?;
    let (now, expires_at) = (timing.now, timing.taken_at + EXPIRY_MS);
    let (slave, link) = (&state.config.slaves[index], &state.slaves[index]);
    // También si se ve después de reanudar y pudo abrirse en pausa: porque aún no se ha mirado una foto posterior,
    // o porque su hora lo dice. La hora sola no basta: es la del último precio, en segundos enteros.
    let resumed = state.resumed.get(&slave.account);
    if state.config.pauses(slave) || resumed.is_some_and(|&(at, waiting)| waiting || opened_at <= at) {
        return Err(Reason::Paused);
    }
    let view = link.view(now).filter(|v| is_free(state, index, v)).ok_or(Reason::SlaveNotFree)?;

    let symbol = slave.symbols.get(&p.symbol).unwrap_or(&p.symbol);
    let master_spec = state.master.specs.get(&p.symbol).ok_or(Reason::MissingSpec)?;
    let spec = link.specs.get(symbol).filter(|s| s.step.0 > 0).ok_or(Reason::MissingSpec)?;
    if spec.contract_size != master_spec.contract_size {
        return Err(Reason::ContractSize);
    }
    let filling = match (spec.fok, spec.ioc) {
        (true, _) => Filling::FillOrKill,
        (false, true) => Filling::ImmediateOrCancel,
        (false, false) => return Err(Reason::FillingMode),
    };
    let volume = match slave.lot {
        LotMode::Same => p.volume,
        LotMode::Multiplier(factor) => p.volume.scaled(factor, UNIT),
        LotMode::Proportional => p.volume.scaled(view.balance.max(0) as u64, master_balance.max(0) as u64),
    }
    .floor_to(spec.step);
    if volume < spec.min || volume.0 == 0 {
        return Err(Reason::BelowMinimum);
    }
    if volume > spec.max {
        return Err(Reason::AboveMaximum);
    }

    let copy = Copy {
        slave: slave.account,
        symbol: symbol.clone(),
        magic,
        requested: volume,
        created_at: view.server_time,
        expires_at,
        last_request: 0,
        confirmed: false,
        position: None,
        price: None,
        initial: Volume(0),
        untraced_since: None,
        master_peak: p.volume,
        master_closed: false,
        sl: StopField { seen: p.sl, ..StopField::default() },
        tp: StopField { seen: p.tp, ..StopField::default() },
        stops: Request::default(),
        late_until: 0,
        reduction: None,
        skipped_volume: None,
        missing_in_slave: Missing::default(),
        missing_in_master: Missing::default(),
        closing: None,
    };
    let open = Open {
        symbol: symbol.clone(),
        side: p.side,
        volume,
        sl: p.sl,
        tp: p.tp,
        reference: p.open_price,
        max_deviation,
        filling,
        expires_at,
    };
    Ok((copy, open))
}

/// Una seguidora tiene como máximo una posición, sea o no del sistema.
fn is_free(state: &State, index: usize, view: &Snapshot) -> bool {
    let account = state.config.slaves[index].account;
    let unfinished = state.trades.values().any(|t| t.id.slave == Some(account) && !t.state.is_final());
    let idle = view.positions.is_empty() && view.pending_orders == 0 && view.in_flight.is_empty();
    idle && view.trading_allowed && state.slaves[index].settled() && !unfinished
}

/// Positivo y de 63 bits. Mezcla el azar del suceso (splitmix64) para sacar varios de uno.
fn magic(entropy: u64, index: u64) -> Magic {
    let mut z = entropy.wrapping_add(index.wrapping_add(1).wrapping_mul(0x9E37_79B9_7F4A_7C15));
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    Magic(((z ^ (z >> 31)) >> 1).max(1))
}
