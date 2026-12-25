//! Lo que el panel pide sobre las posiciones de la maestra: moverlas y cerrarlas. Una petición cada vez.
//!
//! Lo dudoso se rechaza y nada se repite solo. Que la maestra lo acepte no es que esté hecho: eso lo dice una foto.

use std::collections::VecDeque;

use copier_core::{Outcome, Price, UNIT};

use crate::panel::PanelLink;
use crate::protocol::{Id, Manage, ManageAction, Managed, Position, Symbol, WireSide, amount};

/// Lo que vale una petición desde que llega del panel. Después el EA ya no la envía, y se dice que no se sabe.
pub const LIMIT_MS: u64 = 5_000;
pub const DOWN: &str = "La maestra no responde. No se ha enviado nada.";
pub const GONE: &str = "Esa posición ya no está abierta en la maestra.";
pub const TOO_LATE: &str = "La petición llegó demasiado tarde al coordinador. No se ha enviado nada.";
const BUSY: &str = "Espera a que termine el cambio anterior.";
const WAITING: &str = "La maestra aún espera la respuesta del bróker a la petición anterior, y otro cambio podría deshacerla. \
                       No se ha enviado nada. Espera hasta un minuto para moverla. Cerrarla sí puedes.";
const PART: &str = "Solo se ha cerrado una parte. Mira el volumen que queda antes de repetir.";
/// Tras caducar, lo que puede tardar aún la respuesta: el EA espera 60 s al bróker antes de darla por perdida.
const LATE_MS: u64 = 65_000;
/// Las que quedaron sin confirmar, por si su respuesta aún llega. Caben todas las que caducan en ese tiempo.
const LATE_KEPT: usize = 20;
/// Lo que se espera a que la foto enseñe un cambio hecho. El bróker pudo redondearlo, o el usuario moverlo
/// a mano: entonces no lo enseñará nunca.
const SHOWN_MS: u64 = 3_000;

pub struct Orders {
    next: u64,
    running: Option<Sent>,
    /// Cuándo se supo cómo acabó la última: las fotos de antes no enseñan lo que hizo.
    finished_at: Option<u64>,
    /// El último cambio hecho en cada posición, y cuándo se supo. Solo los de hace poco.
    done: Vec<Done>,
    late: VecDeque<Sent>,
}

/// Un cambio hecho. `at`: cuándo se supo.
struct Done {
    position: Id,
    sl: Option<f64>,
    tp: Option<f64>,
    at: u64,
}

/// Una petición enviada a la maestra, y a quién contestar.
pub struct Sent {
    pub message: Manage,
    /// La operación, en palabras: «Compra de GOLD».
    pub operation: String,
    pub id: String,
    pub link: PanelLink,
    /// Ya hay un aviso de cómo acabó. Es uno por petición.
    pub told: bool,
}

/// De qué petición es una respuesta de la maestra.
pub enum Answered {
    Now(Sent),
    Late(Sent),
    Unknown,
}

impl Orders {
    /// `first` debe ser distinto en cada arranque: una respuesta de antes no puede pasar por una de ahora.
    pub fn new(first: u64) -> Orders {
        Orders { next: first, running: None, finished_at: None, done: vec![], late: VecDeque::new() }
    }

