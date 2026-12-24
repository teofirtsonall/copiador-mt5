//! De la orden enviada al cierre, con respuestas dudosas, cortes y reinicios.

mod common;
use common::*;
use copier_core::*;

/// La vida de una copia no depende de las demás: basta una seguidora.
fn one() -> World {
    World::ready(config(vec![slave(A)]))
}

fn two() -> World {
    World::ready(config(vec![slave(A), slave(B)]))
}

fn id(position: u64) -> TradeId {
    trade_id(A, position)
}

fn order(actions: &[Action]) -> Order {
    sends(actions).remove(0).1
}

#[test]
fn a_copy_opens_and_closes_with_the_master() {
    let mut w = one();
    w.copied(100, 0.5);
    w.close(MASTER, PositionId(100));
    assert_eq!(closes(&w.snap(MASTER)), [(A, COPY)]);
    assert_eq!(w.trade(100).state, TradeState::Closing);
    w.close(A, COPY);
    w.snap(A);
    let trade = w.trade(100);
    assert_eq!((trade.state, trade.reason), (TradeState::Closed, Some(Reason::ClosedByMaster)));
}

#[test]
fn closing_in_the_slave_ends_the_trade_and_frees_the_account() {
    let mut w = World::ready(config(vec![slave(A)]));
    w.copied(100, 0.5);
    w.close(A, COPY);
    assert_eq!(sends(&w.snap(A)), []);
    assert_eq!(w.trade(100).reason, Some(Reason::ClosedInSlave));
    assert_eq!(sends(&w.run(3_000)), []); // no se reabre
    assert_eq!(opening(&w.master_opens(101, 0.5)).0, A);
}

#[test]
fn a_rejected_opening_is_not_tried_again() {
    for (outcome, reason) in [
        (Outcome::Rejected, Reason::Broker),
        (Outcome::Retryable, Reason::Broker),
        (Outcome::NotSent, Reason::NotSent),
    ] {
        let mut w = one();
        let sent = order(&w.master_opens(100, 0.5));
        let actions = w.result(A, &sent, outcome);
        assert_eq!(notices(&actions), [Notice::Rejected { trade: id(100), reason }]);
        assert_eq!(w.trade(100).state, TradeState::Rejected);
        assert_eq!(sends(&w.run(3_000)), []);
    }
}

#[test]
fn an_answer_to_another_request_or_account_is_ignored() {
    let mut w = two();
    let sent = order(&w.master_opens(100, 0.5));
    w.result(B, &sent, Outcome::Rejected);
    w.result(A, &Order { request: 9, ..sent.clone() }, Outcome::Rejected);
    assert_eq!((w.trade_in(A, 100).state, w.trade_in(B, 100).state), (TradeState::Sent, TradeState::Sent));
}

#[test]
fn no_answer_becomes_unknown_and_keeps_the_account_reserved() {
    let mut w = World::ready(config(vec![slave(A)]));
    w.master_opens(100, 0.5);
    w.now += 1_999;
    assert_eq!(w.input(Input::Tick), []);
    w.now += 1;
    assert_eq!(notices(&w.input(Input::Tick)), [Notice::Unresolved { trade: id(100) }]);
    w.run(1_000);
    assert_eq!(not_copied(&w.master_opens(101, 0.5)), [(101, Reason::SlaveNotFree)]);
}

#[test]
fn an_unknown_opening_is_rejected_only_after_five_minutes_without_trace() {
    let mut w = one();
    let sent = order(&w.master_opens(100, 0.5));
    w.result(A, &sent, Outcome::Ambiguous);
    w.run(290_000);
    assert_eq!(w.trade(100).state, TradeState::Unknown);
    // Una foto no válida devuelve la cuenta a cero.
    w.terminal(A).valid = false;
    w.snap(A);
    w.terminal(A).valid = true;
    w.run(299_000);
    assert_eq!(w.trade(100).state, TradeState::Unknown);
    let actions = w.run(3_000);
    assert!(notices(&actions).contains(&Notice::Rejected { trade: id(100), reason: Reason::NoTrace }));
}

#[test]
fn a_request_still_in_flight_or_confirmed_is_never_given_up() {
    let mut w = one();
    let sent = order(&w.master_opens(100, 0.5));
    w.terminal(A).in_flight = vec![sent.magic];
    w.run(400_000);
    assert_eq!(w.trade(100).state, TradeState::Unknown);

    let mut w = one();
    let sent = order(&w.master_opens(100, 0.5));
    w.result(A, &sent, Outcome::Done);
    w.run(400_000);
    assert_eq!(w.trade(100).state, TradeState::Unknown);
}

