//! Lo que ve el panel, a partir de la última foto de cada cuenta y de las operaciones.

use std::collections::{BTreeMap, BTreeSet};

use copier_core::{AccountId, LotMode, PositionId, Price, StopField, Trade, TradeId, TradeState, UNIT};

use crate::config::Settings;
use crate::panel::{AccountState, CopyState, CopyStatus, Lot, NoticeState, PanelState, PositionState, SymbolState};
use crate::protocol::{Id, Position, Role, Snapshot, Symbol};

/// Lo último que se supo de una cuenta. Se conserva aunque se desconecte.
#[derive(Default)]
pub struct Account {
    pub up: bool,
    pub down_since: Option<i64>,
    /// De la última foto válida.
    pub balance: Option<f64>,
    pub positions: Vec<Position>,
    pub trade_problem: String,
    /// `None` hasta que los manda.
    pub symbols: Option<Vec<Symbol>>,
}

impl Account {
    /// Una foto no válida puede traer la lista vacía: solo dice por qué no se puede operar.
    pub fn see(&mut self, snapshot: &Snapshot) {
        self.trade_problem.clone_from(&snapshot.trade_problem);
        if snapshot.valid {
            self.balance = Some(snapshot.balance);
            self.positions.clone_from(&snapshot.positions);
        }
    }
}

/// `results` da la hora del bróker de cada cuenta y si se recuperó lo suyo, y `stored`, cuántas veces se han guardado.
pub fn state<'a>(
    settings: &Settings,
    accounts: &BTreeMap<AccountId, Account>,
    trades: impl Iterator<Item = &'a Trade>,
    results: impl Fn(AccountId) -> (Option<i64>, bool),
    stored: u64,
    notices: impl Iterator<Item = (i64, String)>,
    at: i64,
) -> PanelState {
    let unknown = Account::default();
    let rules = &settings.rules;
    let account = |account: AccountId, role: Role, lot: Option<Lot>, paused: bool| {
        let seen = accounts.get(&account).unwrap_or(&unknown);
        let (offset, recovered) = results(account);
        let position = |p: &Position| PositionState {
            id: p.id,
            symbol: p.symbol.clone(),
            side: p.side,
            volume: p.volume,
            price: p.price,
            current: p.current,
            sl: p.sl,
            tp: p.tp,
            profit: p.profit,
            opened_at: offset.map(|offset| p.opened_at - offset),
        };
        AccountState {
            account: account.into(),
            name: settings.names.get(&account).cloned().unwrap_or_default(),
            role,
            up: seen.up,
            down_since: seen.down_since,
            recovered,
            balance: seen.balance,
            trade_problem: seen.trade_problem.clone(),
            paused,
            lot,
            positions: seen.positions.iter().map(position).collect(),
        }
    };
    let slaves = rules.slaves.iter().map(|s| account(s.account, Role::Slave, Some(lot(s.lot)), s.paused));
    PanelState {
        at,
        paused: rules.paused,
        pause_unsaved: false, // lo pone el motor
        results: stored,
        master_order: None, // también
        accounts: std::iter::once(account(rules.master, Role::Master, None, false)).chain(slaves).collect(),
        copies: copies(settings, accounts, trades),
        symbols: symbols(settings, accounts),
        notices: notices.map(|(at, text)| NoticeState { at, text }).collect(),
    }
}

fn lot(mode: LotMode) -> Lot {
    match mode {
        LotMode::Same => Lot::Same,
        LotMode::Multiplier(factor) => Lot::Multiplier { factor: factor as f64 / UNIT as f64 },
        LotMode::Proportional => Lot::Proportional,
    }
}

