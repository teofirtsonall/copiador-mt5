//! Qué operaciones se copian, a qué cuenta y con qué volumen.

mod common;
use common::*;
use copier_core::*;

fn two() -> World {
    World::ready(config(vec![slave(A), slave(B)]))
}

fn with_lot(lot: LotMode) -> World {
    World::ready(config(vec![SlaveConfig { lot, ..slave(A) }]))
}

#[test]
fn a_new_trade_goes_to_one_slave_with_its_stops() {
    let mut w = two();
    let actions = w.master_opens(100, 0.5);
    let (account, magic, open) = opening(&actions);
    assert_eq!(account, A);
    assert!(magic.0 > 0 && magic.0 <= i64::MAX as u64);
    assert_eq!((open.volume, open.sl, open.tp), (lots(0.5), price(3590.0), price(3620.0)));
    assert_eq!((open.reference, open.max_deviation), (price(3600.0), price(0.3)));
    assert_eq!(open.expires_at, w.now + 2_000);
}

#[test]
fn it_is_saved_before_it_is_sent() {
    let actions = two().master_opens(100, 0.5);
    let [Action::Save(trade), Action::Send { order, .. }] = actions.as_slice() else { panic!("{actions:?}") };
    assert_eq!(trade.state, TradeState::Sent);
    assert_eq!(trade.copy.as_ref().unwrap().magic, order.magic);
}

#[test]
fn simultaneous_trades_are_spread_and_the_one_left_over_is_discarded() {
    let mut w = two();
    for (id, age) in [(102, 0), (101, 10), (100, 0)] {
        let mut p = w.position(id, 0.1);
        p.opened_at -= age;
        w.terminal(MASTER).positions.push(p);
    }
    let actions = w.snap(MASTER);
    let sent = sends(&actions);
    assert_eq!(sent.iter().map(|s| s.0).collect::<Vec<_>>(), [A, B]);
    assert_ne!(sent[0].1.magic, sent[1].1.magic);
    // Primero la más antigua (101) y después por identificador (100).
    assert_eq!(not_copied(&actions), [(102, Reason::NoFreeSlave)]);
}

#[test]
fn a_trade_is_handled_only_once() {
    let mut w = two();
    w.master_opens(100, 0.5);
    assert_eq!(sends(&w.run(1_500)), []);
}

#[test]
fn what_was_open_before_connecting_is_ignored() {
    let mut w = World::cold(config(vec![slave(A)]));
    let old = w.position(100, 0.5);
    w.terminal(MASTER).positions.push(old);
    let actions = w.run(8_000);
    assert_eq!(sends(&actions), []);
    assert_eq!(not_copied(&actions), [(100, Reason::Settling)]);
}

#[test]
fn settling_does_not_end_without_a_new_price() {
    let mut w = World::cold(config(vec![slave(A)]));
    let frozen = w.broker_time();
    for _ in 0..20 {
        w.now += 500;
        let now = w.now;
        let t = w.terminal(MASTER);
        t.seq += 1;
        t.taken_at = now;
        t.server_time = frozen;
        let snapshot = t.clone();
        w.input(Input::Snapshot { account: MASTER, snapshot });
        w.snap(A);
    }
    assert_eq!(not_copied(&w.master_opens(100, 0.5)), [(100, Reason::Settling)]);
}

#[test]
fn an_invalid_snapshot_starts_settling_again() {
    let mut w = two();
    w.terminal(MASTER).valid = false;
    w.snap(MASTER);
    w.terminal(MASTER).valid = true;
    w.run(500);
    assert_eq!(not_copied(&w.master_opens(100, 0.5)), [(100, Reason::Settling)]);
}

#[test]
fn a_trade_that_appears_after_a_gap_is_ignored() {
    let mut w = two();
    w.run_only(2_000, &[A, B]);
    let actions = w.master_opens(100, 0.5); // 2,1 s desde la foto anterior
    assert_eq!(not_copied(&actions), [(100, Reason::Gap)]);
}

#[test]
fn trades_with_an_old_or_impossible_time_are_ignored() {
    for (offset, expected) in [(-3_001, Some(Reason::Late)), (-3_000, None), (2_000, None), (2_001, Some(Reason::StaleClock))] {
        let mut w = two();
        let mut p = w.position(100, 0.5);
        p.opened_at += offset;
        w.terminal(MASTER).positions.push(p);
        let actions = w.snap(MASTER);
        assert_eq!(not_copied(&actions).first().map(|n| n.1), expected, "{offset}");
        assert_eq!(sends(&actions).len(), usize::from(expected.is_none()), "{offset}");
    }
}

#[test]
fn repeated_or_out_of_order_snapshots_do_nothing() {
    let mut w = two();
    let old = w.terminal(MASTER).clone();
    w.master_opens(100, 0.5);
    for seq in [old.seq, old.seq + 1] {
        let mut late = w.position(200, 0.5);
        late.opened_at = w.broker_time();
        let snapshot = Snapshot { seq, positions: vec![late], server_time: w.broker_time(), taken_at: w.now, ..old.clone() };
        assert_eq!(w.input(Input::Snapshot { account: MASTER, snapshot }), []);
    }
}