#[test]
fn an_unknown_opening_is_found_open_or_already_closed() {
    for closed in [false, true] {
        let mut w = one();
        let (_, magic, open) = opening(&w.master_opens(100, 0.5));
        w.run(3_000);
        w.fill(A, magic, &open, COPY);
        if closed {
            w.close(A, COPY);
        }
        w.snap(A);
        let expected = if closed { TradeState::Closed } else { TradeState::Open };
        assert_eq!(w.trade(100).state, expected);
    }
}

#[test]
fn a_copy_that_appears_after_the_master_closed_is_closed() {
    let mut w = one();
    let (_, magic, open) = opening(&w.master_opens(100, 0.5));
    w.close(MASTER, PositionId(100));
    w.snap(MASTER);
    w.fill(A, magic, &open, COPY);
    assert_eq!(closes(&w.snap(A)), [(A, COPY)]);
}

#[test]
fn a_copy_of_a_finished_trade_is_closed_and_reported_once() {
    let mut w = one();
    let actions = w.master_opens(100, 0.5);
    let (_, magic, open) = opening(&actions);
    w.result(A, &order(&actions), Outcome::Rejected);
    w.fill(A, magic, &open, COPY);
    let actions = w.run(3_000);
    // A los 0,5 s y después cada segundo.
    assert_eq!(closes(&actions), [(A, COPY); 3]);
    assert_eq!(notices(&actions), [Notice::LateCopy { trade: id(100) }]);
    w.close(A, COPY);
    w.snap(A);
    assert_eq!(sends(&w.run(3_000)), []);
}

#[test]
fn foreign_positions_are_reported_and_never_touched() {
    let mut w = one();
    for (i, magic) in [(0, Magic(0)), (1, Magic(777))] {
        let mut p = w.position(900 + i, 0.5);
        p.magic = magic;
        w.terminal(A).positions.push(p);
    }
    let actions = w.run(3_000);
    assert_eq!(sends(&actions), []);
    let foreign = |position| Notice::ForeignPosition { account: A, position: PositionId(position) };
    assert_eq!(notices(&actions), [foreign(900), foreign(901)]);
}

#[test]
fn a_missing_master_position_without_history_closes_nothing() {
    let mut w = one();
    w.copied(100, 0.5);
    w.terminal(MASTER).positions.clear();
    let actions = w.run(12_000);
    assert_eq!(sends(&actions), []);
    assert_eq!(notices(&actions), [Notice::CloseUnconfirmed { trade: id(100), account: MASTER }]);
    // Un historial a medias tampoco lo confirma.
    let half = History { position: PositionId(100), magic: Magic(0), volume_in: lots(0.5), volume_out: lots(0.4) };
    w.terminal(MASTER).history = vec![half];
    assert_eq!(sends(&w.run(1_000)), []);
}

#[test]
fn a_missing_copy_without_history_keeps_the_account_busy_until_the_user_ends_it() {
    let mut w = World::ready(config(vec![slave(A)]));
    w.copied(100, 0.5);
    w.terminal(A).positions.clear();
    let actions = w.run(12_000);
    assert_eq!(notices(&actions), [Notice::CloseUnconfirmed { trade: id(100), account: A }]);
    assert_eq!(w.trade(100).state, TradeState::Open);
    w.input(Input::Finish { trade: id(100) });
    assert_eq!(w.trade(100).reason, Some(Reason::FinishedByUser));
    w.run(500);
    assert_eq!(opening(&w.master_opens(101, 0.5)).0, A);
}

#[test]
fn a_failed_close_is_retried_with_warnings() {
    let mut w = one();
    w.copied(100, 0.5);
    w.close(MASTER, PositionId(100));
    w.snap(MASTER);
    // El primero ya salió; siguen cuatro cada segundo y después cada diez.
    let actions = w.run(4_000);
    assert_eq!((closes(&actions).len(), notices(&actions).len()), (4, 0));
    let actions = w.run(20_000);
    assert_eq!(closes(&actions).len(), 2);
    assert_eq!(notices(&actions), [Notice::StillClosing { trade: id(100) }]);
    assert_eq!(notices(&w.run(60_000)).len(), 1);
}