/// Una por seguidora para cada posición abierta de la maestra, y las copias sin terminar de las que ya no están.
fn copies<'a>(
    settings: &Settings,
    accounts: &BTreeMap<AccountId, Account>,
    trades: impl Iterator<Item = &'a Trade>,
) -> Vec<CopyState> {
    let positions = |account: AccountId| accounts.get(&account).map_or(&[][..], |a| &a.positions);
    let copy_of = |trade: &Trade| {
        let copy = trade.copy.as_ref()?;
        positions(copy.slave).iter().find(|p| p.magic.0 == copy.magic.0)
    };
    let master = settings.rules.master;
    let in_master = |id: TradeId| id.master == master && positions(master).iter().any(|p| p.id.0 == id.position.0);
    // Una copia que aparece cuando su operación ya había terminado también cuenta: se está cerrando.
    let mut wanted: BTreeMap<TradeId, &Trade> = trades
        .filter(|t| !t.state.is_final() || in_master(t.id) || copy_of(t).is_some())
        .map(|t| (t.id, t))
        .collect();

    let describe = |id: PositionId, account: AccountId, trade: Option<&Trade>, source: Option<&Position>| {
        let slave_up = accounts.get(&account).is_some_and(|a| a.up);
        CopyState {
            master: Id(id.0),
            account: account.into(),
            status: trade.map_or(CopyStatus::NotCopied, |t| status(t, source, copy_of(t), slave_up)),
            // La de una copia tardía solo se sabe por la foto.
            position: trade.and_then(|t| t.copy.as_ref()?.position.map(|p| Id(p.0)).or(copy_of(t).map(|p| p.id))),
            reason: trade.and_then(|t| t.reason).map(|r| format!("{r:?}")),
        }
    };
    let mut copies = Vec::new();
    for source in positions(master) {
        let position = PositionId(source.id.0);
        let common = wanted.remove(&TradeId { master, position, slave: None });
        for slave in &settings.rules.slaves {
            let trade = wanted.remove(&TradeId { master, position, slave: Some(slave.account) }).or(common);
            copies.push(describe(position, slave.account, trade, Some(source)));
        }
    }
    let alive = wanted.into_values().filter(|t| !t.state.is_final() || copy_of(t).is_some());
    copies.extend(alive.filter_map(|t| Some(describe(t.id.position, t.id.slave?, Some(t), None))));
    copies
}

/// `master` y `copy` son las dos posiciones en la última foto de su cuenta.
pub fn status(trade: &Trade, master: Option<&Position>, copy: Option<&Position>, slave_up: bool) -> CopyStatus {
    let closing = if slave_up { CopyStatus::Closing } else { CopyStatus::ClosesOnReturn };
    let Some(data) = &trade.copy else { return CopyStatus::NotCopied };
    match trade.state {
        TradeState::Sent | TradeState::Unknown => return CopyStatus::Unconfirmed,
        TradeState::Closing => return closing,
        TradeState::Open => {}
        _ if copy.is_some() => return closing,
        _ => return CopyStatus::NotCopied,
    }
    if data.missing_in_master.since.is_some() {
        return CopyStatus::Unconfirmed; // la maestra ya no la muestra, y su historial no confirma el cierre
    }
    // Si difiere, y si el copiador aún tiene que cambiarlo. Lo aplicado se decide como en las reglas.
    let compare = |field: &StopField, wanted: Option<f64>, actual: Option<f64>| {
        let (wanted, actual) = (wanted.map_or(field.seen, Price::new), actual.map(Price::new));
        if let Some(change) = field.change {
            let applied = change.target == wanted && actual.is_some_and(|a| field.applied(a, data.stops.done));
            return (!applied, !applied);
        }
        let rounded = field.seen == wanted && actual.is_some() && field.rounded == actual;
        let differs = actual != Some(wanted) && !rounded;
        (differs, differs && field.seen != wanted)
    };
    let (sl_differs, sl_pending) = compare(&data.sl, master.map(|p| p.sl), copy.map(|p| p.sl));
    let (tp_differs, tp_pending) = compare(&data.tp, master.map(|p| p.tp), copy.map(|p| p.tp));
    let pending = sl_pending || tp_pending;
    if pending && !slave_up {
        CopyStatus::MovesOnReturn
    } else if copy.is_none() {
        CopyStatus::Unconfirmed // no se dice que está igual sin haberla visto
    } else if pending {
        CopyStatus::Changing
    } else if sl_differs {
        CopyStatus::SlDiffers
    } else if tp_differs {
        CopyStatus::TpDiffers
    } else {
        CopyStatus::Same
    }
}

