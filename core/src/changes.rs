//! Cambios de SL, TP y volumen de una copia abierta. SL/TP y volumen van por
//! separado y cada parte tiene como máximo una petición en curso.

use crate::copy::Context;
use crate::types::*;

const STOPS_CHECK_MS: u64 = 10_000;
/// Lo que puede tardar el bróker en ejecutar una petición dudosa. Un recorte
/// repetido cerraría de más, así que hay que descartar que el primero siga vivo.
pub const LATE_EXECUTION_MS: u64 = 300_000;
const REPEAT_MS: u64 = 1_000;
const MAX_REPEATS: u32 = 3;

/// La posición de la maestra y su copia, según las últimas fotos.
struct Pair<'a> {
    source: &'a Position,
    target: &'a Position,
    /// El EA aún espera el resultado de una apertura o un recorte de esta copia.
    in_flight: bool,
    /// Sin permiso para operar los cambios esperan, sin gastar intentos.
    can_trade: bool,
}

pub fn follow_master(id: TradeId, copy: &mut Copy, ctx: &Context, out: &mut Vec<Action>) {
    let (Some(master), Some(slave)) = (ctx.master.view(ctx.now), ctx.slave.view(ctx.now)) else { return };
    let Some(source) = master.position(id.position) else { return };
    let Some(target) = copy.position.and_then(|p| slave.position(p)) else { return };
    let pair = Pair { source, target, in_flight: slave.in_flight.contains(&copy.magic), can_trade: slave.trading_allowed };
    follow_stops(copy, &pair, ctx, out);
    follow_volume(id, copy, &pair, ctx, out);
}

fn follow_stops(copy: &mut Copy, pair: &Pair, ctx: &Context, out: &mut Vec<Action>) {
    let Pair { source, target, .. } = pair;
    let mut request = copy.stops;
    if let Some(sent_at) = request.sent_at {
        if copy.sl.applied(target.sl, request.done) && copy.tp.applied(target.tp, request.done) {
            copy.sl.settle(target.sl);
            copy.tp.settle(target.tp);
        } else if ctx.slave.valid_time_since(sent_at) < STOPS_CHECK_MS {
            return;
        } else {
            copy.sl.expect_late();
            copy.tp.expect_late();
            copy.late_until = ctx.now + LATE_EXECUTION_MS;
        }
        request.sent_at = None;
    }

    let late = ctx.now < copy.late_until;
    let new_sl = copy.sl.update(source.sl, target.sl, late);
    let new_tp = copy.tp.update(source.tp, target.tp, late);
    if new_sl || new_tp {
        request = Request::default();
    }
    let (sl, tp) = (copy.sl.change.map(|c| c.target), copy.tp.change.map(|c| c.target));
    if (sl.is_some() || tp.is_some()) && pair.can_trade && ctx.now >= request.next_at {
        out.push(copy.order(Command::Change { position: target.id, sl, tp }));
        request.sent(copy.last_request, ctx.now);
    }
    copy.stops = request;
}

fn follow_volume(id: TradeId, copy: &mut Copy, pair: &Pair, ctx: &Context, out: &mut Vec<Action>) {
    let Pair { source, target, in_flight, can_trade } = *pair;
    if in_flight {
        if let Some(reduction) = &mut copy.reduction {
            reduction.request.untraced_since = None;
        }
        return; // el EA no admite otra petición de volumen
    }
    if let Some(Reduction { remaining, previous, request }) = &mut copy.reduction
        && request.sent_at.is_some()
    {
        let since = *request.untraced_since.get_or_insert(ctx.slave.last_valid());
        let resolved = target.volume <= *remaining
            || (request.done && target.volume < *previous)
            || ctx.slave.valid_time_since(since) >= LATE_EXECUTION_MS;
        if !resolved {
            return;
        }
        copy.reduction = None;
    }
    let waiting = copy.reduction.take();

    let Some(spec) = ctx.slave.specs.get(&copy.symbol).filter(|s| s.step.0 > 0) else { return };
    let remaining = copy.initial.scaled(source.volume.0, copy.master_peak.0).floor_to(spec.step).max(spec.min);
    if remaining >= target.volume || copy.skipped_volume == Some(remaining) {
        return;
    }
    if target.volume.0 - remaining.0 < spec.min.0 {
        copy.skipped_volume = Some(remaining);
        out.push(Action::Notify(Notice::ReductionDeferred { trade: id }));
        return;
    }
    let mut request = waiting.filter(|w| w.remaining == remaining).map(|w| w.request).unwrap_or_default();
    if can_trade && ctx.now >= request.next_at {
        out.push(copy.order(Command::Reduce { position: target.id, remaining }));
        request.sent(copy.last_request, ctx.now);
    }
    copy.reduction = Some(Reduction { remaining, previous: target.volume, request });
}

