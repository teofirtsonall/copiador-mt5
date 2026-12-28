//! Los avisos, en palabras.

use std::collections::BTreeMap;

use copier_core::{
    AccountId, Config, LotMode, Notice, PositionId, Price, Reason, RestoreError, Side, Source, TradeId, TradeState, UNIT,
};

use crate::file::Change;

/// De dónde salen los nombres de los avisos del panel.
pub struct Names<'a> {
    pub accounts: &'a BTreeMap<AccountId, String>,
    /// Cómo era en la maestra la operación de esa posición.
    pub source: &'a dyn Fn(PositionId) -> Option<&'a Source>,
}

impl Names<'_> {
    fn account(&self, account: AccountId) -> &str {
        self.accounts.get(&account).map_or("Una cuenta", String::as_str)
    }

    fn operation(&self, position: PositionId) -> String {
        match (self.source)(position) {
            Some(Source { side: Side::Buy, symbol, .. }) => format!("Compra de {symbol}"),
            Some(Source { side: Side::Sell, symbol, .. }) => format!("Venta de {symbol}"),
            None => "Operación".into(),
        }
    }
}

/// Para el panel: con nombres y sin números de cuenta ni de posición.
pub fn for_panel(notice: &Notice, names: &Names) -> String {
    let operation = |trade: &TradeId| names.operation(trade.position);
    let copy = |trade: &TradeId| format!("{} en {}", operation(trade), names.account(slave(trade)));
    match notice {
        Notice::NotCopied { position, slaves, reason } => {
            let accounts: Vec<&str> = slaves.iter().map(|a| names.account(*a)).collect();
            let place = if slaves.is_empty() { String::new() } else { format!(" en {}", accounts.join(", ")) };
            format!("{} no copiada{place}: {}.", names.operation(*position), why(*reason))
        }
        Notice::Rejected { trade, reason } => {
            format!("{} no abierta en {}: {}.", operation(trade), names.account(slave(trade)), why(*reason))
        }
        Notice::Unresolved { trade } => {
            format!("{}: no se sabe si se abrió. La cuenta queda reservada hasta aclararlo.", copy(trade))
        }
        Notice::CloseUnconfirmed { trade, account } => format!(
            "{} ya no aparece en {}, pero su historial no confirma el cierre. Revísala.",
            operation(trade),
            names.account(*account)
        ),
        Notice::StillClosing { trade } => format!("{}: la copia sigue sin cerrarse. Se reintenta.", copy(trade)),
        Notice::CannotFinish { trade } => {
            format!("{}: la copia sigue abierta o no se puede comprobar. Ciérrala en su terminal.", copy(trade))
        }
        Notice::StopsRejected { trade } => {
            format!("{}: no se pudo cambiar el SL o TP. La copia conserva el anterior.", copy(trade))
        }
        Notice::ReductionRejected { trade } => {
            format!("{}: no se pudo cerrar en parte. La copia conserva su volumen.", copy(trade))
        }
        Notice::ReductionDeferred { trade } => {
            format!("{}: cierre parcial aplazado, porque es menor que el mínimo del bróker.", copy(trade))
        }
        Notice::MasterGrew { trade } => format!("{} aumentó en la maestra. Las copias no aumentan.", operation(trade)),
        Notice::LateCopy { trade } => {
            format!("{}: la copia apareció cuando ya había terminado. Se está cerrando.", copy(trade))
        }
        Notice::ForeignPosition { account, .. } => {
            format!("{} está ocupada por una posición que no es del copiador.", names.account(*account))
        }
        Notice::TerminalDown { account } => format!("{} no responde.", names.account(*account)),
        Notice::TerminalUp { account } => format!("{} está conectada.", names.account(*account)),
        Notice::TradingOff { account } => format!(
            "{} no permite operar: no recibe copias ni cambios de SL, TP o volumen. Revisa el trading algorítmico y la \
             autorización del EA.",
            names.account(*account)
        ),
    }
}

/// Solo para el panel: en qué cuentas se acaba de copiar, de las `slaves` que hay.
pub fn copied(position: PositionId, accounts: &[AccountId], slaves: usize, names: &Names) -> String {
    let place = match accounts.len() {
        1 if slaves == 1 => "la seguidora".into(),
        n if n == slaves => format!("las {n} seguidoras"),
        _ => accounts.iter().map(|a| names.account(*a)).collect::<Vec<_>>().join(", "),
    };
    format!("{} copiada en {place}.", names.operation(position))
}