    /// Con una petición sin contestar solo se puede cerrar: podría seguir en el bróker, y un `change` la desharía.
    pub fn check_free(&self, change: bool) -> Result<(), &'static str> {
        if self.running.is_some() {
            return Err(BUSY);
        }
        if change && self.late.iter().any(|s| !s.told) { Err(WAITING) } else { Ok(()) }
    }

    /// Antes de mover `p` otra vez, su foto debe enseñar el último cambio: el siguiente se compara con ella,
    /// y el EA completa con lo que ve su terminal el campo que no se pide.
    pub fn check_shown(&self, p: &Position, now: u64) -> Result<(), &'static str> {
        let shows = |wanted: Option<f64>, seen: f64| wanted.is_none_or(|w| Price::new(w) == Price::new(seen));
        let waits = |d: &Done| d.position == p.id && now <= d.at + SHOWN_MS && !(shows(d.sl, p.sl) && shows(d.tp, p.tp));
        if self.done.iter().any(waits) { Err(BUSY) } else { Ok(()) }
    }

    /// El bróker hizo lo que pedía `action`.
    pub fn done(&mut self, action: &ManageAction, at: u64) {
        let ManageAction::Change { position, sl, tp } = *action else { return };
        self.done.retain(|d| d.position != position && at <= d.at + SHOWN_MS);
        self.done.push(Done { position, sl, tp, at });
    }

    /// `photo`: cuándo se hizo la última foto de la maestra.
    pub fn check_seen(&self, photo: Option<u64>) -> Result<(), &'static str> {
        if self.finished_at >= photo && self.finished_at.is_some() { Err(BUSY) } else { Ok(()) }
    }

    /// Lo que se está haciendo.
    pub fn action(&self) -> Option<&ManageAction> {
        self.running.as_ref().map(|s| &s.message.action)
    }

    pub fn start(&mut self, action: ManageAction, expires_at: u64, operation: String, id: String, link: PanelLink) -> &Manage {
        let message = Manage { request: self.next, expires_at, action };
        self.next += 1;
        &self.running.insert(Sent { message, operation, id, link, told: false }).message
    }

    /// La que está en curso ya no lo está.
    pub fn take(&mut self) -> Option<Sent> {
        self.running.take()
    }

    pub fn answered(&mut self, number: u64, now: u64) -> Answered {
        if let Some(sent) = self.running.take_if(|s| s.message.request == number) {
            self.finished_at = Some(now);
            return Answered::Now(sent);
        }
        let late = self.late.iter().position(|s| s.message.request == number);
        let Some(sent) = late.and_then(|index| self.late.remove(index)) else { return Answered::Unknown };
        self.finished_at = Some(now);
        Answered::Late(sent)
    }

    /// La que ya no puede enviarse y sigue sin respuesta. Su respuesta aún se reconocerá.
    pub fn expired(&mut self, now: u64) -> Option<&Sent> {
        let sent = self.running.take_if(|s| now > s.message.expires_at)?;
        self.finished_at = Some(now);
        self.late.truncate(LATE_KEPT - 1);
        self.late.push_front(sent);
        self.late.front()
    }

    /// Una caducada cuya respuesta ya no se espera: toca avisar de que no se sabe.
    pub fn unanswered(&mut self, now: u64) -> Option<&Sent> {
        let sent = self.late.iter_mut().find(|s| !s.told && now > s.message.expires_at + LATE_MS)?;
        sent.told = true;
        Some(sent)
    }

    /// Las que quedan sin aviso al cerrarse el coordinador, la más antigua primero.
    pub fn unfinished(&mut self) -> Vec<Sent> {
        self.late.drain(..).rev().filter(|s| !s.told).chain(self.running.take()).collect()
    }
}

/// Mover la posición `p`: solo lleva lo que cambia. Un cero quita el SL o el TP.
pub fn change(p: &Position, spec: Option<&Symbol>, sl: Option<f64>, tp: Option<f64>) -> Result<ManageAction, String> {
    // Al redondearlos quedarían en cero, y eso los quitaría.
    for (name, value) in [("SL", sl), ("TP", tp)] {
        if value.is_some_and(|v| v != 0.0 && Price::new(v).0 == 0) {
            return Err(format!("El {name} no es un precio posible."));
        }
    }
    let new = |value: Option<f64>, old: f64| value.filter(|v| Price::new(*v) != Price::new(old));
    let (new_sl, new_tp) = (new(sl, p.sl), new(tp, p.tp));
    let same = match (sl, tp) {
        _ if new_sl.is_some() || new_tp.is_some() => "",
        (Some(_), Some(_)) => "ese SL y ese TP",
        (Some(_), None) => "ese SL",
        (None, Some(_)) => "ese TP",
        (None, None) => "",
    };
    if !same.is_empty() {
        return Err(format!("La maestra ya tiene {same}."));
    }
    validate(p, new_sl, new_tp)?;
    for (name, value) in [("SL", new_sl), ("TP", new_tp)] {
        if let Some(value) = value.filter(|v| *v != 0.0) {
            on_tick(name, value, &p.symbol, spec)?;
        }
    }
    Ok(ManageAction::Change { position: p.id, sl: new_sl, tp: new_tp })
}

/// Si el SL y el TP son precios posibles y quedan en su lado del precio actual. Cero es sin valor.
pub fn validate(p: &Position, sl: Option<f64>, tp: Option<f64>) -> Result<(), String> {
    if sl.is_none() && tp.is_none() {
        return Err("Falta el SL o el TP nuevo.".into());
    }
    let buy = p.side == WireSide::Buy;
    for (name, value, below) in [("SL", sl, buy), ("TP", tp, !buy)] {
        let Some(value) = value else { continue };
        if !amount(value) {
            return Err(format!("El {name} no es un precio posible."));
        }
        if value == 0.0 {
            continue;
        }
        if p.current <= 0.0 {
            return Err(format!("La maestra no tiene precio de {}.", p.symbol));
        }
        if if below { value >= p.current } else { value <= p.current } {
            let operation = if buy { "una compra" } else { "una venta" };
            let place = if below { "por debajo" } else { "por encima" };
            return Err(format!("En {operation}, el {name} debe quedar {place} del precio."));
        }
    }
    Ok(())
}

/// No se redondea: sería enviar algo distinto de lo que el usuario ve.
fn on_tick(name: &str, value: f64, symbol: &str, spec: Option<&Symbol>) -> Result<(), String> {
    let known = spec.filter(|s| s.digits <= 8 && Price::new(s.tick_size).0 > 0);
    let Some(spec) = known else {
        return Err(format!("La maestra aún no ha mandado los datos de {symbol}. Prueba dentro de unos segundos."));
    };
    let (tick, digit) = (Price::new(spec.tick_size).0, UNIT as i64 / 10_i64.pow(spec.digits));
    let units = Price::new(value);
    if units.0 % tick != 0 || units.0 % digit != 0 {
        let step = format!("{}", spec.tick_size).replace('.', ",");
        return Err(format!("El {name} no es un precio posible de {symbol}: va de {step} en {step}."));
    }
    Ok(())
}