#[test]
fn a_busy_or_unavailable_slave_is_skipped() {
    type Change = fn(&mut World);
    let cases: [(&str, Change); 7] = [
        ("posición manual", |w| {
            let p = w.position(900, 1.0);
            w.terminal(A).positions.push(p);
            w.snap(A);
        }),
        ("orden pendiente", |w| {
            w.terminal(A).pending_orders = 1;
            w.snap(A);
        }),
        ("petición sin resultado", |w| {
            w.terminal(A).in_flight = vec![Magic(5)];
            w.snap(A);
        }),
        ("trading apagado", |w| {
            w.terminal(A).trading_allowed = false;
            w.snap(A);
        }),
        ("foto no válida", |w| {
            w.terminal(A).valid = false;
            w.snap(A);
        }),
        ("desconectada", |w| {
            w.input(Input::Disconnected { account: A });
        }),
        ("sin fotos", |w| {
            w.run_only(3_500, &[MASTER, B]);
        }),
    ];
    for (name, change) in cases {
        let mut w = two();
        change(&mut w);
        assert_eq!(opening(&w.master_opens(100, 0.5)).0, B, "{name}");
    }
}

#[test]
fn a_slave_that_just_connected_waits_until_it_settles() {
    let mut w = two();
    w.input(Input::Disconnected { account: A });
    w.terminal(A).seq = 0;
    w.connect(A);
    w.run(4_000);
    assert_eq!(opening(&w.master_opens(100, 0.5)).0, B);
}

#[test]
fn volume_follows_the_mode_of_each_account() {
    let half = LotMode::Multiplier(UNIT / 2);
    // 0,29 × 0,5 = 0,145 baja a 0,14; 0,29 no debe perder un paso por decimales.
    for (lot, master, expected) in [(LotMode::Same, 0.29, 0.29), (half, 0.29, 0.14), (half, 1.0, 0.5)] {
        assert_eq!(opening(&with_lot(lot).master_opens(100, master)).2.volume, lots(expected));
    }
    let mut w = with_lot(LotMode::Proportional);
    w.terminal(A).balance = 33_333; // un tercio de la maestra
    w.snap(A);
    assert_eq!(opening(&w.master_opens(100, 1.0)).2.volume, lots(0.33));
}

#[test]
fn a_volume_outside_the_broker_limits_is_discarded() {
    let tenth = LotMode::Multiplier(UNIT / 10);
    assert_eq!(not_copied(&with_lot(tenth).master_opens(100, 0.05)), [(100, Reason::BelowMinimum)]);
    assert_eq!(not_copied(&with_lot(LotMode::Same).master_opens(100, 50.01)), [(100, Reason::AboveMaximum)]);
}

#[test]
fn symbols_must_be_configured_known_and_equivalent() {
    let mut w = two();
    let mut p = w.position(100, 0.5);
    p.symbol = "EURUSD".into();
    w.terminal(MASTER).positions.push(p);
    assert_eq!(not_copied(&w.snap(MASTER)), [(100, Reason::SymbolNotConfigured)]);

    let cases = [
        (SymbolSpec { contract_size: 10, ..spec() }, Reason::ContractSize),
        (SymbolSpec { ioc: false, ..spec() }, Reason::FillingMode),
    ];
    for (spec, reason) in cases {
        let mut w = two();
        w.specs(A, spec);
        assert_eq!(not_copied(&w.master_opens(100, 0.5)), [(100, reason)]);
    }
    let mut w = two();
    w.input(Input::Symbols { account: A, specs: Default::default() });
    assert_eq!(not_copied(&w.master_opens(100, 0.5)), [(100, Reason::MissingSpec)]);
}

#[test]
fn the_symbol_can_have_another_name_in_the_slave() {
    let symbols = [(GOLD.to_string(), "XAUUSD.a".to_string())].into();
    let mut w = World::ready(config(vec![SlaveConfig { symbols, ..slave(A) }]));
    w.input(Input::Symbols { account: A, specs: [("XAUUSD.a".to_string(), spec())].into() });
    assert_eq!(opening(&w.master_opens(100, 0.5)).2.symbol, "XAUUSD.a");
}

#[test]
fn fill_or_kill_is_preferred() {
    let mut w = two();
    assert_eq!(opening(&w.master_opens(100, 0.5)).2.filling, Filling::ImmediateOrCancel);
    w.specs(B, SymbolSpec { fok: true, ..spec() });
    assert_eq!(opening(&w.master_opens(101, 0.5)).2.filling, Filling::FillOrKill);
}

/// La foto se hizo hace `delay` milisegundos.
fn delayed(delay: u64) -> (World, Vec<Action>) {
    let mut w = two();
    let p = w.position(100, 0.5);
    let (taken_at, server_time) = (w.now, w.broker_time());
    w.now += delay;
    let t = w.terminal(MASTER);
    t.seq += 1;
    let snapshot = Snapshot { taken_at, server_time, positions: vec![p], ..t.clone() };
    w.snap(A);
    let actions = w.input(Input::Snapshot { account: MASTER, snapshot });
    (w, actions)
}

#[test]
fn an_order_expires_two_seconds_after_the_snapshot_was_taken() {
    let (w, actions) = delayed(1_900);
    assert_eq!(opening(&actions).2.expires_at, w.now + 100);
    assert_eq!(not_copied(&delayed(2_000).1), [(100, Reason::Late)]);
}
