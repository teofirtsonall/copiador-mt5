//! Cambios de SL, TP y volumen en una copia abierta.

mod common;
use common::*;
use copier_core::*;

fn open(volume: f64) -> World {
    let mut w = World::ready(config(vec![slave(A)]));
    w.copied(100, volume);
    w
}

fn position(w: &mut World, account: AccountId) -> &mut Position {
    &mut w.terminal(account).positions[0]
}

fn stops(sl: Option<f64>, tp: Option<f64>) -> Command {
    Command::Change { position: COPY, sl: sl.map(price), tp: tp.map(price) }
}

fn reduce(remaining: f64) -> Command {
    Command::Reduce { position: COPY, remaining: lots(remaining) }
}

fn master_sl(w: &mut World, sl: f64) -> Vec<Action> {
    position(w, MASTER).sl = price(sl);
    w.snap(MASTER)
}

fn master_volume(w: &mut World, volume: f64) -> Vec<Action> {
    position(w, MASTER).volume = lots(volume);
    w.snap(MASTER)
}

fn order(actions: &[Action]) -> Order {
    sends(actions).remove(0).1
}

const TRADE: TradeId = TradeId { master: MASTER, position: PositionId(100), slave: Some(A) };

#[test]
fn only_the_field_that_changed_is_sent_once() {
    let mut w = open(1.0);
    let actions = master_sl(&mut w, 3595.0);
    assert!(matches!(actions[0], Action::Save(_)));
    assert_eq!(changes(&actions), [stops(Some(3595.0), None)]);
    position(&mut w, A).sl = price(3595.0);
    assert_eq!(changes(&w.run(15_000)), []);
    position(&mut w, MASTER).tp = price(0.0); // quitar el TP también es un cambio
    assert_eq!(changes(&w.snap(MASTER)), [stops(None, Some(0.0))]);
}

#[test]
fn a_stop_changed_while_the_opening_was_unconfirmed_is_copied() {
    let mut w = World::ready(config(vec![slave(A)]));
    let (_, magic, open) = opening(&w.master_opens(100, 1.0));
    assert_eq!(changes(&master_sl(&mut w, 3595.0)), []);
    w.fill(A, magic, &open, COPY);
    assert_eq!(changes(&w.snap(A)), [stops(Some(3595.0), None)]);
}

#[test]
fn a_manual_stop_is_respected_until_the_master_changes_that_field() {
    let mut w = open(1.0);
    position(&mut w, A).sl = price(3598.0);
    assert_eq!(changes(&w.run(15_000)), []);
    position(&mut w, MASTER).tp = price(3630.0);
    assert_eq!(changes(&w.snap(MASTER)), [stops(None, Some(3630.0))]);
    position(&mut w, A).tp = price(3630.0);
    w.snap(A);
    assert_eq!(changes(&master_sl(&mut w, 3596.0)), [stops(Some(3596.0), None)]);
}

#[test]
fn a_second_change_waits_for_the_first() {
    let mut w = open(1.0);
    master_sl(&mut w, 3595.0);
    assert_eq!(changes(&master_sl(&mut w, 3590.0)), []);
    // Vuelve al valor inicial: no debe confundirse con la foto antigua.
    let first = Order { magic: w.trade(100).copy.unwrap().magic, request: 2, command: stops(None, None) };
    assert_eq!(changes(&w.result(A, &first, Outcome::Done)), []);
    position(&mut w, A).sl = price(3595.0);
    assert_eq!(changes(&w.snap(A)), [stops(Some(3590.0), None)]);
}

#[test]
fn a_done_change_rounded_by_the_broker_counts_as_applied() {
    let mut w = open(1.0);
    let sent = order(&master_sl(&mut w, 3595.123));
    w.result(A, &sent, Outcome::Done);
    position(&mut w, A).sl = price(3595.12);
    w.snap(A);
    assert_eq!(changes(&master_sl(&mut w, 3596.0)), [stops(Some(3596.0), None)]);
}

#[test]
fn a_rejected_stop_is_reported_once_and_not_repeated() {
    let mut w = open(1.0);
    let sent = order(&master_sl(&mut w, 3605.0));
    let actions = w.result(A, &sent, Outcome::Rejected);
    assert_eq!(notices(&actions), [Notice::StopsRejected { trade: TRADE }]);
    assert_eq!(w.run(15_000), []);
    assert_eq!(changes(&master_sl(&mut w, 3595.0)), [stops(Some(3595.0), None)]);
}

#[test]
fn a_retryable_stop_is_repeated_three_times() {
    let mut w = open(1.0);
    let mut sent = order(&master_sl(&mut w, 3595.0));
    for _ in 0..3 {
        w.result(A, &sent, Outcome::Retryable);
        assert_eq!(changes(&w.run(500)), []);
        let actions = w.run(500);
        assert_eq!(changes(&actions), [stops(Some(3595.0), None)]);
        sent = order(&actions);
    }
    let actions = w.result(A, &sent, Outcome::Retryable);
    assert_eq!(notices(&actions), [Notice::StopsRejected { trade: TRADE }]);
    assert_eq!(changes(&w.run(5_000)), []);
}

