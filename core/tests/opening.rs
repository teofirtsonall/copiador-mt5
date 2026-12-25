//! Qué operaciones se copian, en qué cuentas y con qué volumen.

mod common;
use common::*;
use copier_core::*;

fn two() -> World {
    World::ready(config(vec![slave(A), slave(B)]))
}

fn one() -> World {
    World::ready(config(vec![slave(A)]))
}

fn with_lot(lot: LotMode) -> World {
    World::ready(config(vec![SlaveConfig { lot, ..slave(A) }]))
}

#[test]
fn a_new_trade_goes_to_every_slave_with_its_stops() {
    let mut w = two();
    let sent = openings(&w.master_opens(100, 0.5));
    assert_eq!(sent.iter().map(|s| s.0).collect::<Vec<_>>(), [A, B]);
    assert_ne!(sent[0].1, sent[1].1);
    for (_, magic, open) in sent {
        assert!(magic.0 > 0 && magic.0 <= i64::MAX as u64);
        assert_eq!((open.volume, open.sl, open.tp), (lots(0.5), price(3590.0), price(3620.0)));
        assert_eq!((open.reference, open.max_deviation), (price(3600.0), price(0.3)));
        assert_eq!(open.expires_at, w.now + 2_000);
    }
}

#[test]
fn everything_is_saved_before_anything_is_sent() {
    let actions = two().master_opens(100, 0.5);
    let [Action::Save(a), Action::Save(b), Action::Send { order: to_a, .. }, Action::Send { order: to_b, .. }] =
        actions.as_slice()
    else {
        panic!("{actions:?}")
    };
    for (trade, order) in [(a, to_a), (b, to_b)] {
        assert_eq!(trade.state, TradeState::Sent);
        assert_eq!(trade.copy.as_ref().unwrap().magic, order.magic);
    }
}

#[test]
fn of_several_simultaneous_trades_only_the_oldest_is_copied() {
    let mut w = two();
    for (id, age) in [(102, 0), (101, 10), (100, 0)] {
        let mut p = w.position(id, 0.1);
        p.opened_at -= age;
        w.terminal(MASTER).positions.push(p);
    }
    let actions = w.snap(MASTER);
    assert_eq!(openings(&actions).iter().map(|s| s.0).collect::<Vec<_>>(), [A, B]);
    assert_eq!(w.trade(101).state, TradeState::Sent);
    // Cada seguidora admite una sola posición: un aviso por operación, no por cuenta.
    let busy = |id| (id, vec![A, B], Reason::SlaveNotFree);
    assert_eq!(skipped(&actions), [busy(100), busy(102)]);
}

#[test]
fn what_a_busy_slave_missed_is_not_opened_when_it_becomes_free() {
    let mut w = two();
    let manual = w.position(900, 1.0);
    w.terminal(A).positions.push(manual);
    w.snap(A);
    w.master_opens(100, 0.5);
    w.close(A, PositionId(900));
    assert_eq!(sends(&w.run(3_000)), []);
    assert_eq!(w.trade_in(A, 100).state, TradeState::Discarded);
}

#[test]
fn each_slave_can_fail_for_its_own_reason() {
    let mut w = World::ready(config(vec![SlaveConfig { lot: LotMode::Multiplier(UNIT / 10), ..slave(A) }, slave(B)]));
    let actions = w.master_opens(100, 0.05);
    assert_eq!(opening(&actions).0, B);
    assert_eq!(skipped(&actions), [(100, vec![A], Reason::BelowMinimum)]);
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
        assert_eq!(sends(&actions).len(), if expected.is_none() { 2 } else { 0 }, "{offset}");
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
        let actions = w.master_opens(100, 0.5);
        assert_eq!(opening(&actions).0, B, "{name}");
        assert_eq!(skipped(&actions), [(100, vec![A], Reason::SlaveNotFree)], "{name}");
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
    assert_eq!(skipped(&w.snap(MASTER)), [(100, vec![], Reason::SymbolNotConfigured)]); // un solo aviso para todas

    let cases = [
        (SymbolSpec { contract_size: 10, ..spec() }, Reason::ContractSize),
        (SymbolSpec { ioc: false, ..spec() }, Reason::FillingMode),
    ];
    for (spec, reason) in cases {
        let mut w = one();
        w.specs(A, spec);
        assert_eq!(not_copied(&w.master_opens(100, 0.5)), [(100, reason)]);
    }
    let mut w = one();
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
    w.specs(B, SymbolSpec { fok: true, ..spec() });
    let fillings: Vec<Filling> = openings(&w.master_opens(100, 0.5)).into_iter().map(|o| o.2.filling).collect();
    assert_eq!(fillings, [Filling::ImmediateOrCancel, Filling::FillOrKill]);
}

