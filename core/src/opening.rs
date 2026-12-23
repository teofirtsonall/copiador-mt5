//! Qué posiciones nuevas de la maestra se copian, a qué cuenta y con qué volumen.

use std::cmp::Reverse;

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
    let master = state.config.master;
    let mut new: Vec<Position> = snapshot.positions.clone();
    new.retain(|p| !state.trades.contains_key(&TradeId { master, position: p.id }));
    new.sort_by_key(|p| (p.opened_at, p.id));

    for (i, position) in new.into_iter().enumerate() {
        let id = TradeId { master, position: position.id };
        let source = Source {
            symbol: position.symbol.clone(),
            side: position.side,
            volume: position.volume,
            price: position.open_price,
            opened_at: position.opened_at,
        };
        let mut trade = Trade { id, state: TradeState::Ignored, reason: None, source, copy: None };
        let assigned = match too_late(&timing, server_time.saturating_sub(position.opened_at)) {
            Some(reason) => Err(reason),
            None => {
                trade.state = TradeState::Discarded;
                assign(state, &position, balance, &timing, magic(entropy, i as u64))
            }
        };
        match assigned {
            Ok((mut copy, open)) => {
                let send = copy.order(Command::Open(open));
                trade.state = TradeState::Sent;
                trade.copy = Some(copy);
                out.push(Action::Save(trade.clone()));
                out.push(send);
            }
            Err(reason) => {
                trade.reason = Some(reason);
                out.push(Action::Save(trade.clone()));
                out.push(Action::Notify(Notice::NotCopied { trade: id, reason }));
            }
        }
        state.trades.insert(id, trade);
    }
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

fn assign(state: &State, p: &Position, master_balance: i64, timing: &Timing, magic: Magic) -> Result<(Copy, Open), Reason> {
    let max_deviation = *state.config.symbols.get(&p.symbol).ok_or(Reason::SymbolNotConfigured)?;
    let (now, expires_at) = (timing.now, timing.taken_at + EXPIRY_MS);
    let index = next_free_slave(state, now).ok_or(Reason::NoFreeSlave)?;
    let (slave, link) = (&state.config.slaves[index], &state.slaves[index]);
    let view = link.view(now).ok_or(Reason::NoFreeSlave)?;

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

    let turn = 1 + state.trades.values().filter_map(|t| t.copy.as_ref()).map(|c| c.turn).max().unwrap_or(0);
    let copy = Copy {
        slave: slave.account,
        symbol: symbol.clone(),
        magic,
        turn,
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

/// La que lleva más tiempo sin recibir una operación; en empate, la primera de la configuración.
fn next_free_slave(state: &State, now: u64) -> Option<usize> {
    let copies = |account| state.trades.values().filter(move |t| t.copy.as_ref().is_some_and(|c| c.slave == account));
    let free = |&i: &usize| {
        let (account, link) = (state.config.slaves[i].account, &state.slaves[i]);
        let idle = link.view(now).is_some_and(|s| {
            s.trading_allowed && s.positions.is_empty() && s.pending_orders == 0 && s.in_flight.is_empty()
        });
        idle && link.settled() && copies(account).all(|t| t.state.is_final())
    };
    let last_turn = |i: usize| {
        copies(state.config.slaves[i].account).filter_map(|t| t.copy.as_ref()).map(|c| c.turn).max()
    };
    (0..state.slaves.len()).filter(free).max_by_key(|&i| (Reverse(last_turn(i)), Reverse(i)))
}

/// Positivo y de 63 bits. Mezcla el azar del suceso (splitmix64) para sacar varios de uno.
fn magic(entropy: u64, index: u64) -> Magic {
    let mut z = entropy.wrapping_add(index.wrapping_add(1).wrapping_mul(0x9E37_79B9_7F4A_7C15));
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    Magic(((z ^ (z >> 31)) >> 1).max(1))
}