#[test]
fn a_stop_without_answer_is_checked_after_ten_seconds() {
    // Sigue el valor anterior: se repite.
    let mut w = open(1.0);
    master_sl(&mut w, 3595.0);
    assert_eq!(changes(&w.run(9_500)), []);
    assert_eq!(changes(&w.run(1_000)), [stops(Some(3595.0), None)]);
    // Hay otro valor: lo cambió el usuario.
    let mut w = open(1.0);
    master_sl(&mut w, 3595.0);
    position(&mut w, A).sl = price(3599.0);
    assert_eq!(changes(&w.run(15_000)), []);
}

#[test]
fn a_partial_close_keeps_the_proportion() {
    let mut w = open(1.0);
    assert_eq!(changes(&master_volume(&mut w, 0.5)), [reduce(0.5)]);
    position(&mut w, A).volume = lots(0.5);
    w.snap(A);
    // Siempre desde el inicio: 1,0 × 0,33.
    assert_eq!(changes(&master_volume(&mut w, 0.33)), [reduce(0.33)]);
}

#[test]
fn a_partial_close_uses_the_executed_volume() {
    let mut w = World::ready(config(vec![slave(A)]));
    let (_, magic, open) = opening(&w.master_opens(100, 1.0));
    w.fill(A, magic, &Open { volume: lots(0.6), ..open }, COPY);
    w.snap(A);
    assert_eq!(changes(&master_volume(&mut w, 0.5)), [reduce(0.3)]);
}

#[test]
fn a_partial_close_leaves_at_least_the_minimum() {
    let mut w = World::ready(config(vec![SlaveConfig { lot: LotMode::Multiplier(UNIT / 10), ..slave(A) }]));
    w.copied(100, 1.0);
    assert_eq!(changes(&master_volume(&mut w, 0.05)), [reduce(0.01)]);
}

#[test]
fn a_reduction_below_the_minimum_is_deferred_and_absorbed() {
    let mut w = open(1.0);
    w.specs(A, SymbolSpec { min: lots(0.1), ..spec() });
    let actions = master_volume(&mut w, 0.95);
    assert_eq!(changes(&actions), []);
    assert_eq!(notices(&actions), [Notice::ReductionDeferred { trade: TRADE }]);
    assert_eq!(w.run(3_000), []);
    assert_eq!(changes(&master_volume(&mut w, 0.9)), [reduce(0.9)]);
}

#[test]
fn volume_never_grows() {
    let mut w = open(1.0);
    let actions = master_volume(&mut w, 2.0);
    assert_eq!((changes(&actions), notices(&actions)), (vec![], vec![Notice::MasterGrew { trade: TRADE }]));
    assert_eq!(changes(&master_volume(&mut w, 1.0)), [reduce(0.5)]); // la mitad del máximo visto
}

#[test]
fn a_manual_partial_close_in_the_slave_is_kept() {
    let mut w = open(1.0);
    position(&mut w, A).volume = lots(0.4);
    assert_eq!(changes(&w.run(2_000)), []);
    assert_eq!(changes(&master_volume(&mut w, 0.5)), []);
    assert_eq!(changes(&master_volume(&mut w, 0.2)), [reduce(0.2)]);
}

#[test]
fn a_reduction_without_answer_blocks_the_next_for_five_minutes() {
    let mut w = open(1.0);
    master_volume(&mut w, 0.5);
    assert_eq!(changes(&master_volume(&mut w, 0.4)), []);
    assert_eq!(changes(&w.run(299_000)), []);
    assert_eq!(changes(&w.run(2_000)), [reduce(0.4)]);
}

#[test]
fn a_reduction_in_flight_is_never_repeated() {
    let mut w = open(1.0);
    let sent = order(&master_volume(&mut w, 0.5));
    w.terminal(A).in_flight = vec![sent.magic];
    assert_eq!(changes(&w.run(400_000)), []);
}

#[test]
fn a_reduction_filled_in_part_is_completed() {
    let mut w = open(1.0);
    let sent = order(&master_volume(&mut w, 0.5));
    w.result(A, &sent, Outcome::Done);
    assert_eq!(changes(&w.run(1_000)), []); // la foto aún no lo refleja
    position(&mut w, A).volume = lots(0.7);
    assert_eq!(changes(&w.snap(A)), [reduce(0.5)]);
}

#[test]
fn a_rejected_reduction_waits_for_another_change() {
    let mut w = open(1.0);
    let sent = order(&master_volume(&mut w, 0.5));
    let actions = w.result(A, &sent, Outcome::Rejected);
    assert_eq!(notices(&actions), [Notice::ReductionRejected { trade: TRADE }]);
    assert_eq!(w.run(5_000), []);
    assert_eq!(changes(&master_volume(&mut w, 0.4)), [reduce(0.4)]);
}