/// Los configurados y los de las posiciones abiertas que no lo están, con el nombre de su cuenta.
fn symbols(settings: &Settings, accounts: &BTreeMap<AccountId, Account>) -> Vec<SymbolState> {
    let rules = &settings.rules;
    let order: Vec<AccountId> = std::iter::once(rules.master).chain(rules.slaves.iter().map(|s| s.account)).collect();
    let find = |account: AccountId, name: &str| accounts.get(&account)?.symbols.as_ref()?.iter().find(|s| s.name == name);
    let describe = |name: &str, max_deviation: Option<Price>, spec: Option<&Symbol>| SymbolState {
        name: name.into(),
        configured: max_deviation.is_some(),
        max_deviation: max_deviation.map(|p| p.0 as f64 / UNIT as f64),
        digits: spec.map(|s| s.digits).filter(|d| *d <= 8),
        tick_size: spec.map(|s| s.tick_size).filter(|v| v.is_finite() && *v > 0.0),
        tick_value: spec.map(|s| s.tick_value).filter(|v| v.is_finite() && *v > 0.0),
        aliases: BTreeMap::new(),
        missing_in: Vec::new(),
    };
    let mut symbols: Vec<SymbolState> = Vec::new();
    for (name, max_deviation) in &rules.symbols {
        let spec = order.iter().find_map(|a| find(*a, settings.symbol_in(*a, name)));
        let missing = |a: &&AccountId| {
            accounts.get(a).is_some_and(|x| x.symbols.is_some()) && find(**a, settings.symbol_in(**a, name)).is_none()
        };
        let alias = |s: &copier_core::SlaveConfig| Some((s.account.0.to_string(), s.symbols.get(name)?.clone()));
        symbols.push(SymbolState {
            aliases: rules.slaves.iter().filter_map(alias).collect(),
            missing_in: order.iter().filter(missing).map(|a| Id(a.0)).collect(),
            ..describe(name, Some(*max_deviation), spec)
        });
    }
    for account in order {
        let listed = settings.symbols_of(account);
        let open: BTreeSet<&String> = accounts.get(&account).into_iter().flat_map(|a| &a.positions).map(|p| &p.symbol).collect();
        for name in open {
            if !listed.contains(name) && !symbols.iter().any(|s| s.name == *name) {
                symbols.push(describe(name, None, find(account, name)));
            }
        }
    }
    symbols
}

#[cfg(test)]
mod tests {
    use copier_core::{Copy, FieldChange, Magic, Missing, Reason, Request, Side, Source, Volume};

    use super::*;
    use crate::protocol::WireSide;

    const MASTER: AccountId = AccountId(1001);
    const SLAVE: AccountId = AccountId(2001);

    /// Una copia con SL 3590 y TP 3620 en la maestra.
    fn trade(state: TradeState) -> Trade {
        let field = |seen: f64| StopField { seen: Price::new(seen), ..StopField::default() };
        Trade {
            id: TradeId { master: MASTER, position: PositionId(1), slave: Some(SLAVE) },
            state,
            reason: None,
            source: Source {
                symbol: "GOLD".into(),
                side: Side::Buy,
                volume: Volume::lots(0.5),
                price: Price::new(3600.0),
                opened_at: 0,
            },
            copy: Some(Copy {
                slave: SLAVE,
                symbol: "GOLD".into(),
                magic: Magic(99),
                requested: Volume::lots(0.5),
                created_at: 0,
                expires_at: 0,
                last_request: 1,
                confirmed: false,
                position: Some(PositionId(7)),
                price: None,
                initial: Volume::lots(0.5),
                untraced_since: None,
                master_peak: Volume::lots(0.5),
                master_closed: false,
                sl: field(3590.0),
                tp: field(3620.0),
                stops: Request::default(),
                late_until: 0,
                reduction: None,
                skipped_volume: None,
                missing_in_slave: Missing::default(),
                missing_in_master: Missing::default(),
                closing: None,
            }),
        }
    }

    fn position(id: u64, magic: u64, symbol: &str, sl: f64, tp: f64) -> Position {
        Position {
            id: Id(id),
            magic: Id(magic),
            symbol: symbol.into(),
            side: WireSide::Buy,
            volume: 0.5,
            price: 3600.0,
            sl,
            tp,
            opened_at: 0,
            current: 3600.0,
            profit: 0.0,
        }
    }

    /// La copia abierta, con un cambio de SL en curso hacia ese valor.
    fn changing(target: f64) -> Trade {
        let mut trade = trade(TradeState::Open);
        let sl = &mut trade.copy.as_mut().unwrap().sl;
        sl.seen = Price::new(target);
        sl.change = Some(FieldChange { target: Price::new(target), previous: Price::new(3590.0) });
        trade
    }