/// Lo que respondió la maestra, en palabras. Bien es que el bróker lo hizo.
pub fn outcome(action: &ManageAction, answer: &Managed) -> Result<(), String> {
    let close = matches!(action, ManageAction::Close { .. });
    let reason = answer.reason.trim().trim_end_matches('.');
    if !answer.sent {
        return Err(match reason {
            _ if reason.contains("caducada") => "La maestra lo recibió demasiado tarde y no ha hecho nada.".into(),
            _ if reason.contains("otra petición sin resultado") => WAITING.into(),
            _ if reason.contains("ya no existe") || reason.starts_with("la posición no existe") => GONE.into(),
            _ => problem(reason),
        });
    }
    let why = match answer.retcode {
        10010 if close => return Err(PART.into()),
        10025 if !close => return Ok(()), // ya los tenía
        10036 => return Err(GONE.into()),
        10027 => return Err(problem(ALGO_OFF)),
        10016 => ": está demasiado cerca del precio.".into(),
        10017 => ": la cuenta no puede operar.".into(),
        10018 => ": el mercado está cerrado.".into(),
        10026 => ": no permite operar con EA.".into(),
        code => match Outcome::from_retcode(code) {
            Outcome::Done => return Ok(()),
            Outcome::Ambiguous | Outcome::NotSent => return Err(unconfirmed(action)),
            Outcome::Rejected | Outcome::Retryable if reason.is_empty() => format!(". Código {code}."),
            Outcome::Rejected | Outcome::Retryable => format!(". Código {code}: {reason}."),
        },
    };
    Err(format!("El bróker lo rechazó{why}"))
}

const ALGO_OFF: &str = "el trading algorítmico está desactivado";

/// Por qué la terminal de la maestra no puede hacerlo, y cómo se arregla. `reason` es lo que dice su EA.
pub fn problem(reason: &str) -> String {
    if reason.contains("autorizo mover y cerrar") {
        return "La maestra no lo tiene autorizado. Activa «Maestra: autorizo mover y cerrar desde el panel» en los \
                parámetros de su EA."
            .into();
    }
    if reason == ALGO_OFF {
        return "La maestra tiene desactivado el trading algorítmico. Actívalo en su MT5, con el botón y en las \
                propiedades del EA."
            .into();
    }
    format!("La maestra no puede hacerlo: {reason}.")
}

pub fn unconfirmed(action: &ManageAction) -> String {
    let look = match action {
        ManageAction::Close { .. } => "si la posición sigue abierta en la cuenta",
        ManageAction::Change { sl: Some(_), tp: Some(_), .. } => "el SL y el TP que muestra la cuenta",
        ManageAction::Change { tp: Some(_), .. } => "el TP que muestra la cuenta",
        ManageAction::Change { .. } => "el SL que muestra la cuenta",
    };
    format!("No se ha podido confirmar. Mira {look} antes de repetir.")
}

impl Sent {
    fn what(&self) -> &'static str {
        if matches!(self.message.action, ManageAction::Close { .. }) { "cierre" } else { "cambio" }
    }

    /// Para cuando ya se había dicho que no se sabía.
    pub fn late_notice(&self, result: &Result<(), String>) -> String {
        let result = match result {
            Ok(()) => "Se hizo.",
            Err(error) if *error == unconfirmed(&self.message.action) => "Sigue sin saberse si se hizo.",
            Err(error) => error,
        };
        format!("{}: la maestra contestó tarde al {} que no se pudo confirmar. {result}", self.operation, self.what())
    }

    /// Cómo acabó.
    pub fn notice(&self, result: &Result<(), String>) -> String {
        let (operation, what) = (&self.operation, self.what());
        match result {
            Ok(()) => format!("{operation}: se hizo el {what} pedido en la maestra."),
            Err(error) if *error == unconfirmed(&self.message.action) => self.unknown_notice(),
            Err(error) if error == PART => {
                format!("{operation}: el {what} pedido en la maestra se quedó a medias. Mira en la cuenta el volumen que queda.")
            }
            Err(error) => format!("{operation}: no se hizo el {what} pedido en la maestra. {error}"),
        }
    }

    pub fn unknown_notice(&self) -> String {
        format!("{}: no se sabe si se hizo el {} pedido en la maestra. Míralo en la cuenta.", self.operation, self.what())
    }

    pub fn stopped_notice(&self) -> String {
        format!(
            "{}: se cerró el coordinador sin saber si se hizo el {} pedido en la maestra. Míralo en la cuenta.",
            self.operation,
            self.what()
        )
    }
}