/// Respuesta del EA a un cambio. Las de peticiones anteriores no encajan y se ignoran.
pub fn answer(id: TradeId, copy: &mut Copy, number: u64, outcome: Outcome, now: u64, out: &mut Vec<Action>) {
    if copy.stops.is(number) {
        if !copy.stops.answer(outcome, now) {
            copy.stops = Request::default();
            copy.sl.give_up();
            copy.tp.give_up();
            out.push(Action::Notify(Notice::StopsRejected { trade: id }));
        }
    } else if let Some(reduction) = copy.reduction.as_mut().filter(|r| r.request.is(number))
        && !reduction.request.answer(outcome, now)
    {
        copy.skipped_volume = Some(reduction.remaining);
        copy.reduction = None;
        out.push(Action::Notify(Notice::ReductionRejected { trade: id }));
    }
}

impl StopField {
    pub fn applied(&self, actual: Price, done: bool) -> bool {
        // El bróker puede redondear el precio: confirmado y distinto del anterior también vale.
        self.change.is_none_or(|c| actual == c.target || (done && actual != c.previous))
    }

    fn settle(&mut self, actual: Price) {
        if let Some(change) = self.change.take() {
            self.rounded = (actual != change.target).then_some(actual);
        }
    }

    /// Se va a repetir: la petición sin respuesta puede ejecutarse más tarde.
    fn expect_late(&mut self) {
        if let Some(change) = self.change.filter(|c| !self.late.contains(&c.target)) {
            self.late.push(change.target);
        }
    }

    /// Prepara el cambio que haga falta. Cierto si es nuevo.
    fn update(&mut self, wanted: Price, actual: Price, late: bool) -> bool {
        if !late {
            self.late.clear();
        }
        let overwritten = self.change.is_none() && actual != wanted && self.late.contains(&actual);
        let new = wanted != self.seen || overwritten;
        if new {
            self.seen = wanted;
            self.change = Some(FieldChange { target: wanted, previous: actual });
            self.rounded = None;
        }
        // Ya tiene el valor, o el usuario lo cambió mientras esperaba el reintento.
        self.change = self.change.filter(|c| actual != c.target && actual == c.previous);
        new
    }

    fn give_up(&mut self) {
        self.change = None;
        self.late.clear();
    }
}

impl Request {
    fn is(&self, number: u64) -> bool {
        self.sent_at.is_some() && self.number == number
    }

    fn sent(&mut self, number: u64, now: u64) {
        *self = Request { number, sent_at: Some(now), untraced_since: None, done: false, ..*self };
    }

    /// Falso si hay que abandonar.
    fn answer(&mut self, outcome: Outcome, now: u64) -> bool {
        match outcome {
            Outcome::Done => self.done = true,
            Outcome::Ambiguous => {}
            Outcome::Rejected => return false,
            Outcome::Retryable | Outcome::NotSent => {
                self.sent_at = None;
                self.next_at = now + REPEAT_MS;
                self.repeats += 1;
                return self.repeats <= MAX_REPEATS;
            }
        }
        true
    }
}
