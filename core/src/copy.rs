//! Vida de una copia: de la orden enviada al cierre confirmado.

use crate::changes;
use crate::link::Link;
use crate::types::*;

/// La apertura es siempre la primera petición de una copia.
const OPENING: u64 = 1;
const NO_TRACE_MS: u64 = 300_000;
const UNCONFIRMED_MS: u64 = 10_000;
const FIRST_WARNING_MS: u64 = 5_000;
const WARNING_EVERY_MS: u64 = 60_000;

pub struct Context<'a> {
    pub now: u64,
    pub master: &'a Link,
    pub slave: &'a Link,
}

/// Aplica un cambio a la operación. Si altera algo, se guarda **antes** de lo que envíe.
pub fn save_first(trade: &mut Trade, out: &mut Vec<Action>, change: impl FnOnce(&mut Trade, &mut Vec<Action>)) {
    let before = trade.clone();
    let mut effects = Vec::new();
    change(trade, &mut effects);
    if *trade != before {
        out.push(Action::Save(trade.clone()));
    }
    out.append(&mut effects);
}

/// Compara una operación sin terminar con las últimas fotos y hace lo que falte.
pub fn advance(trade: &mut Trade, ctx: &Context, out: &mut Vec<Action>) {
    let Some(mut copy) = trade.copy.take() else { return };
    watch_master_volume(trade.id, &mut copy, ctx, out);
    opened(trade, &mut copy, ctx, out);
    closed_in_slave(trade, &mut copy, ctx, out);
    closed_by_master(trade, &mut copy, ctx, out);
    keep_closing(trade, &mut copy, ctx, out);
    if trade.state == TradeState::Open {
        changes::follow_master(trade.id, &mut copy, ctx, out);
    }
    trade.copy = Some(copy);
}

/// El usuario la da por terminada. No se admite si su copia sigue ahí o no se puede comprobar.
pub fn finish(trade: &mut Trade, ctx: &Context, out: &mut Vec<Action>) {
    let position = trade.copy.as_ref().and_then(|c| c.position);
    let missing = ctx.slave.view(ctx.now).is_some_and(|v| position.is_some_and(|p| v.position(p).is_none()));
    if trade.state == TradeState::Unknown || missing {
        trade.state = TradeState::Closed;
        trade.reason = Some(Reason::FinishedByUser);
    } else {
        out.push(Action::Notify(Notice::CannotFinish { trade: trade.id }));
    }
}

/// El usuario cierra solo esta copia. No queda pendiente: si no está abierta o no se ve su cuenta, no hace nada.
pub fn close(trade: &mut Trade, ctx: &Context, out: &mut Vec<Action>) {
    if trade.state != TradeState::Open || ctx.slave.view(ctx.now).is_none() {
        return;
    }
    let Some(mut copy) = trade.copy.take() else { return };
    start_closing(trade, &mut copy, Reason::ClosedByUser, ctx.now);
    keep_closing(trade, &mut copy, ctx, out);
    trade.copy = Some(copy);
}

/// Respuesta del EA a la petición `number` de esta operación.
pub fn answer(trade: &mut Trade, number: u64, outcome: Outcome, now: u64, out: &mut Vec<Action>) {
    let Some(copy) = &mut trade.copy else { return };
    if trade.state == TradeState::Open {
        return changes::answer(trade.id, copy, number, outcome, now, out);
    }
    if number != OPENING || !matches!(trade.state, TradeState::Sent | TradeState::Unknown) {
        return;
    }
    let rejected = match outcome {
        Outcome::Done => {
            copy.confirmed = true;
            None
        }
        Outcome::Ambiguous => {
            doubt(trade, out);
            None
        }
        Outcome::Rejected | Outcome::Retryable => Some(Reason::Broker),
        Outcome::NotSent => Some(Reason::NotSent),
    };
    if let Some(reason) = rejected {
        reject(trade, reason, out);
    }
}

fn reject(trade: &mut Trade, reason: Reason, out: &mut Vec<Action>) {
    trade.state = TradeState::Rejected;
    trade.reason = Some(reason);
    out.push(Action::Notify(Notice::Rejected { trade: trade.id, reason }));
}

fn doubt(trade: &mut Trade, out: &mut Vec<Action>) {
    if trade.state == TradeState::Sent {
        trade.state = TradeState::Unknown;
        out.push(Action::Notify(Notice::Unresolved { trade: trade.id }));
    }
}

fn watch_master_volume(id: TradeId, copy: &mut Copy, ctx: &Context, out: &mut Vec<Action>) {
    let view = ctx.master.view(ctx.now);
    let position = view.and_then(|v| v.position(id.position));
    if let Some(position) = position.filter(|p| p.volume > copy.master_peak) {
        copy.master_peak = position.volume;
        out.push(Action::Notify(Notice::MasterGrew { trade: id }));
    }
}