    #[test]
    fn statuses() {
        use CopyStatus::*;
        use TradeState as S;
        let open = || trade(S::Open);
        // La maestra dejó de mostrarla en una foto válida, y su historial aún no confirma el cierre.
        let mut vanished = open();
        vanished.copy.as_mut().unwrap().missing_in_master.since = Some(5);
        // El bróker redondeó: dado por aplicado, o confirmado y aún sin procesar porque la maestra no responde.
        let rounded = Some((3595.004, 3620.0));
        let mut settled = changing(3595.0);
        let sl = &mut settled.copy.as_mut().unwrap().sl;
        (sl.change, sl.rounded) = (None, Some(Price::new(3595.004)));
        let mut confirmed = changing(3595.0);
        confirmed.copy.as_mut().unwrap().stops.done = true;
        let uncopied = Trade { copy: None, reason: Some(Reason::Late), ..trade(S::Ignored) };
        let same = Some((3590.0, 3620.0));
        let moved = Some((3595.0, 3620.0));
        // Operación, SL y TP de la maestra y de la copia, si la seguidora responde, y lo esperado.
        let cases = [
            (open(), same, same, true, Same),
            (open(), same, same, false, Same),
            (changing(3595.0), moved, same, true, Changing),
            (changing(3595.0), moved, moved, true, Same), // ya se ve aplicado
            // El SL de la maestra volvió atrás con el cambio aún en vuelo.
            (changing(3595.0), same, same, true, Changing),
            (changing(3595.0), same, same, false, MovesOnReturn),
            (settled.clone(), moved, rounded, true, Same),
            (settled.clone(), moved, same, true, SlDiffers), // después lo cambió el usuario
            (settled, same, rounded, false, MovesOnReturn),  // y después se movió la maestra
            (confirmed.clone(), moved, rounded, true, Same),
            (confirmed, moved, same, true, Changing),
            (open(), same, moved, true, SlDiffers),
            (open(), same, Some((3590.0, 0.0)), true, TpDiffers),
            (open(), same, Some((3595.0, 0.0)), true, SlDiffers),
            // Desconectada: el copiador aún no procesó el valor nuevo de la maestra, o no se llegó a aplicar.
            (open(), moved, same, false, MovesOnReturn),
            (open(), Some((3590.0, 0.0)), same, false, MovesOnReturn),
            (changing(3595.0), moved, same, false, MovesOnReturn),
            (open(), moved, None, false, MovesOnReturn),
            // Desconectada: la maestra no se ha movido; lo cambió el usuario en la seguidora.
            (open(), same, moved, false, SlDiffers),
            (open(), same, Some((3590.0, 0.0)), false, TpDiffers),
            (vanished.clone(), None, same, true, Unconfirmed),
            (vanished, None, moved, false, Unconfirmed),
            // La maestra no responde y no hay foto suya: vale lo último que se supo de ella.
            (open(), None, same, true, Same),
            (trade(S::Closing), None, same, true, Closing),
            (trade(S::Closing), same, same, false, ClosesOnReturn),
            (trade(S::Closing), same, same, true, Closing), // la cerró el usuario; la maestra sigue
            // Apareció cuando ya había terminado.
            (trade(S::Rejected), same, same, true, Closing),
            (trade(S::Rejected), None, same, false, ClosesOnReturn),
            (trade(S::Sent), same, None, true, Unconfirmed),
            (trade(S::Unknown), same, None, false, Unconfirmed),
            (open(), same, None, true, Unconfirmed),
            (open(), same, None, false, Unconfirmed),
            (trade(S::Rejected), same, None, true, NotCopied),
            (trade(S::Closed), same, None, true, NotCopied),
            (uncopied, same, None, true, NotCopied),
        ];
        let mut wrong = Vec::new();
        for (number, (trade, master, copy, up, expected)) in cases.into_iter().enumerate() {
            let place = |stops: Option<(f64, f64)>| stops.map(|(sl, tp)| position(1, 0, "GOLD", sl, tp));
            let actual = status(&trade, place(master).as_ref(), place(copy).as_ref(), up);
            if actual != expected {
                wrong.push(format!("caso {number}: {actual:?} en vez de {expected:?}"));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    const CONFIG: &str = r#"
        clave_local = "k"
        divisa = "USD"
        maestra = { cuenta = 1001, servidor = "Demo" }
        simbolo = { GOLD = { desviacion_maxima = 0.3 }, EURUSD = { desviacion_maxima = 0.001 } }
        [[seguidora]]
        cuenta = 2001
        servidor = "Demo"
        lotaje = { modo = "multiplicador", factor = 0.5 }
        simbolos = { GOLD = "XAUUSD" }
        [[seguidora]]
        cuenta = 2002
        servidor = "Demo"
        lotaje = { modo = "proporcional" }
    "#;

    fn view(accounts: BTreeMap<AccountId, Account>, trades: &[Trade]) -> PanelState {
        state(&Settings::parse(CONFIG).unwrap(), &accounts, trades.iter(), |_| (Some(0), true), 0, std::iter::empty(), 0)
    }

    #[test]
    fn every_copy_is_listed_once() {
        let id = |position: u64, slave: Option<u64>| TradeId {
            master: MASTER,
            position: PositionId(position),
            slave: slave.map(AccountId),
        };
        let ignored = |id| Trade { id, copy: None, reason: Some(Reason::Settling), ..trade(TradeState::Ignored) };
        let copied = |id: TradeId, state, magic| {
            let mut trade = Trade { id, ..trade(state) };
            let copy = trade.copy.as_mut().unwrap();
            (copy.slave, copy.magic, copy.position) = (id.slave.unwrap(), Magic(magic), None);
            trade
        };
        let mut open = copied(id(2, Some(2001)), TradeState::Open, 21);
        open.copy.as_mut().unwrap().position = Some(PositionId(7));
        let trades = [
            ignored(id(1, None)), // un motivo común
            open,
            ignored(id(2, Some(2002))),
            copied(id(3, Some(2002)), TradeState::Closing, 32), // ya no está en la maestra
            copied(id(4, Some(2002)), TradeState::Rejected, 42), // apareció tarde, y las reglas no guardan cuál es
            copied(id(5, Some(2001)), TradeState::Closed, 51),  // terminada
        ];
        let account = |positions| Account { up: true, positions, ..Account::default() };
        let accounts = BTreeMap::from([
            (MASTER, account([1, 2, 6].map(|id| position(id, 0, "GOLD", 3590.0, 3620.0)).into())),
            (SLAVE, account(vec![position(7, 21, "XAUUSD", 3590.0, 3620.0), position(8, 0, "XAUUSD", 0.0, 0.0)])),
            (AccountId(2002), account(vec![position(9, 42, "GOLD", 0.0, 0.0)])),
        ]);
        let state = view(accounts, &trades);
        let position = |c: &CopyState| c.position.map(|p| p.0);
        let copies: Vec<_> =
            state.copies.iter().map(|c| (c.master.0, c.account.0, c.status, position(c), c.reason.as_deref())).collect();
        use CopyStatus::*;
        let expected = [
            (1, 2001, NotCopied, None, Some("Settling")),
            (1, 2002, NotCopied, None, Some("Settling")),
            (2, 2001, Same, Some(7), None),
            (2, 2002, NotCopied, None, Some("Settling")),
            (6, 2001, NotCopied, None, None), // aún sin decidir
            (6, 2002, NotCopied, None, None),
            (3, 2002, Closing, None, None),
            (4, 2002, Closing, Some(9), None),
        ];
        assert_eq!(copies, expected);
    }

    #[test]
    fn a_pause_is_shown_where_it_was_set() {
        let mut settings = Settings::parse(CONFIG).unwrap();
        let mut paused = |all: bool, second: bool| {
            (settings.rules.paused, settings.rules.slaves[1].paused) = (all, second);
            let state = state(&settings, &BTreeMap::new(), std::iter::empty(), |_| (None, true), 0, std::iter::empty(), 0);
            (state.paused, state.accounts.iter().map(|a| a.paused).collect::<Vec<_>>())
        };
        assert_eq!(paused(false, true), (false, vec![false, false, true]));
        assert_eq!(paused(true, false), (true, vec![false, false, false]));
    }

    #[test]
    fn symbols_say_their_other_names_and_where_they_are_missing() {
        let spec = |name: &str| Symbol {
            name: name.into(),
            min: 0.01,
            max: 50.0,
            step: 0.01,
            contract_size: 100.0,
            fok: true,
            ioc: true,
            digits: 2,
            tick_size: 0.01,
            tick_value: 1.0,
        };
        let account = |names: &[&str], symbol: &str| Account {
            symbols: Some(names.iter().map(|n| spec(n)).collect()),
            positions: vec![position(1, 0, symbol, 0.0, 0.0)],
            ..Account::default()
        };
        // La tercera cuenta aún no ha mandado los suyos: no se sabe si le falta alguno.
        let accounts = BTreeMap::from([(MASTER, account(&["GOLD"], "GOLD")), (SLAVE, account(&["XAUUSD", "US500"], "XAUUSD"))]);
        let state = view(accounts, &[]);
        let symbols: Vec<_> =
            state.symbols.iter().map(|s| (s.name.as_str(), s.max_deviation, s.digits, s.missing_in.as_slice())).collect();
        let nowhere: &[Id] = &[Id(1001), Id(2001)];
        assert_eq!(symbols, [("EURUSD", Some(0.001), None, nowhere), ("GOLD", Some(0.3), Some(2), &[])]);
        assert_eq!(state.symbols[1].aliases, BTreeMap::from([("2001".into(), "XAUUSD".into())]));
        let lots: Vec<_> = state.accounts.iter().map(|a| a.lot).collect();
        assert_eq!(lots, [None, Some(Lot::Multiplier { factor: 0.5 }), Some(Lot::Proportional)]);
    }
}
