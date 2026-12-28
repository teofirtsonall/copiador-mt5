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
/// Recuperaciones seguidas sin poder guardarse antes de espaciarlas: cada una hace trabajar al EA.
const MAX_FAILURES: u32 = 3;
const SPACED_MS: u64 = 60_000;
/// Sin fotos válidas en este tiempo, pudo abrirse y cerrarse algo sin verlo.
const GAP_MS: u64 = 10_000;
/// Para creer la hora del bróker debe avanzar estas veces, en este tiempo y al paso del PC:
/// al sincronizar, MT5 da precios viejos.
const LIVE_ADVANCES: u32 = 5;
const LIVE_MS: u64 = 10_000;
const LIVE_TOLERANCE: i64 = 2_000;

#[derive(Default)]
pub struct Results {
    accounts: BTreeMap<AccountId, Watch>,
}

#[derive(Default)]
struct Watch {
    /// Hora del bróker menos la del PC.
    offset: Option<i64>,
    /// `None` tras una foto no válida.
    clock: Option<Clock>,
    /// Posiciones de la última foto válida, y su hora en el PC y en el contador de Windows.
    positions: BTreeSet<PositionId>,
    seen: Option<(i64, u64)>,
    /// Cerradas sin resultado: desde cuándo buscarlas y cuántas veces se ha hecho en esta conexión.
    pending: BTreeMap<PositionId, (i64, u32)>,
    /// Desde cuándo pudo cerrarse algo sin verlo, y aún no se ha pedido.
    missed: Option<i64>,
    /// Lo mismo, ya pedido y sin guardar. Se guarda entero o nada: guardar una parte adelantaría
    /// la última conocida del registro y, si se corta, el resto no se volvería a pedir.
    recovering: Option<i64>,
    recovered: Vec<ClosedPosition>,
    /// Ya se guardó una entera: la primera cubre todo lo anterior a este arranque.
    complete: bool,
    /// Recuperaciones seguidas que no se han podido guardar.
    failures: u32,
    /// La última petición, y si aún no ha llegado `done`. Otra haría empezar de nuevo al EA.
    asked_at: Option<u64>,
    waiting: bool,
}

/// La hora del bróker desde que avanza al paso del PC.
struct Clock {
    server_time: i64,
    /// Hora del bróker y contador de Windows al empezar.
    start: (i64, u64),
    advances: u32,
    offset: Option<i64>,
}

impl Clock {
    fn new(server_time: i64, now: u64, unix: i64) -> Clock {
        Clock { server_time, start: (server_time, now), advances: 0, offset: offset(server_time, unix) }
    }

    /// El desfase, si ya se puede creer. Lo que no encaje obliga a empezar de nuevo.
    fn advance(&mut self, server_time: i64, now: u64, unix: i64) -> Option<i64> {
        if server_time == self.server_time {
            return None;
        }
        let elapsed = now.saturating_sub(self.start.1);
        let steady = server_time > self.server_time
            && (server_time - self.start.0 - elapsed as i64).abs() <= LIVE_TOLERANCE
            && offset(server_time, unix) == self.offset;
        if !steady {
            *self = Clock::new(server_time, now, unix);
            return None;
        }
        self.server_time = server_time;
        self.advances += 1;
        self.offset.filter(|_| self.advances >= LIVE_ADVANCES && elapsed >= LIVE_MS)
    }
}

/// Diferencia horaria con el bróker, a media hora. `None` si pasa de 14 horas: su hora está parada.
pub fn offset(server_time: i64, unix: i64) -> Option<i64> {
    let rounded = (server_time - unix + HALF_HOUR / 2).div_euclid(HALF_HOUR) * HALF_HOUR;
    (rounded.abs() <= 14 * HOUR).then_some(rounded)
}

impl Results {
    /// Conexión nueva: se recupera lo que se cerró sin verlo. `last_closed` y `offset` son los del registro.
    pub fn connected(&mut self, account: AccountId, last_closed: Option<i64>, offset: Option<i64>, unix: i64) {
        let watch = self.accounts.entry(account).or_default();
        watch.offset = watch.offset.or(offset);
        watch.clock = None;
        watch.pending.values_mut().for_each(|(_, tries)| *tries = 0);
        let unknown = last_closed.map_or(unix - FIRST_TIME, |at| at - DAY);
        watch.missed = [watch.missed, watch.recovering.take(), Some(unknown)].into_iter().flatten().min();
        watch.recovered.clear();
        watch.asked_at = None;
        watch.waiting = false;
    }

    pub fn offset(&self, account: AccountId) -> Option<i64> {
        self.accounts.get(&account)?.offset
    }

    /// Ya se guardó lo que esa cuenta cerró sin verlo antes de su primera conexión.
    pub fn recovered(&self, account: AccountId) -> bool {
        self.accounts.get(&account).is_some_and(|w| w.complete)
    }

    /// Lo que hay que pedir tras esta foto. `now` es el contador de Windows y `unix`, la hora del PC.
    pub fn snapshot(&mut self, account: AccountId, snapshot: &Snapshot, now: u64, unix: i64) -> Option<ToTerminal> {
        let watch = self.accounts.entry(account).or_default();
        if !snapshot.valid {
            watch.clock = None;
            return None;
        }
        let cut = watch.clock.is_none();
        let clock = watch.clock.get_or_insert_with(|| Clock::new(snapshot.server_time, now, unix));
        watch.offset = clock.advance(snapshot.server_time, now, unix).or(watch.offset);

        let positions: BTreeSet<PositionId> = snapshot.positions.iter().map(|p| p.id).collect();
        if let Some((seen, at)) = watch.seen.replace((unix, now)) {
            let since = seen - MARGIN;
            if cut || now.saturating_sub(at) > GAP_MS {
                watch.missed = Some(watch.missed.map_or(since, |missed| missed.min(since)));
            }
            for id in watch.positions.difference(&positions) {
                watch.pending.entry(*id).or_insert((since, 0));
            }
        }
        watch.pending.retain(|id, _| !positions.contains(id)); // MT5 aún estaba sincronizando
        watch.positions = positions;

        let offset = watch.offset?; // sin él no se sabría a qué hora se cerraron
        if watch.waiting {
            return None;
        }
        let missed = watch.missed.into_iter().chain(watch.recovering).min(); // si seguía ahí, no se pudo guardar
        let due = missed.is_some() || watch.pending.values().any(|(_, tries)| *tries < MAX_TRIES);
        let pause = if watch.failures < MAX_FAILURES { REPEAT_MS } else { SPACED_MS };
        if !due || watch.asked_at.is_some_and(|at| now.saturating_sub(at) < pause) {
            return None;
        }
        let since = watch.pending.values().map(|(since, _)| *since).chain(missed).min()?;
        watch.pending.values_mut().for_each(|(_, tries)| *tries += 1);
        (watch.missed, watch.recovering) = (None, missed);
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
        if watch.recovering.is_none() {
            return Some((watch.offset?, positions));
        }
        watch.recovered.extend(positions);
        let recovered = done.then(|| std::mem::take(&mut watch.recovered))?;
        watch.failures += 1; // hasta que `closed` confirme que se guardó
        Some((watch.offset?, recovered))
    }

    /// Lo que devolvió `received` ya está guardado. Sin esto, se vuelve a pedir.
    pub fn closed(&mut self, account: AccountId, positions: &[ClosedPosition]) {
        let watch = self.accounts.entry(account).or_default();
        watch.complete |= watch.recovering.is_some();
        (watch.recovering, watch.failures) = (None, 0);
        for position in positions {
            watch.pending.remove(&PositionId(position.id.0));
        }
    }
}