#[test]
fn losing_the_master_freezes_new_closes_until_it_returns() {
    let mut w = one();
    w.copied(100, 0.5);
    let actions = w.run_only(10_000, &[A]);
    assert_eq!(notices(&actions), [Notice::TerminalDown { account: MASTER }]);
    w.terminal(MASTER).valid = false;
    w.terminal(MASTER).positions.clear();
    assert_eq!(sends(&w.run(5_000)), []);
    let copy = w.position(100, 0.5);
    w.terminal(MASTER).valid = true;
    w.terminal(MASTER).positions.push(copy);
    w.close(MASTER, PositionId(100));
    let actions = w.run(500);
    assert_eq!(closes(&actions), [(A, COPY)]);
    assert_eq!(notices(&actions), [Notice::TerminalUp { account: MASTER }]);
}

#[test]
fn a_close_already_started_continues_without_the_master() {
    let mut w = one();
    w.copied(100, 0.5);
    w.close(MASTER, PositionId(100));
    w.snap(MASTER);
    assert_eq!(closes(&w.run_only(4_000, &[A])).len(), 4);
}

#[test]
fn a_disconnected_slave_gets_its_close_when_it_returns() {
    let mut w = one();
    w.copied(100, 0.5);
    w.input(Input::Disconnected { account: A });
    w.close(MASTER, PositionId(100));
    assert_eq!(closes(&w.run_only(8_000, &[MASTER])), []);
    w.terminal(A).seq = 0;
    w.connect(A);
    assert_eq!(closes(&w.snap(A)), [(A, COPY)]);
}

#[test]
fn after_a_restart_a_sent_order_is_unknown_and_never_resent() {
    let mut w = one();
    let (_, magic, open) = opening(&w.master_opens(100, 0.5));
    let mut actions = w.restart(config(vec![slave(A)]));
    assert_eq!(w.trade(100).state, TradeState::Unknown);
    actions.extend(w.run(10_000));
    assert_eq!(sends(&actions), []);
    w.fill(A, magic, &open, COPY);
    w.snap(A);
    assert_eq!(w.trade(100).state, TradeState::Open);
}

#[test]
fn a_restart_keeps_open_copies_and_their_pending_close() {
    let mut w = one();
    w.copied(100, 0.5);
    w.restart(config(vec![slave(A)]));
    w.close(MASTER, PositionId(100));
    assert_eq!(closes(&w.run(500)), [(A, COPY)]);
    w.restart(config(vec![slave(A)]));
    assert_eq!(closes(&w.run(500)), [(A, COPY)]);
}

#[test]
fn it_refuses_to_start_without_an_account_that_has_an_unfinished_trade() {
    let mut w = one();
    w.copied(100, 0.5);
    let saved: Vec<Trade> = w.state.as_ref().unwrap().trades().cloned().collect();
    let error = State::restore(config(vec![slave(B)]), saved.clone(), 0).err();
    assert_eq!(error, Some(RestoreError::AccountRemoved { trade: id(100), account: A }));
    let other = Config { master: AccountId(9), ..config(vec![slave(A)]) };
    let error = State::restore(other, saved, 0).err();
    assert_eq!(error, Some(RestoreError::AccountRemoved { trade: id(100), account: MASTER }));
}

#[test]
fn terminals_are_asked_for_the_history_of_unfinished_trades() {
    let mut w = one();
    let created_at = w.terminal(A).server_time;
    let (_, magic, open) = opening(&w.master_opens(100, 0.5));
    let tracked = |w: &World, account| w.state.as_ref().unwrap().tracked(account);
    assert_eq!(tracked(&w, MASTER), [Track::Position(PositionId(100))]);
    assert_eq!(tracked(&w, A), [Track::Magic { magic, since: created_at }]);
    w.fill(A, magic, &open, COPY);
    w.snap(A);
    assert_eq!(tracked(&w, A), [Track::Position(COPY)]);
    w.close(A, COPY);
    w.snap(A);
    assert_eq!(tracked(&w, MASTER), []);
    assert_eq!(tracked(&w, A), []);
}

#[test]
fn broker_codes_are_classified_and_the_rest_is_ambiguous() {
    let cases = [
        (10009, Outcome::Done),
        (10010, Outcome::Done),
        (10004, Outcome::Retryable),
        (10016, Outcome::Rejected),
        (10019, Outcome::Rejected),
        (10012, Outcome::Ambiguous),
        (10031, Outcome::Ambiguous),
        (10008, Outcome::Ambiguous),
        (0, Outcome::Ambiguous),
        (99999, Outcome::Ambiguous),
    ];
    for (code, expected) in cases {
        assert_eq!(Outcome::from_retcode(code), expected, "{code}");
    }
}

