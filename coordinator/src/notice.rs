//! Los avisos, en palabras.

use copier_core::{AccountId, Notice, Reason, RestoreError, TradeId, TradeState};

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
