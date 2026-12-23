//! Cambios de SL, TP y volumen de una copia abierta. Cada parte va por su lado
//! y tiene como máximo una petición en curso.

use crate::copy::Context;
use crate::types::*;

const STOPS_CHECK_MS: u64 = 10_000;
/// Un recorte repetido cerraría de más: hay que descartar que el primero siga vivo.
const REDUCTION_CHECK_MS: u64 = 300_000;
const REPEAT_MS: u64 = 1_000;
const MAX_REPEATS: u32 = 3;

pub fn follow_master(id: TradeId, copy: &mut Copy, ctx: &Context, out: &mut Vec<Action>) {
    let (Some(master), Some(slave)) = (ctx.master.view(ctx.now), ctx.slave.view(ctx.now)) else { return };
    let Some(source) = master.positions.iter().find(|p| p.id == id.position) else { return };
    let Some(target) = slave.positions.iter().find(|p| Some(p.id) == copy.position) else { return };
    follow_stops(id, copy, source, target, ctx, out);
    let in_flight = slave.in_flight.contains(&copy.magic);
    follow_volume(id, copy, source, target, in_flight, ctx, out);
}

fn follow_stops(id: TradeId, copy: &mut Copy, source: &Position, target: &Position, ctx: &Context, out: &mut Vec<Action>) {
    let mut change = copy.stops.take().unwrap_or_default();
    if let Some(sent_at) = change.request.sent_at {
        let settled = |field: &Option<FieldChange>, actual: Price| {
            field.is_none_or(|f| actual == f.target || (change.request.done && actual != f.previous))
        };
        if settled(&change.sl, target.sl) && settled(&change.tp, target.tp) {
            change = StopsChange::default();
        } else if ctx.slave.valid_time_since(sent_at) < STOPS_CHECK_MS {
            copy.stops = Some(change);
            return;
        } else {
            copy.late_sl.extend(change.sl.map(|f| f.target));
            copy.late_tp.extend(change.tp.map(|f| f.target));
            if !change.request.repeat(ctx.now) {
                change = StopsChange::default();
                give_up_stops(id, copy, out);
            }
        }
    }

    for (field, seen, late, wanted, actual) in [
        (&mut change.sl, &mut copy.seen_sl, &copy.late_sl, source.sl, target.sl),
        (&mut change.tp, &mut copy.seen_tp, &copy.late_tp, source.tp, target.tp),
    ] {
        let overwritten = field.is_none() && actual != wanted && late.contains(&actual);
        if wanted != *seen || overwritten {
            *seen = wanted;
            *field = Some(FieldChange { target: wanted, previous: actual });
            change.request = Request::default();
        }
        // Ya tiene el valor, o el usuario lo cambió mientras esperaba el reintento.
        if field.is_some_and(|f| actual == f.target || actual != f.previous) {
            *field = None;
        }
    }
    if change.sl.is_none() && change.tp.is_none() {
        return;
    }
    if change.request.start(ctx.now, &mut copy.request) {
        let value = |field: Option<FieldChange>| field.map(|f| f.target);
        let command = Command::Change { position: target.id, sl: value(change.sl), tp: value(change.tp) };
        out.push(send(copy, change.request.number, command));
    }
    copy.stops = Some(change);
}

fn give_up_stops(id: TradeId, copy: &mut Copy, out: &mut Vec<Action>) {
    copy.stops = None;
    copy.late_sl.clear();
    copy.late_tp.clear();
    out.push(Action::Notify(Notice::StopsRejected { trade: id }));
}

fn follow_volume(
    id: TradeId,
    copy: &mut Copy,
    source: &Position,
    target: &Position,
    in_flight: bool,
    ctx: &Context,
    out: &mut Vec<Action>,
) {
    if let Some(reduction) = &copy.reduction
        && let Some(sent_at) = reduction.request.sent_at
    {
        let resolved = target.volume <= reduction.remaining
            || (reduction.request.done && target.volume < reduction.previous)
            || ctx.slave.valid_time_since(sent_at) >= REDUCTION_CHECK_MS;
        if in_flight || !resolved {
            return;
        }
        copy.reduction = None;
    }
    let waiting = copy.reduction.take();

    let Some(spec) = ctx.slave.specs.get(&copy.symbol).filter(|s| s.step.0 > 0) else { return };
    let remaining = copy.initial.scaled(source.volume.0, copy.master_peak.0).floor_to(spec.step).max(spec.min);
    if remaining >= target.volume || copy.settled_volume == Some(remaining) {
        return;
    }
    if target.volume.0 - remaining.0 < spec.min.0 {
        copy.settled_volume = Some(remaining);
        out.push(Action::Notify(Notice::ReductionDeferred { trade: id }));
        return;
    }
    let mut request = waiting.filter(|w| w.remaining == remaining).map(|w| w.request).unwrap_or_default();
    if request.start(ctx.now, &mut copy.request) {
        out.push(send(copy, request.number, Command::Reduce { position: target.id, remaining }));
    }
    copy.reduction = Some(Reduction { remaining, previous: target.volume, request });
}

/// Respuesta del EA a un cambio. Las de peticiones anteriores no encajan y se ignoran.
pub fn answer(id: TradeId, copy: &mut Copy, number: u64, outcome: Outcome, now: u64, out: &mut Vec<Action>) {
    if let Some(change) = copy.stops.as_mut().filter(|c| c.request.is(number)) {
        if !change.request.answer(outcome, now) {
            give_up_stops(id, copy, out);
        }
    } else if let Some(reduction) = copy.reduction.as_mut().filter(|r| r.request.is(number))
        && !reduction.request.answer(outcome, now)
    {
        copy.settled_volume = Some(reduction.remaining);
        copy.reduction = None;
        out.push(Action::Notify(Notice::ReductionRejected { trade: id }));
    }
}

fn send(copy: &Copy, request: u64, command: Command) -> Action {
    Action::Send { account: copy.slave, order: Order { magic: copy.magic, request, command } }
}

impl Request {
    fn is(&self, number: u64) -> bool {
        self.sent_at.is_some() && self.number == number
    }

    /// Cierto si toca enviarla ahora.
    fn start(&mut self, now: u64, last: &mut u64) -> bool {
        if now < self.next_at {
            return false;
        }
        *last += 1;
        *self = Request { number: *last, sent_at: Some(now), done: false, ..*self };
        true
    }

    /// Falso si hay que abandonar.
    fn answer(&mut self, outcome: Outcome, now: u64) -> bool {
        match outcome {
            Outcome::Done => self.done = true,
            Outcome::Ambiguous => {}
            Outcome::Rejected => return false,
            Outcome::Retryable | Outcome::NotSent => return self.repeat(now + REPEAT_MS),
        }
        true
    }

    fn repeat(&mut self, next_at: u64) -> bool {
        self.sent_at = None;
        self.next_at = next_at;
        self.repeats += 1;
        self.repeats <= MAX_REPEATS
    }
}