#[test]
fn a_master_close_seen_while_the_copy_was_unknown_is_remembered() {
    let mut w = one();
    let (_, magic, open) = opening(&w.master_opens(100, 0.5));
    w.run(3_000);
    w.close(MASTER, PositionId(100));
    w.snap(MASTER);
    w.input(Input::Disconnected { account: MASTER });
    w.fill(A, magic, &open, COPY);
    assert_eq!(closes(&w.snap(A)), [(A, COPY)]);
}

#[test]
fn the_user_cannot_end_a_trade_whose_copy_is_still_there() {
    let mut w = one();
    w.copied(100, 0.5);
    let actions = w.input(Input::Finish { trade: id(100) });
    assert_eq!(actions, [Action::Notify(Notice::CannotFinish { trade: id(100) })]);
    // Tampoco si no se puede comprobar.
    w.input(Input::Disconnected { account: A });
    w.input(Input::Finish { trade: id(100) });
    assert_eq!(w.trade(100).state, TradeState::Open);
}

#[test]
fn a_terminal_that_never_connects_is_reported() {
    let mut w = one();
    w.copied(100, 0.5);
    w.restart(config(vec![slave(A)]));
    w.input(Input::Disconnected { account: MASTER });
    let actions = w.run_only(15_000, &[A]);
    let down = Notice::TerminalDown { account: MASTER };
    assert_eq!(notices(&actions).iter().filter(|n| **n == down).count(), 1);
}

const COPY_B: PositionId = PositionId(600);

/// Copiada en las dos.
fn both() -> World {
    let mut w = two();
    for (account, magic, open) in openings(&w.master_opens(100, 0.5)) {
        w.fill(account, magic, &open, if account == A { COPY } else { COPY_B });
        w.snap(account);
    }
    assert_eq!((w.trade_in(A, 100).state, w.trade_in(B, 100).state), (TradeState::Open, TradeState::Open));
    w
}

#[test]
fn closing_the_master_closes_every_copy() {
    let mut w = both();
    w.close(MASTER, PositionId(100));
    assert_eq!(closes(&w.snap(MASTER)), [(A, COPY), (B, COPY_B)]);
}

#[test]
fn a_copy_that_closes_on_its_own_leaves_the_others_alone() {
    let mut w = both();
    w.close(A, COPY);
    assert_eq!(sends(&w.run(3_000)), []); // ni se reabre ni arrastra a la otra
    assert_eq!((w.trade_in(A, 100).state, w.trade_in(B, 100).state), (TradeState::Closed, TradeState::Open));
    // La que quedó libre recibe la siguiente; la otra sigue ocupada.
    let actions = w.master_opens(101, 0.5);
    assert_eq!(opening(&actions).0, A);
    assert_eq!(skipped(&actions), [(101, vec![B], Reason::SlaveNotFree)]);
}

#[test]
fn one_rejection_or_doubt_does_not_affect_the_other_copy() {
    let mut w = two();
    let sent = sends(&w.master_opens(100, 0.5));
    w.result(A, &sent[0].1, Outcome::Rejected);
    let Command::Open(open) = &sent[1].1.command else { panic!() };
    w.fill(B, sent[1].1.magic, open, COPY_B);
    w.snap(B);
    assert_eq!((w.trade_in(A, 100).state, w.trade_in(B, 100).state), (TradeState::Rejected, TradeState::Open));
}

#[test]
fn a_restart_keeps_every_copy() {
    let mut w = both();
    w.restart(config(vec![slave(A), slave(B)]));
    w.close(MASTER, PositionId(100));
    assert_eq!(closes(&w.run(500)), [(A, COPY), (B, COPY_B)]);
}

#[test]
fn the_master_is_asked_once_for_a_position_with_several_copies() {
    assert_eq!(both().state.unwrap().tracked(MASTER), [Track::Position(PositionId(100))]);
}

#[test]
fn a_slave_added_later_does_not_open_what_was_already_running() {
    let mut w = one();
    w.copied(100, 0.5);
    w.terminals.insert(B, Snapshot { valid: true, trading_allowed: true, balance: 100_000, ..Default::default() });
    let mut actions = w.restart(config(vec![slave(A), slave(B)]));
    actions.extend(w.run(10_000));
    assert_eq!(sends(&actions), []);
}

#[test]
fn the_user_ends_only_the_copy_of_that_account() {
    let mut w = both();
    w.terminal(A).positions.clear();
    w.run(500);
    w.input(Input::Finish { trade: trade_id(A, 100) });
    assert_eq!((w.trade_in(A, 100).state, w.trade_in(B, 100).state), (TradeState::Closed, TradeState::Open));
}