/// Un ajuste recién cambiado; `old` es lo que había, y `who`, cómo se llama a cada cuenta.
pub fn changed(change: &Change, old: &Config, who: &dyn Fn(AccountId) -> String) -> String {
    match change {
        Change::Pause { account: None, paused: true } => "Copiado en pausa: no se copian operaciones nuevas.".into(),
        Change::Pause { account: None, paused: false } => {
            let paused: Vec<String> = old.slaves.iter().filter(|s| s.paused).map(|s| who(s.account)).collect();
            let still = if paused.is_empty() { String::new() } else { format!(" Sigue en pausa: {}.", paused.join(", ")) };
            format!("Copiado reanudado.{still}")
        }
        Change::Pause { account: Some(account), paused: true } => {
            format!("{}: en pausa. No copia operaciones nuevas.", who(*account))
        }
        Change::Pause { account: Some(account), paused: false } if old.paused => {
            format!("{}: se quita su pausa, pero sigue la general.", who(*account))
        }
        Change::Pause { account: Some(account), paused: false } => format!("{}: vuelve a copiar.", who(*account)),
        Change::Lot { account, lot: LotMode::Same } => format!("{}: el mismo lote que la maestra.", who(*account)),
        Change::Lot { account, lot: LotMode::Proportional } => format!("{}: lote proporcional al saldo.", who(*account)),
        Change::Lot { account, lot: LotMode::Multiplier(factor) } => {
            format!("{}: lote × {}.", who(*account), decimal(*factor))
        }
        Change::Symbol { name, max_deviation, aliases } => {
            let added = if old.symbols.contains_key(name) { "" } else { " añadido" };
            let renamed = old.slaves.iter().filter(|s| s.symbols.get(name) != aliases.get(&s.account));
            let renamed: String = renamed
                .map(|s| format!("; en {} se llama {}", who(s.account), aliases.get(&s.account).unwrap_or(name)))
                .collect();
            format!("{name}{added}: diferencia máxima {}{renamed}.", decimal(Price::new(*max_deviation).0 as u64))
        }
    }
}

/// Una pausa que ya vale, pero que quizá no esté en config.toml.
pub fn pause_unsaved(account: Option<&str>, unknown: bool, reason: &str) -> String {
    let (who, place) = account.map_or(("El copiado", "al principio"), |name| (name, "debajo de su cuenta"));
    if unknown {
        return format!(
            "{who} está en pausa, pero no se sabe si se ha guardado: al reiniciar el coordinador puede perderse la pausa. {reason}"
        );
    }
    format!(
        "{who} está en pausa, pero no se ha guardado: al reiniciar el coordinador se perderá la pausa. Para conservarla, \
         antes de reiniciar escribe pausada = true en config.toml, {place}. Motivo: {reason}"
    )
}

pub fn pause_saved(account: Option<&str>) -> String {
    format!("La pausa {} ya está guardada en config.toml.", account.map_or("general".into(), |name| format!("de {name}")))
}

/// El archivo ya la tenía, y no se ha podido volver a mirar.
pub fn pause_unchecked(account: Option<&str>, reason: &str) -> String {
    let who = account.unwrap_or("El copiado");
    format!("{who} está en pausa. Ya estaba guardada en config.toml, pero no se ha podido comprobar que siga ahí. Motivo: {reason}")
}

/// Quien no tiene puesta su pausa. Una seguidora puede estar parada por la general.
fn unpaused(account: Option<&str>) -> String {
    account.map_or("El copiado no está en pausa".into(), |name| format!("{name} no tiene puesta su pausa"))
}

/// La escribió el usuario, o se guardó cuando ya la había quitado y no se puede borrar.
pub fn pause_left_in_file(account: Option<&str>, reason: &str) -> String {
    format!(
        "{}, pero config.toml dice que está en pausa: al reiniciar el coordinador lo estará. Para evitarlo, antes de \
         reiniciar quita pausada = true. Motivo: {reason}",
        unpaused(account)
    )
}

pub fn resume_unchecked(account: Option<&str>, reason: &str) -> String {
    format!("{}, pero no se ha podido comprobar si config.toml dice que lo está. {reason}", unpaused(account))
}

/// Se cierra el coordinador sin saber cómo acaba de guardarse una pausa que el usuario ya quitó.
pub fn pause_may_stay(account: Option<&str>) -> String {
    format!(
        "{}, pero se estaba guardando: puede que config.toml diga que está en pausa, y entonces al reiniciar el \
         coordinador lo estará.",
        unpaused(account)
    )
}

/// Con puntos en los miles, coma y al menos dos decimales.
fn decimal(units: u64) -> String {
    let decimals = format!("{:08}", units % UNIT);
    let (first, rest) = decimals.split_at(2);
    let mut whole = (units / UNIT).to_string();
    for point in (1..whole.len()).rev().filter(|from_end| from_end % 3 == 0).map(|n| whole.len() - n).collect::<Vec<_>>() {
        whole.insert(point + whole.matches('.').count(), '.');
    }
    format!("{whole},{first}{}", rest.trim_end_matches('0'))
}