fn opened(trade: &mut Trade, copy: &mut Copy, ctx: &Context, out: &mut Vec<Action>) {
    let view = ctx.slave.view(ctx.now);
    if let Some(view) = view {
        let position = view.positions.iter().find(|p| p.magic == copy.magic);
        let history = view.history.iter().find(|h| h.magic == copy.magic);
        if let Some(id) = position.map(|p| p.id).or(history.map(|h| h.position)) {
            copy.position = Some(id);
            copy.price = copy.price.or(position.map(|p| p.open_price));
            // Puede ejecutarse por tramos: vale el mayor volumen conocido.
            let executed = position.map(|p| p.volume).max(history.map(|h| h.volume_in));
            copy.initial = copy.initial.max(executed.unwrap_or_default());
            if matches!(trade.state, TradeState::Sent | TradeState::Unknown) {
                trade.state = TradeState::Open;
                copy.untraced_since = None;
            }
        }
    }
    if trade.state == TradeState::Sent && ctx.now >= copy.expires_at {
        doubt(trade, out);
    }
    if trade.state != TradeState::Unknown {
        return;
    }
    if copy.confirmed || view.is_none_or(|v| v.in_flight.contains(&copy.magic)) {
        copy.untraced_since = None;
        return;
    }
    let since = *copy.untraced_since.get_or_insert(ctx.slave.last_valid());
    if ctx.slave.valid_time_since(since) >= NO_TRACE_MS {
        reject(trade, Reason::NoTrace, out);
    }
}

fn closed_in_slave(trade: &mut Trade, copy: &mut Copy, ctx: &Context, out: &mut Vec<Action>) {
    let Some(position) = copy.position else { return };
    if !matches!(trade.state, TradeState::Open | TradeState::Closing) {
        return;
    }
    if gone(ctx.slave, ctx.now, position, &mut copy.missing_in_slave) {
        trade.reason.get_or_insert(Reason::ClosedInSlave);
        trade.state = TradeState::Closed;
    } else if copy.missing_in_slave.overdue(ctx.slave) {
        let account = copy.slave;
        out.push(Action::Notify(Notice::CloseUnconfirmed { trade: trade.id, account }));
    }
}

fn closed_by_master(trade: &mut Trade, copy: &mut Copy, ctx: &Context, out: &mut Vec<Action>) {
    if trade.state == TradeState::Closing || trade.state.is_final() {
        return;
    }
    copy.master_closed |= gone(ctx.master, ctx.now, trade.id.position, &mut copy.missing_in_master);
    if copy.master_closed && trade.state == TradeState::Open {
        start_closing(trade, copy, Reason::ClosedByMaster, ctx.now);
    } else if !copy.master_closed && copy.missing_in_master.overdue(ctx.master) {
        let account = trade.id.master;
        out.push(Action::Notify(Notice::CloseUnconfirmed { trade: trade.id, account }));
    }
}

fn start_closing(trade: &mut Trade, copy: &mut Copy, reason: Reason, now: u64) {
    trade.state = TradeState::Closing;
    trade.reason = Some(reason);
    copy.stops = Request::default();
    copy.reduction = None;
    copy.closing = Some(Closing { since: now, warnings: 0, retry: Retry::default() });
}

fn keep_closing(trade: &mut Trade, copy: &mut Copy, ctx: &Context, out: &mut Vec<Action>) {
    let (TradeState::Closing, Some(mut closing), Some(position)) = (trade.state, copy.closing, copy.position) else {
        return;
    };
    let visible = ctx.slave.view(ctx.now).is_some_and(|v| v.position(position).is_some());
    if visible && closing.retry.due(ctx.now) {
        out.push(copy.order(Command::Close { position }));
    }
    let warn_at = closing.since + FIRST_WARNING_MS + WARNING_EVERY_MS * u64::from(closing.warnings);
    if ctx.now >= warn_at {
        closing.warnings += 1;
        out.push(Action::Notify(Notice::StillClosing { trade: trade.id }));
    }
    copy.closing = Some(closing);
}

/// La posición no está **y** el historial confirma que se cerró entera.
fn gone(link: &Link, now: u64, position: PositionId, missing: &mut Missing) -> bool {
    let Some(view) = link.view(now) else { return false };
    if view.position(position).is_some() {
        *missing = Missing::default();
        return false;
    }
    missing.since.get_or_insert(link.last_valid());
    let entry = view.history.iter().find(|h| h.position == position);
    entry.is_some_and(|h| h.volume_in.0 > 0 && h.volume_out >= h.volume_in)
}

impl Missing {
    /// Cierto una sola vez, cuando el historial tarda demasiado en confirmar.
    fn overdue(&mut self, link: &Link) -> bool {
        let overdue = !self.warned && self.since.is_some_and(|s| link.valid_time_since(s) >= UNCONFIRMED_MS);
        self.warned |= overdue;
        overdue
    }
}

impl Retry {
    /// Cada segundo los cinco primeros intentos; después, cada diez y sin límite.
    pub fn due(&mut self, now: u64) -> bool {
        let due = now >= self.next_at;
        if due {
            self.attempts += 1;
            self.next_at = now + if self.attempts < 5 { 1_000 } else { 10_000 };
        }
        due
    }
}

impl Trade {
    /// Tras un reinicio no se sabe qué salió, y los contadores de tiempo pueden ser de otro arranque.
    pub(crate) fn resume(&mut self, now: u64) {
        if self.state == TradeState::Sent {
            self.state = TradeState::Unknown;
        }
        if let Some(copy) = &mut self.copy {
            copy.untraced_since = None;
            copy.late_until = now + changes::LATE_EXECUTION_MS;
            for request in std::iter::once(&mut copy.stops).chain(copy.reduction.as_mut().map(|r| &mut r.request)) {
                request.sent_at = request.sent_at.map(|_| now);
                request.untraced_since = None;
                request.next_at = now;
            }
            copy.missing_in_slave = Missing::default();
            copy.missing_in_master = Missing::default();
            if let Some(closing) = &mut copy.closing {
                *closing = Closing { since: now, warnings: 0, retry: Retry::default() };
            }
        }
    }
}
