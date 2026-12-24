//! Resultado de las posiciones cerradas: qué pedir a cada terminal, cuándo y con qué desfase horario.
//!
//! Las horas del EA son del bróker; las de aquí y las del registro, del PC.

use std::collections::{BTreeMap, BTreeSet};

use copier_core::{AccountId, PositionId, Snapshot};

use crate::protocol::{ClosedPosition, ToTerminal};

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;
const HALF_HOUR: i64 = HOUR / 2;
/// Lo que se recupera de una cuenta de la que no se sabe nada.
const FIRST_TIME: i64 = 30 * DAY;
/// Margen antes de la última foto con la posición: el desfase se redondea y puede cambiar una hora.
const MARGIN: i64 = 2 * HOUR;
const REPEAT_MS: u64 = 2_000;
const MAX_TRIES: u32 = 30;
/// Un avance mayor de la hora del bróker, o tras más tiempo sin fotos, puede acabar en un precio viejo.
const LIVE_MS: u64 = 60_000;

#[derive(Default)]
pub struct Results {
    accounts: BTreeMap<AccountId, Watch>,
}

#[derive(Default)]
struct Watch {
    /// Hora del bróker menos la del PC.
    offset: Option<i64>,
    /// Hora del bróker en la foto válida anterior de esta racha, y cuándo llegó.
    clock: Option<(i64, u64)>,
    /// Posiciones de la última foto válida y su hora.
    positions: BTreeSet<PositionId>,
    seen: i64,
    /// Cerradas sin resultado: desde cuándo buscarlas y cuántas veces se ha hecho en esta conexión.
    pending: BTreeMap<PositionId, (i64, u32)>,
    last_closed: Option<i64>,
    /// Falta lo que se cerró sin verlo. Se guarda entero o nada: guardar una parte adelantaría
    /// `last_closed` y, si se corta, el resto no se volvería a pedir.
    recovering: bool,
    recovered: Vec<ClosedPosition>,
    /// La última petición, y si aún no ha llegado `done`. Otra haría empezar de nuevo al EA.
    asked_at: Option<u64>,
    waiting: bool,
}

/// Diferencia horaria con el bróker, a media hora. `None` si pasa de 14 horas: su hora está parada.
pub fn offset(server_time: i64, unix: i64) -> Option<i64> {
    let rounded = (server_time - unix + HALF_HOUR / 2).div_euclid(HALF_HOUR) * HALF_HOUR;
    (rounded.abs() <= 14 * HOUR).then_some(rounded)
}

impl Results {
    /// Conexión nueva: se recupera lo que se cerró sin verlo. `last_closed` y `offset` son los del registro.
    pub fn connected(&mut self, account: AccountId, last_closed: Option<i64>, offset: Option<i64>) {
        let watch = self.accounts.entry(account).or_default();
        watch.offset = watch.offset.or(offset);
        watch.clock = None;
        watch.pending.values_mut().for_each(|(_, tries)| *tries = 0);
        watch.last_closed = last_closed;
        watch.recovering = true;
        watch.recovered.clear();
        watch.asked_at = None;
        watch.waiting = false;
    }

    pub fn offset(&self, account: AccountId) -> Option<i64> {
        self.accounts.get(&account)?.offset
    }

    /// Lo que hay que pedir tras esta foto. `now` es el contador de Windows y `unix`, la hora del PC.
    pub fn snapshot(&mut self, account: AccountId, snapshot: &Snapshot, now: u64, unix: i64) -> Option<ToTerminal> {
        let watch = self.accounts.entry(account).or_default();
        if !snapshot.valid {
            watch.clock = None;
            return None;
        }
        if let Some((server_time, at)) = watch.clock.replace((snapshot.server_time, now)) {
            let advance = snapshot.server_time - server_time;
            if now.saturating_sub(at) <= LIVE_MS && (1..=LIVE_MS as i64).contains(&advance) {
                watch.offset = offset(snapshot.server_time, unix).or(watch.offset);
            }
        }

        let positions: BTreeSet<PositionId> = snapshot.positions.iter().map(|p| p.id).collect();
        for id in watch.positions.difference(&positions) {
            watch.pending.entry(*id).or_insert((watch.seen - MARGIN, 0));
        }
        watch.pending.retain(|id, _| !positions.contains(id)); // MT5 aún estaba sincronizando
        watch.positions = positions;
        watch.seen = unix;

        let offset = watch.offset?; // sin él no se sabría a qué hora se cerraron
        let due = watch.recovering || watch.pending.values().any(|(_, tries)| *tries < MAX_TRIES);
        if !due || watch.waiting || watch.asked_at.is_some_and(|at| now.saturating_sub(at) < REPEAT_MS) {
            return None;
        }
        let missed = watch.recovering.then(|| watch.last_closed.map_or(unix - FIRST_TIME, |at| at - DAY));
        let since = watch.pending.values().map(|(since, _)| *since).chain(missed).min()?;
        watch.pending.values_mut().for_each(|(_, tries)| *tries += 1);
        watch.asked_at = Some(now);
        watch.waiting = true;
        Some(ToTerminal::ClosedSince { since: (since + offset).max(0) })
    }

    /// Llegó un `closed`. Devuelve lo que ya se puede guardar, con su desfase.
    pub fn received(
        &mut self,
        account: AccountId,
        positions: Vec<ClosedPosition>,
        done: bool,
    ) -> Option<(i64, Vec<ClosedPosition>)> {
        let watch = self.accounts.get_mut(&account)?;
        watch.waiting = !done;
        if !watch.recovering {
            return Some((watch.offset?, positions));
        }
        watch.recovered.extend(positions);
        let recovered = done.then(|| std::mem::take(&mut watch.recovered))?;
        Some((watch.offset?, recovered))
    }

    /// Lo que devolvió `received` ya está guardado. Sin esto, se vuelve a pedir.
    pub fn closed(&mut self, account: AccountId, positions: &[ClosedPosition]) {
        let watch = self.accounts.entry(account).or_default();
        watch.recovering = false;
        for position in positions {
            watch.pending.remove(&PositionId(position.id.0));
        }
    }
}
