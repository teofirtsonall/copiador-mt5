//! Mensajes entre el EA y el coordinador: un objeto JSON por línea.
//!
//! Los identificadores de 64 bits viajan como texto para no perder dígitos.
//! `docs/protocolo.md` los describe y `protocol/` tiene los ejemplos que leen ambos lados.

use std::collections::BTreeMap;

use copier_core as core;
use copier_core::{AccountId, Command, Filling, Magic, Order, Outcome, PositionId, Price, Side, Track, UNIT, Volume};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// La del EA. La del panel va aparte, en `panel`.
pub const VERSION: u32 = 3;
/// Año 5138 en milisegundos.
const MAX_TIME: i64 = 100_000_000_000_000;
const MAX_AMOUNT: f64 = 10_000_000_000.0;

/// Un entero de 64 bits escrito como texto.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Id(pub u64);

impl Serialize for Id {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for Id {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        String::deserialize(d)?.parse().map(Id).map_err(serde::de::Error::custom)
    }
}

/// Del EA al coordinador.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum FromTerminal {
    Hello(Hello),
    Symbols { symbols: Vec<Symbol> },
    Snapshot(Snapshot),
    /// La orden llegó al EA, antes de comprobarla o enviarla.
    Received { magic: Id, request: u64, at: u64 },
    Result(OrderResult),
    /// Posiciones cerradas enteras; `done` indica que no quedan más por mandar.
    Closed { done: bool, positions: Vec<ClosedPosition> },
    Candles(Candles),
    /// Lo que pasó con un `manage`.
    Managed(Managed),
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Hello {
    pub version: u32,
    pub key: String,
    pub account: Id,
    pub server: String,
    pub role: Role,
    pub demo: bool,
    pub hedging: bool,
    pub currency: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Master,
    Slave,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Symbol {
    pub name: String,
    pub min: f64,
    pub max: f64,
    pub step: f64,
    pub contract_size: f64,
    pub fok: bool,
    pub ioc: bool,
    pub digits: u32,
    pub tick_size: f64,
    pub tick_value: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Snapshot {
    /// Si cambia, alguien ha entrado con otra cuenta en la terminal.
    pub account: Id,
    pub seq: u64,
    pub taken_at: u64,
    pub valid: bool,
    pub trading_allowed: bool,
    pub server_time: i64,
    pub balance: f64,
    pub pending_orders: u32,
    /// Por qué la terminal no puede operar; vacío si puede.
    pub trade_problem: String,
    pub positions: Vec<Position>,
    pub in_flight: Vec<Id>,
    pub history: Vec<History>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Position {
    pub id: Id,
    pub magic: Id,
    pub symbol: String,
    pub side: WireSide,
    pub volume: f64,
    pub price: f64,
    pub sl: f64,
    pub tp: f64,
    pub opened_at: i64,
    /// Precio actual.
    pub current: f64,
    /// Resultado abierto, con el swap.
    pub profit: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WireSide {
    Buy,
    Sell,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct History {
    pub position: Id,
    pub magic: Id,
    pub volume_in: f64,
    pub volume_out: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OrderResult {
    pub magic: Id,
    pub request: u64,
    /// `false` si el EA no la envió al bróker; `retcode` no se mira.
    pub sent: bool,
    pub retcode: u32,
    pub at: u64,
    /// Explicación para el usuario.
    pub reason: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ClosedPosition {
    pub id: Id,
    pub magic: Id,
    pub symbol: String,
    pub side: WireSide,
    pub volume: f64,
    pub price: f64,
    pub opened_at: i64,
    pub close_price: f64,
    pub closed_at: i64,
    /// Con swap, comisiones y tasas.
    pub profit: f64,
    pub closed_by: ClosedBy,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClosedBy {
    User,
    Sl,
    Tp,
    Expert,
    StopOut,
    Other,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Candles {
    pub symbol: String,
    /// `true` si sustituyen a las que había.
    pub reset: bool,
    /// Hora de apertura, apertura, máximo, mínimo y cierre.
    pub candles: Vec<Candle>,
}

pub type Candle = (i64, f64, f64, f64, f64);

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Managed {
    pub request: u64,
    pub sent: bool,
    pub retcode: u32,
    pub reason: String,
}

/// Del coordinador al EA.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ToTerminal {
    /// Símbolos de los que hay que enviar los datos.
    Welcome { version: u32, symbols: Vec<String> },
    Refused { reason: String },
    Ack { seq: u64 },
    /// Lo que el EA debe buscar en su historial y añadir a sus fotos. Sustituye a la lista anterior.
    Track { positions: Vec<Id>, magics: Vec<Id>, since: Vec<i64> },
    Order(WireOrder),
    Alert { text: String },
    /// Símbolos de los que hay que enviar los datos; sustituye a los de `welcome`.
    Symbols { symbols: Vec<String> },
    /// Pide las posiciones cerradas desde esa hora del bróker.
    ClosedSince { since: i64 },
    /// Símbolos de los que hay que enviar velas.
    Chart { symbols: Vec<String> },
    /// Orden del usuario sobre una posición de la maestra.
    Manage(Manage),
}

/// Todos los campos en el mismo nivel, para que el EA los lea sin objetos anidados.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WireOrder {
    pub magic: Id,
    pub request: u64,
    #[serde(flatten)]
    pub command: WireCommand,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "command", rename_all = "snake_case")]
pub enum WireCommand {
    Open {
        symbol: String,
        side: WireSide,
        volume: f64,
        sl: f64,
        tp: f64,
        reference: f64,
        max_deviation: f64,
        filling: WireFilling,
        expires_at: u64,
    },
    Close {
        position: Id,
    },
    Change {
        position: Id,
        #[serde(skip_serializing_if = "Option::is_none", default)]
        sl: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none", default)]
        tp: Option<f64>,
    },
    Reduce {
        position: Id,
        remaining: f64,
    },
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WireFilling {
    Fok,
    Ioc,
}

/// Como `WireOrder`, en un solo nivel.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Manage {
    pub request: u64,
    /// Pasado este momento del contador de Windows, el EA no la envía.
    pub expires_at: u64,
    #[serde(flatten)]
    pub action: ManageAction,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum ManageAction {
    Change {
        position: Id,
        #[serde(skip_serializing_if = "Option::is_none", default)]
        sl: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none", default)]
        tp: Option<f64>,
    },
    Close {
        position: Id,
    },
}

pub fn line<T: Serialize>(message: &T) -> String {
    let mut line = serde_json::to_string(message).expect("los mensajes siempre se pueden escribir");
    line.push('\n');
    line
}

fn time(t: i64) -> bool {
    (0..=MAX_TIME).contains(&t)
}

/// Precios y volúmenes.
pub(crate) fn amount(v: f64) -> bool {
    (0.0..=MAX_AMOUNT).contains(&v)
}

/// Saldo y resultados, que pueden ser negativos.
fn money(v: f64) -> bool {
    v.abs() <= MAX_AMOUNT
}

impl ClosedPosition {
    pub fn sane(&self) -> bool {
        time(self.opened_at)
            && time(self.closed_at)
            && [self.volume, self.price, self.close_price].into_iter().all(amount)
            && money(self.profit)
    }
}

impl Candles {
    pub fn sane(&self) -> bool {
        self.candles.iter().all(|&(t, open, high, low, close)| time(t) && [open, high, low, close].into_iter().all(amount))
    }
}

impl Snapshot {
    /// Falla si trae un número imposible, que rompería los cálculos posteriores.
    pub fn into_core(self) -> Result<core::Snapshot, String> {
        let sane = time(self.server_time)
            && money(self.balance)
            && self.positions.iter().all(|p| {
                time(p.opened_at) && [p.volume, p.price, p.sl, p.tp, p.current].into_iter().all(amount) && money(p.profit)
            })
            && self.history.iter().all(|h| amount(h.volume_in) && amount(h.volume_out));
        if !sane {
            return Err("la foto contiene un número imposible".into());
        }
        let position = |p: Position| core::Position {
            id: PositionId(p.id.0),
            magic: Magic(p.magic.0),
            symbol: p.symbol,
            side: match p.side {
                WireSide::Buy => Side::Buy,
                WireSide::Sell => Side::Sell,
            },
            volume: Volume::lots(p.volume),
            open_price: Price::new(p.price),
            sl: Price::new(p.sl),
            tp: Price::new(p.tp),
            opened_at: p.opened_at,
        };
        let history = |h: History| core::History {
            position: PositionId(h.position.0),
            magic: Magic(h.magic.0),
            volume_in: Volume::lots(h.volume_in),
            volume_out: Volume::lots(h.volume_out),
        };
        Ok(core::Snapshot {
            seq: self.seq,
            taken_at: self.taken_at,
            valid: self.valid,
            trading_allowed: self.trading_allowed,
            server_time: self.server_time,
            balance: (self.balance * 100.0).round() as i64,
            positions: self.positions.into_iter().map(position).collect(),
            pending_orders: self.pending_orders,
            in_flight: self.in_flight.into_iter().map(|m| Magic(m.0)).collect(),
            history: self.history.into_iter().map(history).collect(),
        })
    }
}

pub fn specs(symbols: Vec<Symbol>) -> BTreeMap<String, core::SymbolSpec> {
    let spec = |s: &Symbol| core::SymbolSpec {
        min: Volume::lots(s.min),
        max: Volume::lots(s.max),
        step: Volume::lots(s.step),
        contract_size: (s.contract_size * UNIT as f64).round() as u64,
        fok: s.fok,
        ioc: s.ioc,
    };
    symbols.iter().map(|s| (s.name.clone(), spec(s))).collect()
}

impl OrderResult {
    pub fn outcome(&self) -> Outcome {
        if self.sent { Outcome::from_retcode(self.retcode) } else { Outcome::NotSent }
    }
}

impl ToTerminal {
    pub fn track(tracks: &[Track]) -> ToTerminal {
        let (mut positions, mut magics, mut since) = (vec![], vec![], vec![]);
        for track in tracks {
            match track {
                Track::Position(id) => positions.push(Id(id.0)),
                Track::Magic { magic, since: from } => {
                    magics.push(Id(magic.0));
                    since.push(*from);
                }
            }
        }
        ToTerminal::Track { positions, magics, since }
    }

    pub fn order(order: &Order) -> ToTerminal {
        let lots = |v: Volume| v.0 as f64 / UNIT as f64;
        let price = |p: Price| p.0 as f64 / UNIT as f64;
        let command = match &order.command {
            Command::Open(open) => WireCommand::Open {
                symbol: open.symbol.clone(),
                side: match open.side {
                    Side::Buy => WireSide::Buy,
                    Side::Sell => WireSide::Sell,
                },
                volume: lots(open.volume),
                sl: price(open.sl),
                tp: price(open.tp),
                reference: price(open.reference),
                max_deviation: price(open.max_deviation),
                filling: match open.filling {
                    Filling::FillOrKill => WireFilling::Fok,
                    Filling::ImmediateOrCancel => WireFilling::Ioc,
                },
                expires_at: open.expires_at,
            },
            Command::Close { position } => WireCommand::Close { position: Id(position.0) },
            Command::Change { position, sl, tp } => {
                WireCommand::Change { position: Id(position.0), sl: sl.map(price), tp: tp.map(price) }
            }
            Command::Reduce { position, remaining } => {
                WireCommand::Reduce { position: Id(position.0), remaining: lots(*remaining) }
            }
        };
        ToTerminal::Order(WireOrder { magic: Id(order.magic.0), request: order.request, command })
    }
}

impl From<AccountId> for Id {
    fn from(account: AccountId) -> Id {
        Id(account.0)
    }
}
