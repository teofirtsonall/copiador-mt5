use std::collections::BTreeMap;

use crate::types::{Snapshot, SymbolSpec};

/// Sin una foto válida en este tiempo, la terminal se considera caída.
const DOWN_MS: u64 = 3_000;
const SETTLE_MS: u64 = 5_000;

/// Lo que se sabe de una terminal conectada.
#[derive(Clone, Debug, Default)]
pub struct Link {
    connected: bool,
    seq: u64,
    last: Option<Snapshot>,
    last_valid: u64,
    /// Inicio de la racha actual de fotos válidas.
    valid_since: u64,
    /// Hora del bróker al empezar la racha: hace falta un precio posterior.
    first_price: i64,
    settled: bool,
    /// Lo último que se avisó sobre si está disponible.
    pub up: Option<bool>,
    /// Ya se avisó de que no permite operar.
    pub trading_off: bool,
    pub specs: BTreeMap<String, SymbolSpec>,
}

impl Link {
    pub fn connect(&mut self) {
        *self = Link { connected: true, up: self.up, trading_off: self.trading_off, ..Link::default() };
    }

    pub fn disconnect(&mut self) {
        *self = Link { up: self.up, trading_off: self.trading_off, ..Link::default() };
    }

    /// Devuelve `false` si la foto no aporta nada: repetida, atrasada o sin conexión.
    /// Los plazos cuentan desde que se hizo la foto, no desde que llegó.
    pub fn receive(&mut self, now: u64, snapshot: Snapshot) -> bool {
        if !self.connected || snapshot.seq <= self.seq {
            return false;
        }
        self.seq = snapshot.seq;
        if !snapshot.valid {
            self.last = None;
            self.settled = false;
            return true;
        }
        let taken_at = snapshot.taken_at.min(now);
        if self.view(taken_at).is_none() {
            self.valid_since = taken_at;
            self.first_price = snapshot.server_time;
            self.settled = false;
        } else if taken_at.saturating_sub(self.valid_since) >= SETTLE_MS && snapshot.server_time > self.first_price {
            self.settled = true;
        }
        self.last_valid = taken_at;
        self.last = Some(snapshot);
        true
    }

    /// La última foto, si es válida y la terminal no está caída.
    pub fn view(&self, now: u64) -> Option<&Snapshot> {
        self.last.as_ref().filter(|_| now.saturating_sub(self.last_valid) <= DOWN_MS)
    }

    /// Duración de la racha actual de fotos válidas, contada como pronto desde `since`.
    pub fn valid_time_since(&self, since: u64) -> u64 {
        self.last_valid.saturating_sub(since.max(self.valid_since))
    }

    pub fn settled(&self) -> bool {
        self.settled
    }

    pub fn last_valid(&self) -> u64 {
        self.last_valid
    }
}
