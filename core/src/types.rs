use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Partes por unidad de [`Volume`], [`Price`] y factores: MT5 usa hasta 8 decimales.
pub const UNIT: u64 = 100_000_000;

/// Lotes en partes de 1e-8, para calcular sin errores de decimales.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Volume(pub u64);

/// Precio en partes de 1e-8. En SL y TP, cero significa "sin valor", como en MT5.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Price(pub i64);

impl Volume {
    pub fn lots(lots: f64) -> Self {
        Volume((lots * UNIT as f64).round() as u64)
    }

    /// `self × part / whole`; cero si `whole` es cero.
    pub(crate) fn scaled(self, part: u64, whole: u64) -> Self {
        let product = u128::from(self.0) * u128::from(part);
        Volume(u64::try_from(product.checked_div(whole.into()).unwrap_or(0)).unwrap_or(u64::MAX))
    }

    pub(crate) fn floor_to(self, step: Volume) -> Self {
        Volume(self.0 - self.0 % step.0)
    }
}

impl Price {
    pub fn new(price: f64) -> Self {
        Price((price * UNIT as f64).round() as i64)
    }
}

/// Tres números que viajan juntos en cada orden: con tipos distintos no se pueden cruzar.
macro_rules! id {
    ($(#[$doc:meta])* $name:ident) => {
        $(#[$doc])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
        pub struct $name(pub u64);
    };
}

id!(
    /// Número de cuenta de MT5.
    AccountId
);
id!(
    /// Identificador de una posición; no cambia mientras vive.
    PositionId
);
id!(
    /// Marca de las operaciones del sistema. Cero en las manuales.
    Magic
);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Side {
    Buy,
    Sell,
}

// --- Configuración ---

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub master: AccountId,
    pub slaves: Vec<SlaveConfig>,
    /// Símbolos que se copian, con el nombre de la maestra, y su desviación máxima.
    pub symbols: BTreeMap<String, Price>,
    /// Ninguna seguidora copia operaciones nuevas; lo abierto se sigue igual.
    pub paused: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SlaveConfig {
    pub account: AccountId,
    pub lot: LotMode,
    /// Nombre en la maestra -> nombre en la seguidora, solo si cambia.
    pub symbols: BTreeMap<String, String>,
    /// Como [`Config::paused`], solo en esta.
    pub paused: bool,
}

impl Config {
    pub(crate) fn pauses(&self, slave: &SlaveConfig) -> bool {
        self.paused || slave.paused
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LotMode {
    Same,
    /// Factor en partes de [`UNIT`]: × 0,50 es `UNIT / 2`, y `Multiplier(2)`, × 0,00000002. Desde un número con
    /// decimales, siempre con `coordinator::config::multiplier`.
    Multiplier(u64),
    /// Según el saldo de la seguidora respecto al de la maestra.
    Proportional,
}

// --- Entradas ---

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Event {
    /// Contador monótono de Windows, en milisegundos.
    pub now: u64,
    /// Número aleatorio nuevo en cada suceso; de él salen los `magic`.
    pub entropy: u64,
    pub input: Input,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Input {
    Tick,
    Connected { account: AccountId },
    Disconnected { account: AccountId },
    Symbols { account: AccountId, specs: BTreeMap<String, SymbolSpec> },
    Snapshot { account: AccountId, snapshot: Snapshot },
    /// Lo que respondió el EA a una orden.
    Result { account: AccountId, magic: Magic, request: u64, outcome: Outcome },
    /// El usuario da por terminada una operación bloqueada.
    Finish { trade: TradeId },
    /// Pausas, lotajes y símbolos nuevos para las operaciones siguientes. Con otras cuentas no cambia nada.
    Configure { config: Config },
    /// El usuario cierra esta copia; la maestra y las demás siguen. Solo si está abierta y se ve su cuenta.
    CloseCopy { trade: TradeId },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Done,
    /// Rechazo definitivo: repetir no serviría.
    Rejected,
    /// Rechazo que puede no repetirse, como un cambio de precio.
    Retryable,
    /// El EA no llegó a enviarla al bróker.
    NotSent,
    /// Pudo ejecutarse o no.
    Ambiguous,
}

impl Outcome {
    /// Clasifica un código de respuesta de MT5. Lo que no se conoce es dudoso.
    pub fn from_retcode(code: u32) -> Outcome {
        match code {
            10009 | 10010 => Outcome::Done,
            10004 | 10020 | 10021 | 10024 | 10028 | 10029 => Outcome::Retryable,
            10006 | 10007 | 10013..=10019 | 10022 | 10025..=10027 | 10030 | 10032..=10036 | 10038 | 10040 | 10042..=10046 => {
                Outcome::Rejected
            }
            _ => Outcome::Ambiguous,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SymbolSpec {
    pub min: Volume,
    pub max: Volume,
    pub step: Volume,
    pub contract_size: u64,
    pub fok: bool,
    pub ioc: bool,
}

/// Estado completo de una terminal en un instante.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Snapshot {
    pub seq: u64,
    /// Contador de Windows cuando el EA hizo la foto; llega más tarde.
    pub taken_at: u64,
    /// Cuenta esperada, terminal conectada al bróker e historial legible.
    pub valid: bool,
    pub trading_allowed: bool,
    /// Hora del último precio recibido del bróker (`TimeCurrent`), en milisegundos.
    pub server_time: i64,
    /// Saldo en céntimos.
    pub balance: i64,
    pub positions: Vec<Position>,
    pub pending_orders: u32,
    /// `magic` de las aperturas y recortes enviados al bróker sin resultado final.
    pub in_flight: Vec<Magic>,
    /// Historial de las posiciones que pidió el coordinador.
    pub history: Vec<History>,
}

impl Snapshot {
    pub(crate) fn position(&self, id: PositionId) -> Option<&Position> {
        self.positions.iter().find(|p| p.id == id)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Position {
    pub id: PositionId,
    pub magic: Magic,
    pub symbol: String,
    pub side: Side,
    pub volume: Volume,
    pub open_price: Price,
    pub sl: Price,
    pub tp: Price,
    pub opened_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct History {
    pub position: PositionId,
    /// `magic` de la operación de apertura.
    pub magic: Magic,
    pub volume_in: Volume,
    pub volume_out: Volume,
}

// --- Operaciones ---

/// Cada operación de la maestra da lugar a una por seguidora, que siguen caminos separados.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct TradeId {
    pub master: AccountId,
    pub position: PositionId,
    /// Vacía si no se copió en ninguna por un motivo común a todas.
    pub slave: Option<AccountId>,
}

/// Una operación de la maestra en una seguidora. Se guarda entera en cada cambio.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Trade {
    pub id: TradeId,
    pub state: TradeState,
    pub reason: Option<Reason>,
    pub source: Source,
    pub copy: Option<Copy>,
}

/// Cómo era en la maestra al verla por primera vez, también si no se copió.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Source {
    pub symbol: String,
    pub side: Side,
    pub volume: Volume,
    pub price: Price,
    pub opened_at: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum TradeState {
    Ignored,
    Discarded,
    Sent,
    /// Pudo abrirse o no; la cuenta sigue reservada.
    Unknown,
    Open,
    Closing,
    Closed,
    Rejected,
}

impl Trade {
    /// Cierto si `magic` es la copia de esta operación en esa cuenta.
    pub(crate) fn is_copy(&self, account: AccountId, magic: Magic) -> bool {
        self.copy.as_ref().is_some_and(|c| c.slave == account && c.magic == magic)
    }
}

impl Copy {
    /// Numera la petición siguiente.
    pub(crate) fn order(&mut self, command: Command) -> Action {
        self.last_request += 1;
        Action::Send { account: self.slave, order: Order { magic: self.magic, request: self.last_request, command } }
    }
}

impl TradeState {
    pub fn is_final(self) -> bool {
        !matches!(self, TradeState::Sent | TradeState::Unknown | TradeState::Open | TradeState::Closing)
    }
}

/// La parte de una operación que existe solo si se envió a la seguidora.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Copy {
    pub slave: AccountId,
    pub symbol: String,
    pub magic: Magic,
    pub requested: Volume,
    /// Hora del servidor de la seguidora al crearla: desde ahí se busca en su historial.
    pub created_at: i64,
    pub expires_at: u64,
    /// Número de la última petición; una respuesta a otra anterior no cuenta.
    pub last_request: u64,
    /// El bróker confirmó la apertura, aunque la posición aún no se vea.
    pub confirmed: bool,
    pub position: Option<PositionId>,
    /// Precio al que se abrió; la diferencia con el de la maestra es el deslizamiento.
    pub price: Option<Price>,
    /// Volumen ejecutado al abrir, que puede ser menor que el pedido.
    pub initial: Volume,
    /// Desde cuándo no hay rastro de una apertura dudosa.
    pub untraced_since: Option<u64>,
    /// Mayor volumen visto en la maestra: los recortes se calculan sobre él.
    pub master_peak: Volume,
    /// El cierre de la maestra ya está confirmado, aunque la copia aún sea dudosa.
    pub master_closed: bool,
    pub sl: StopField,
    pub tp: StopField,
    /// MT5 cambia SL y TP juntos: comparten petición.
    pub stops: Request,
    /// Hasta cuándo puede ejecutarse una petición de SL o TP sin respuesta.
    pub late_until: u64,
    pub reduction: Option<Reduction>,
    /// Volumen que se aplazó o se rechazó; no se vuelve a pedir el mismo.
    pub skipped_volume: Option<Volume>,
    pub missing_in_slave: Missing,
    pub missing_in_master: Missing,
    pub closing: Option<Closing>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StopField {
    /// Último valor de la maestra ya procesado.
    pub seen: Price,
    pub change: Option<FieldChange>,
    /// Lo que puso el bróker al redondear el último cambio, ya dado por aplicado. Solo informa.
    #[serde(default)]
    pub rounded: Option<Price>,
    /// Valores repetidos por falta de respuesta: si aparecen más tarde, no los puso el usuario.
    pub late: Vec<Price>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FieldChange {
    pub target: Price,
    /// Valor de la copia antes de enviar: distingue "sin aplicar" de "lo cambió el usuario".
    pub previous: Price,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reduction {
    pub remaining: Volume,
    pub previous: Volume,
    pub request: Request,
}

/// Un cambio en curso, o a la espera de repetirse si `sent_at` está vacío.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Request {
    pub number: u64,
    pub sent_at: Option<u64>,
    /// Desde cuándo el EA no la tiene pendiente.
    pub untraced_since: Option<u64>,
    /// El bróker lo confirmó, aunque la foto aún no lo refleje.
    pub done: bool,
    pub repeats: u32,
    pub next_at: u64,
}

/// La posición no está en la foto, pero el historial aún no confirma el cierre.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Missing {
    pub since: Option<u64>,
    pub warned: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Closing {
    pub since: u64,
    pub warnings: u32,
    pub retry: Retry,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Retry {
    pub attempts: u32,
    pub next_at: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Reason {
    /// Ya estaba abierta al conectar o mientras la lista se sincronizaba.
    Settling,
    /// Apareció tras un hueco sin fotos.
    Gap,
    /// Se abrió hace demasiado.
    Late,
    /// Su hora es posterior a la del último precio.
    StaleClock,
    SymbolNotConfigured,
    /// Se abrió con el copiado en pausa, o tan cerca de reanudarlo que no se puede saber.
    Paused,
    MissingSpec,
    ContractSize,
    FillingMode,
    BelowMinimum,
    AboveMaximum,
    /// La cuenta tenía otra posición, no respondía o no permitía operar.
    #[serde(alias = "NoFreeSlave")]
    SlaveNotFree,
    /// La rechazó el bróker.
    Broker,
    /// La rechazó el EA: caducada, precio peor que el máximo o cuenta ocupada.
    NotSent,
    /// Cinco minutos sin rastro en la cuenta.
    NoTrace,
    ClosedByMaster,
    ClosedInSlave,
    /// El usuario cerró solo esta copia.
    ClosedByUser,
    FinishedByUser,
}

// --- Acciones ---

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    /// Debe estar en disco antes de ejecutar las acciones siguientes.
    Save(Trade),
    Send { account: AccountId, order: Order },
    Notify(Notice),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Order {
    pub magic: Magic,
    pub request: u64,
    pub command: Command,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Command {
    Open(Open),
    /// Cierre total; repetirlo no tiene peligro.
    Close { position: PositionId },
    /// Valores finales; un campo ausente no se toca.
    Change { position: PositionId, sl: Option<Price>, tp: Option<Price> },
    /// Cierre parcial hasta dejar este volumen.
    Reduce { position: PositionId, remaining: Volume },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Open {
    pub symbol: String,
    pub side: Side,
    pub volume: Volume,
    pub sl: Price,
    pub tp: Price,
    /// Precio de la maestra y cuánto puede empeorar.
    pub reference: Price,
    pub max_deviation: Price,
    pub filling: Filling,
    pub expires_at: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Filling {
    FillOrKill,
    ImmediateOrCancel,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Notice {
    /// Sin cuentas si el motivo es común a todas.
    NotCopied { position: PositionId, slaves: Vec<AccountId>, reason: Reason },
    Rejected { trade: TradeId, reason: Reason },
    Unresolved { trade: TradeId },
    /// Falta la posición en esa cuenta, pero el historial no confirma el cierre.
    CloseUnconfirmed { trade: TradeId, account: AccountId },
    StillClosing { trade: TradeId },
    /// Solo se puede dar por terminada una operación dudosa o cuya copia ya no se ve.
    CannotFinish { trade: TradeId },
    /// No se pudo cambiar el SL o TP; la copia conserva el que tenía.
    StopsRejected { trade: TradeId },
    /// No se pudo recortar; la copia conserva su volumen.
    ReductionRejected { trade: TradeId },
    /// Falta por cerrar menos del mínimo del bróker; lo absorbe el siguiente recorte.
    ReductionDeferred { trade: TradeId },
    /// La maestra aumentó el volumen; la copia no lo sigue.
    MasterGrew { trade: TradeId },
    /// Apareció la copia de una operación ya terminada; se cierra.
    LateCopy { trade: TradeId },
    /// Una posición que no abrió el sistema ocupa la cuenta.
    ForeignPosition { account: AccountId, position: PositionId },
    TerminalDown { account: AccountId },
    TerminalUp { account: AccountId },
    /// Esa seguidora no permite operar: ni recibe copias ni sigue los cambios.
    TradingOff { account: AccountId },
}

/// Qué debe buscar un EA en su historial e incluir en sus fotos.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Track {
    Position(PositionId),
    /// Aún no se conoce la posición: buscar la apertura con este `magic`.
    Magic { magic: Magic, since: i64 },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RestoreError {
    /// La cuenta ya no está en la configuración, pero tiene una operación sin terminar.
    AccountRemoved { trade: TradeId, account: AccountId },
}