/// La foto se hizo hace `delay` milisegundos.
fn delayed(delay: u64) -> (World, Vec<Action>) {
    let mut w = one();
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

// --- Cambios en marcha ---

#[test]
fn a_paused_slave_is_skipped_and_the_others_copy() {
    let mut w = two();
    assert_eq!(w.pause(Some(A), true), []);
    let actions = w.master_opens(100, 0.5);
    assert_eq!(opening(&actions).0, B);
    assert_eq!(skipped(&actions), [(100, vec![A], Reason::Paused)]);
    assert_eq!(w.trade_in(A, 100).state, TradeState::Discarded);
}

#[test]
fn a_general_pause_records_paused_in_every_slave() {
    let mut w = two();
    // La pausa se mira antes que la cuenta: dice por qué no se habría copiado de todos modos.
    let manual = w.position(900, 1.0);
    w.terminal(A).positions.push(manual);
    w.snap(A);
    w.pause(None, true);
    let actions = w.master_opens(100, 0.5);
    assert_eq!(sends(&actions), []);
    assert_eq!(skipped(&actions), [(100, vec![A, B], Reason::Paused)]);
    for account in [A, B] {
        let trade = w.trade_in(account, 100);
        assert_eq!((trade.state, trade.reason), (TradeState::Discarded, Some(Reason::Paused)));
    }
    // Un símbolo que no se copia lo dice también en pausa.
    let mut p = w.position(101, 0.5);
    p.symbol = "EURUSD".into();
    w.terminal(MASTER).positions.push(p);
    assert_eq!(skipped(&w.snap(MASTER)), [(101, vec![], Reason::SymbolNotConfigured)]);
}

#[test]
fn what_opened_during_a_pause_is_never_copied_after_it() {
    for account in [None, Some(A)] {
        let mut w = one();
        w.pause(account, true);
        w.master_opens(100, 0.5);
        w.pause(account, false);
        assert_eq!(sends(&w.run(3_000)), []);
        let mut actions = w.restart(w.config.clone());
        actions.extend(w.run(10_000));
        assert_eq!(sends(&actions), []);
        assert_eq!(w.trade(100).reason, Some(Reason::Paused));
        // Lo siguiente sí.
        assert_eq!(opening(&w.master_opens(101, 0.5)).0, A);
    }
}

/// Una foto de la maestra con la hora que manda el EA: la del último precio, en segundos enteros.
fn photo(w: &mut World, taken_at: u64, last_price: u64) -> Vec<Action> {
    let server_time = (BROKER + last_price as i64) / 1_000 * 1_000;
    let t = w.terminal(MASTER);
    t.seq += 1;
    let snapshot = Snapshot { taken_at, server_time, ..t.clone() };
    w.input(Input::Snapshot { account: MASTER, snapshot })
}

fn opens_at(w: &mut World, id: u64, at: u64) {
    let p = Position { opened_at: BROKER + at as i64, ..w.position(id, 0.5) };
    w.terminal(MASTER).positions.push(p);
}

/// Con las dos en pausa, o solo una, desde hace un segundo.
fn paused(account: Option<AccountId>) -> World {
    let mut w = two();
    w.pause(account, true);
    w.run(1_000);
    w
}

#[test]
fn a_trade_opened_during_a_pause_and_seen_after_it_is_not_copied() {
    for account in [None, Some(A)] {
        // Se abre a los 100 ms. Cuándo se reanuda, cuándo se hace la foto y de cuándo es el último precio.
        for (resumed, taken, price) in [(105, 110, 110), (105, 100, 100), (150, 600, 600), (900, 1_000, 1_000), (105, 200, -700)] {
            let mut w = paused(account);
            let start = w.now;
            opens_at(&mut w, 100, start + 100);
            w.now = start + resumed;
            w.pause(account, false);
            w.now = start + resumed.max(taken) + 5;
            let actions = photo(&mut w, start + taken, start.saturating_add_signed(price));
            let skips = if account.is_none() { vec![A, B] } else { vec![A] };
            let copies = if account.is_none() { vec![] } else { vec![B] };
            let case = format!("{account:?} {resumed} {taken} {price}");
            assert_eq!(skipped(&actions), [(100, skips, Reason::Paused)], "{case}");
            assert_eq!(openings(&actions).iter().map(|o| o.0).collect::<Vec<_>>(), copies, "{case}");
        }
    }
}

#[test]
fn copying_resumes_after_the_first_photo() {
    for account in [None, Some(A)] {
        for price in [600, -400] {
            let mut w = paused(account);
            let start = w.now;
            w.now = start + 100;
            w.pause(account, false);
            // Hecha antes de reanudar: aún puede faltar en ella algo abierto en pausa.
            w.now = start + 110;
            photo(&mut w, start + 90, start);
            opens_at(&mut w, 100, start + 95);
            w.now = start + 500;
            let actions = photo(&mut w, start + 500, start);
            assert_eq!(skipped(&actions)[0].2, Reason::Paused);
            w.terminal(MASTER).positions.clear();
            if account.is_some() {
                w = paused(account); // la otra seguidora ya está ocupada: se repite sin nada abierto
                w.pause(account, false);
                let now = w.now;
                w.now += 500;
                photo(&mut w, now + 500, now);
            }
            let start = w.now - 500;
            opens_at(&mut w, 101, start + 510);
            w.now = start + 600;
            let actions = photo(&mut w, start + 600, start.saturating_add_signed(price));
            assert_eq!(openings(&actions).iter().map(|o| o.0).collect::<Vec<_>>(), [A, B], "{account:?} {price}");
        }
    }
}

/// Una foto cada 100 ms en todas las cuentas, hasta `until`. Los precios van `ahead` por delante.
fn photos_until(w: &mut World, until: u64, ahead: u64) -> Vec<Action> {
    let mut actions = Vec::new();
    while w.now < until {
        w.now += 100;
        [A, B].into_iter().for_each(|account| _ = w.snap(account));
        actions.extend(photo(w, w.now, w.now + ahead));
    }
    actions
}

#[test]
fn a_trade_opened_during_a_pause_that_reaches_the_terminal_late_is_not_copied() {
    // Abierta al empezar, por ejemplo desde el móvil. Cuándo se reanuda, cuándo aparece y si se copia: la
    // primera es el caso aceptado, en el que la hora del bróker no basta para saberlo.
    let cases = [(300, 700, true), (900, 1_300, false), (1_200, 1_700, false), (1_500, 2_000, false), (2_000, 2_500, false), (2_400, 2_900, false)];
    for account in [None, Some(A)] {
        for (resumed, appears, copied) in cases {
            let mut w = paused(account);
            let start = w.now;
            photos_until(&mut w, start + resumed, 0);
            w.pause(account, false);
            assert_eq!(photos_until(&mut w, start + appears - 100, 0), []); // en estas no sale
            opens_at(&mut w, 100, start);
            let actions = photos_until(&mut w, start + appears, 0);
            let copies = if copied { vec![A, B] } else if account.is_none() { vec![] } else { vec![B] };
            let case = format!("{account:?} {resumed} {appears}");
            assert_eq!(openings(&actions).iter().map(|o| o.0).collect::<Vec<_>>(), copies, "{case}");
            let reasons: Vec<_> = not_copied(&actions).into_iter().map(|n| n.1).collect();
            assert_eq!(reasons, if copied { vec![] } else { vec![Reason::Paused] }, "{case}");
        }
    }
}

#[test]
fn what_opens_after_resuming_is_copied_soon_or_much_later() {
    // También con la hora del bróker adelantada: solo podría confundir con la pausa lo de los primeros segundos.
    for (after, ahead) in [(150, 0), (900, 0), (3_100, 1_500), (60_000, 0), (60_000, 1_500), (3_600_000, 0)] {
        for account in [None, Some(A)] {
            let mut w = paused(account);
            w.pause(account, false);
            let opened = w.now + after;
            photos_until(&mut w, opened - 50, ahead);
            opens_at(&mut w, 100, opened);
            w.now = opened + 100;
            let actions = photo(&mut w, opened + 100, opened + 100 + ahead);
            assert_eq!(openings(&actions).iter().map(|o| o.0).collect::<Vec<_>>(), [A, B], "{account:?} {after} {ahead}");
        }
    }
}

#[test]
fn a_photo_that_arrives_too_late_to_be_used_does_not_end_the_wait() {
    let mut w = paused(None);
    let start = w.now;
    opens_at(&mut w, 100, start + 50);
    w.now = start + 100;
    w.pause(None, false);
    // Válida y hecha después de reanudar, pero llega a los 3 s: nadie mira sus posiciones.
    w.run_only(3_200, &[A, B]);
    assert_eq!(not_copied(&photo(&mut w, start + 200, start + 200)), []);
    let actions = photo(&mut w, start + 1_500, start + 1_500);
    assert_eq!((not_copied(&actions), sends(&actions)), (vec![(100, Reason::Paused)], vec![]));
}

#[test]
fn ending_one_of_two_pauses_does_not_resume() {
    let mut w = one();
    w.pause(None, true);
    w.pause(Some(A), true);
    w.pause(None, false);
    assert_eq!(not_copied(&w.master_opens(100, 0.5)), [(100, Reason::Paused)]);
}

#[test]
fn a_new_lot_only_affects_the_next_trades() {
    let mut w = one();
    w.copied(100, 1.0);
    let actions = w.configure(|c| c.slaves[0].lot = LotMode::Multiplier(UNIT / 10));
    assert_eq!(actions, []);
    assert_eq!(sends(&w.run(2_000)), []);
    // El cierre parcial, sobre el volumen con el que se abrió la copia.
    w.terminal(MASTER).positions[0].volume = lots(0.5);
    assert_eq!(changes(&w.snap(MASTER)), [Command::Reduce { position: COPY, remaining: lots(0.5) }]);
    w.close(A, COPY);
    w.snap(A);
    assert_eq!(opening(&w.master_opens(101, 1.0)).2.volume, lots(0.1));
}

#[test]
fn a_new_symbol_is_copied_without_restarting() {
    let mut w = one();
    let euro = |w: &World, id| Position { symbol: "EURUSD".into(), ..w.position(id, 0.5) };
    let before = euro(&w, 100);
    w.terminal(MASTER).positions.push(before);
    assert_eq!(not_copied(&w.snap(MASTER)), [(100, Reason::SymbolNotConfigured)]);
    w.configure(|c| {
        c.symbols.insert("EURUSD".into(), price(0.001));
        c.slaves[0].symbols.insert("EURUSD".into(), "EURUSD.a".into());
    });
    w.input(Input::Symbols { account: MASTER, specs: [(GOLD.into(), spec()), ("EURUSD".into(), spec())].into() });
    w.input(Input::Symbols { account: A, specs: [(GOLD.into(), spec()), ("EURUSD.a".into(), spec())].into() });
    assert_eq!(sends(&w.run(1_000)), []); // la de antes no se copia
    let after = euro(&w, 101);
    w.terminal(MASTER).positions.push(after);
    let open = opening(&w.snap(MASTER)).2;
    assert_eq!((open.symbol.as_str(), open.max_deviation), ("EURUSD.a", price(0.001)));
}

#[test]
fn a_configuration_with_other_accounts_changes_nothing() {
    let c = AccountId(23);
    let half = |account| SlaveConfig { lot: LotMode::Multiplier(UNIT / 2), ..slave(account) };
    let others = [
        config(vec![half(A)]),
        config(vec![half(A), half(c)]),
        config(vec![half(A), half(B), half(c)]),
        config(vec![half(B), half(A)]),
        config(vec![]),
        Config { master: c, ..config(vec![half(A), half(B)]) },
        Config { master: A, ..config(vec![half(MASTER), half(B)]) },
    ];
    for other in others {
        let mut w = two();
        let config = Config { paused: true, symbols: Default::default(), ..other };
        assert_eq!(w.input(Input::Configure { config: config.clone() }), []);
        let sent = openings(&w.master_opens(100, 0.5));
        let sent: Vec<_> = sent.into_iter().map(|(account, _, open)| (account, open.volume)).collect();
        assert_eq!(sent, [(A, lots(0.5)), (B, lots(0.5))], "{config:?}");
    }
}