#[test]
fn stops_and_volume_do_not_wait_for_each_other() {
    let mut w = open(1.0);
    master_volume(&mut w, 0.5);
    assert_eq!(changes(&master_sl(&mut w, 3595.0)), [stops(Some(3595.0), None)]);
}

#[test]
fn closing_abandons_pending_changes() {
    let mut w = open(1.0);
    master_sl(&mut w, 3595.0);
    w.close(MASTER, PositionId(100));
    assert_eq!(closes(&w.snap(MASTER)), [(A, COPY)]);
    assert_eq!(changes(&w.run(15_000)), []);
}

#[test]
fn changes_missed_while_the_slave_was_away_are_applied_on_return() {
    let mut w = open(1.0);
    w.input(Input::Disconnected { account: A });
    assert_eq!(changes(&master_sl(&mut w, 3595.0)), []);
    master_volume(&mut w, 0.5);
    w.terminal(A).seq = 0;
    w.connect(A);
    assert_eq!(changes(&w.snap(A)), [stops(Some(3595.0), None), reduce(0.5)]);
}

#[test]
fn a_change_sent_before_a_restart_is_checked_not_repeated_at_once() {
    let mut w = open(1.0);
    master_sl(&mut w, 3595.0);
    master_volume(&mut w, 0.5);
    w.restart(config(vec![slave(A)]));
    assert_eq!(changes(&w.run(9_000)), []);
    assert_eq!(changes(&w.run(3_000)), [stops(Some(3595.0), None)]);
    assert_eq!(changes(&w.run(280_000)).iter().filter(|c| **c == reduce(0.5)).count(), 0);
    assert!(changes(&w.run(20_000)).contains(&reduce(0.5)));
}

#[test]
fn a_repeated_stop_that_lands_late_does_not_undo_a_newer_one() {
    let mut w = open(1.0);
    master_sl(&mut w, 3595.0);
    assert_eq!(changes(&w.run(10_500)).len(), 1); // sin respuesta: se repite
    position(&mut w, A).sl = price(3595.0); // llega la primera
    w.snap(A);
    master_sl(&mut w, 3597.0);
    position(&mut w, A).sl = price(3597.0);
    w.snap(A);
    position(&mut w, A).sl = price(3595.0); // y ahora la repetición
    assert_eq!(changes(&w.snap(A)), [stops(Some(3597.0), None)]);
}

#[test]
fn a_reduction_that_leaves_the_in_flight_list_still_waits_five_minutes() {
    let mut w = open(1.0);
    let sent = order(&master_volume(&mut w, 0.5));
    w.terminal(A).in_flight = vec![sent.magic];
    w.run(301_000);
    w.terminal(A).in_flight.clear();
    assert_eq!(changes(&w.run(299_000)), []);
    assert_eq!(changes(&w.run(3_000)), [reduce(0.5)]);
}

#[test]
fn a_reduction_waits_for_an_opening_still_in_flight() {
    let mut w = open(1.0);
    w.terminal(A).in_flight = vec![w.trade(100).copy.unwrap().magic];
    w.snap(A);
    assert_eq!(changes(&master_volume(&mut w, 0.5)), []);
    w.terminal(A).in_flight.clear();
    assert_eq!(changes(&w.snap(A)), [reduce(0.5)]);
}

#[test]
fn a_stop_without_answer_is_repeated_until_it_is_applied() {
    let mut w = open(1.0);
    master_sl(&mut w, 3595.0);
    let actions = w.run(100_000);
    assert!(changes(&actions).len() >= 9, "{actions:?}");
    assert_eq!(notices(&actions), []);
}

#[test]
fn an_old_repeated_stop_set_by_the_user_much_later_is_respected() {
    let mut w = open(1.0);
    master_sl(&mut w, 3595.0);
    w.run(10_500);
    position(&mut w, A).sl = price(3595.0);
    w.snap(A);
    master_sl(&mut w, 3597.0);
    position(&mut w, A).sl = price(3597.0);
    w.run(310_000);
    position(&mut w, A).sl = price(3595.0);
    assert_eq!(changes(&w.run(1_000)), []);
}

#[test]
fn changes_wait_while_the_slave_cannot_trade() {
    let mut w = open(1.0);
    w.terminal(A).trading_allowed = false;
    assert_eq!(notices(&w.snap(A)), [Notice::TradingOff { account: A }]);
    position(&mut w, MASTER).sl = price(3595.0);
    position(&mut w, MASTER).volume = lots(0.5);
    let waiting = w.run(20_000);
    assert_eq!((changes(&waiting), notices(&waiting)), (vec![], vec![]));
    w.terminal(A).trading_allowed = true;
    assert_eq!(changes(&w.snap(A)), [stops(Some(3595.0), None), reduce(0.5)]);
}