/// Para la consola.
pub fn text(notice: &Notice) -> String {
    match notice {
        Notice::NotCopied { position, slaves, reason } => {
            let accounts: Vec<String> = slaves.iter().map(|a| a.0.to_string()).collect();
            let place = if slaves.is_empty() { String::new() } else { format!(" en {}", accounts.join(", ")) };
            format!("Operación {} no copiada{place}: {}", position.0, why(*reason))
        }
        Notice::Rejected { trade, reason } => format!("La copia de {} no se abrió: {}", n(trade), why(*reason)),
        Notice::Unresolved { trade } => {
            format!("No se sabe si se abrió la copia de {}. La cuenta queda reservada hasta aclararlo", n(trade))
        }
        Notice::CloseUnconfirmed { trade, account } => format!(
            "La operación {} ya no aparece en la cuenta {}, pero su historial no confirma el cierre. Revísala",
            trade.position.0,
            account.0
        ),
        Notice::StillClosing { trade } => format!("La copia de {} sigue sin cerrarse. Se reintenta", n(trade)),
        Notice::CannotFinish { trade } => {
            format!("La copia de {} sigue abierta o no se puede comprobar: ciérrala en su terminal", n(trade))
        }
        Notice::StopsRejected { trade } => {
            format!("No se pudo cambiar el SL o TP de la copia de {}: conserva el anterior", n(trade))
        }
        Notice::ReductionRejected { trade } => {
            format!("No se pudo cerrar en parte la copia de {}: conserva su volumen", n(trade))
        }
        Notice::ReductionDeferred { trade } => {
            format!("Cierre parcial de {} aplazado: es menor que el mínimo del bróker", n(trade))
        }
        Notice::MasterGrew { trade } => format!("La maestra aumentó {}: las copias no aumentan", trade.position.0),
        Notice::LateCopy { trade } => {
            format!("Apareció una copia de {}, que ya había terminado. Se está cerrando", n(trade))
        }
        Notice::ForeignPosition { account, position } => {
            format!("La cuenta {} está ocupada por la posición {}, que no es del copiador", account.0, position.0)
        }
        Notice::TerminalDown { account } => format!("La cuenta {} no responde", account.0),
        Notice::TerminalUp { account } => format!("La cuenta {} está conectada", account.0),
        Notice::TradingOff { account } => format!(
            "La cuenta {} no permite operar: no recibe copias ni cambios de SL, TP o volumen. Revisa el trading \
             algorítmico y la autorización del EA",
            account.0
        ),
    }
}

/// La operación y la seguidora de su copia.
fn n(trade: &TradeId) -> String {
    format!("{} en {}", trade.position.0, slave(trade).0)
}

/// Cero si la operación no llegó a ninguna.
pub fn slave(trade: &TradeId) -> AccountId {
    trade.slave.unwrap_or(AccountId(0))
}

pub fn why(reason: Reason) -> &'static str {
    match reason {
        Reason::Settling => "ya estaba abierta al conectar",
        Reason::Gap => "apareció durante un corte",
        Reason::Late => "se abrió hace demasiado",
        Reason::StaleClock => "la hora del bróker va atrasada",
        Reason::SymbolNotConfigured => "el símbolo no está en la configuración",
        Reason::Paused => "se abrió con el copiado en pausa o justo al reanudarlo",
        Reason::MissingSpec => "faltan los datos del símbolo en alguna cuenta",
        Reason::ContractSize => "el tamaño de contrato es distinto",
        Reason::FillingMode => "el símbolo no admite los modos de ejecución del copiador",
        Reason::BelowMinimum => "el volumen queda por debajo del mínimo",
        Reason::AboveMaximum => "el volumen supera el máximo",
        Reason::SlaveNotFree => "la cuenta no está libre: tiene otra posición, no responde o no permite operar",
        Reason::Broker => "la rechazó el bróker",
        Reason::NotSent => "no se envió porque había caducado, el precio era peor o no llegaba, o la cuenta estaba ocupada",
        Reason::NoTrace => "no hay rastro de ella en la cuenta",
        Reason::ClosedByMaster => "se cerró en la maestra",
        Reason::ClosedInSlave => "se cerró en la seguidora",
        Reason::ClosedByUser => "la cerró el usuario desde el panel",
        Reason::FinishedByUser => "la dio por terminada el usuario",
    }
}

pub fn restore_error(error: &RestoreError) -> String {
    let RestoreError::AccountRemoved { trade, account } = error;
    format!(
        "la cuenta {} no está en la configuración, pero tiene sin terminar la operación {}. \
         Vuelve a añadirla hasta que se cierre",
        account.0, trade.position.0
    )
}

pub fn state(state: TradeState) -> &'static str {
    match state {
        TradeState::Ignored => "ignorada",
        TradeState::Discarded => "descartada",
        TradeState::Sent => "enviada",
        TradeState::Unknown => "dudosa",
        TradeState::Open => "abierta",
        TradeState::Closing => "cerrando",
        TradeState::Closed => "cerrada",
        TradeState::Rejected => "rechazada",
    }
}
