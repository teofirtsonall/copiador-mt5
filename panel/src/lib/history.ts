import type { Operation, OperationSide, PanelState } from "@/lib/types";

import { copyPosition, foreign } from "./operar";

export type Period = "today" | "5d" | "30d";

/** Lo que enseña una cuenta en la fila de un día. El dinero, en céntimos enteros: sumado así, siempre cuadra. */
export type Cell =
  | { kind: "closed"; cents: number }
  /** Cerró, pero otro día: allí cuenta. */
  | { kind: "other_day"; day: string }
  /** `unconfirmed`: el copiador aún no sabe si se abrió. */
  | { kind: "open" | "unconfirmed" | "not_copied" | "no_data" };

/** Una operación en un día. En `cells` faltan las cuentas que no participaron. */
export type Row = { operation: Operation; cells: Record<string, Cell> };
/** `totals`: céntimos por cuenta. */
export type Day = { day: string; rows: Row[]; totals: Record<string, number> };

// --- Días del PC ---

/** El día del PC, como 2026-12-24. */
export function dayOf(at: number): string {
  const date = new Date(at);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
}

const parts = (day: string) => day.split("-").map(Number);

export function startOf(day: string): number {
  const [year, month, date] = parts(day);
  return new Date(year, month - 1, date).getTime();
}

/** El principio de otro día. Con fechas y no con 24 horas: los de cambio de hora tienen 23 o 25. */
const startIn = (now: Date, days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days).getTime();

const WEEK = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];
const MONTH = new Intl.DateTimeFormat("es-ES", { month: "short" });

/** «Hoy» o «Mié 23», con el mes si hace 30 días o más. */
export function dayName(day: string, now: Date): string {
  const at = new Date(startOf(day));
  if (day === dayOf(now.getTime())) return "Hoy";
  return `${WEEK[at.getDay()]} ${at.getDate()}${at.getTime() < startIn(now, -29) ? ` ${MONTH.format(at)}` : ""}`;
}

// --- Reparto por días ---

const closedOn = ({ status, closed_at, profit }: OperationSide): string | null =>
  status === "closed" && closed_at !== null && profit !== null ? dayOf(closed_at) : null;

function cell(side: OperationSide, day: string, own: boolean): Cell {
  const closed = closedOn(side);
  if (closed) return closed === day ? { kind: "closed", cents: Math.round(side.profit! * 100) } : { kind: "other_day", day: closed };
  if (side.status === "open") return { kind: side.position === null && !own ? "unconfirmed" : "open" };
  return { kind: side.status === "not_copied" ? "not_copied" : "no_data" };
}

/**
 * Cada resultado, en el día en que se cerró. Lo abierto sale hoy y no suma; lo que no tiene ni una cosa
 * ni la otra, el día en que se abrió. Los días van del más antiguo al más reciente, y sus filas al revés.
 */
export function byDay(ops: Operation[], now: Date = new Date()): Day[] {
  const days = new Map<string, Day>();
  for (const operation of [...ops].sort((a, b) => b.opened_at - a.opened_at)) {
    const { sides } = operation;
    const when = new Set(sides.map(closedOn).filter((day) => day !== null));
    if (sides.some((s) => s.status === "open")) when.add(dayOf(now.getTime()));
    if (!when.size) when.add(dayOf(operation.opened_at));
    for (const day of when) {
      const { rows, totals } = days.get(day) ?? days.set(day, { day, rows: [], totals: {} }).get(day)!;
      const cells = Object.fromEntries(sides.map((s) => [s.account, cell(s, day, s.account === operation.account)]));
      rows.push({ operation, cells });
      for (const [account, c] of Object.entries(cells)) {
        if (c.kind === "closed") totals[account] = (totals[account] ?? 0) + c.cents;
      }
    }
  }
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
}

/** Céntimos por cuenta en esos días. */
export function sum(days: Day[]): Record<string, number> {
  const total: Record<string, number> = {};
  for (const [account, cents] of days.flatMap((d) => Object.entries(d.totals))) total[account] = (total[account] ?? 0) + cents;
  return total;
}

export const totalOf = (totals: Record<string, number>, accounts: string[]): number => accounts.reduce((n, a) => n + (totals[a] ?? 0), 0);

// --- Periodos ---

const ENOUGH = 5;
/** Días que se piden, hasta reunir cinco con operaciones. Con 366, un cambio de hora pasaría del límite. */
const SPANS = [30, 90, 365];

/** Los últimos `days` días naturales, con hoy. */
export const lookBack = (days: number, now: Date): { from: number; to: number } => ({ from: startIn(now, 1 - days), to: startIn(now, 1) });

/**
 * Hoy, los últimos 30 días naturales o los últimos 5 con operaciones. `since` es desde cuándo se pidieron
 * `ops`: de los días anteriores solo hay trozos, y no cuentan.
 */
export function range(period: Period, now: Date, ops: Operation[], since = -Infinity): { from: number; to: number } {
  if (period !== "5d") return lookBack(period === "today" ? 1 : 30, now);
  const { from, to } = lookBack(1, now);
  const starts = byDay(ops, now).map((d) => startOf(d.day)).filter((at) => at >= since && at < to);
  return { from: starts.slice(-ENOUGH)[0] ?? from, to };
}

/** Cuántos días hay que pedir para enseñar ese periodo, con lo que ya se sabe. */
export function wider(period: Period, now: Date, known: { operations: Operation[]; days: number } | null): number {
  if (!known) return SPANS[0];
  if (period !== "5d") return known.days;
  const { from, to } = lookBack(known.days, now);
  const found = byDay(known.operations, now).filter((d) => startOf(d.day) >= from && startOf(d.day) < to).length;
  return found >= ENOUGH ? known.days : SPANS.find((n) => n > known.days) ?? known.days;
}

// --- Lo que solo sabe el estado ---

const NOTHING = { volume: null, price: null, close_price: null, closed_at: null, profit: null, closed_by: null, delay_ms: null, reason: null };

/** Corrige y completa el historial con lo que cada cuenta tiene abierto ahora. */
export function withState(ops: Operation[], state: PanelState): Operation[] {
  const find = (account: string, position: string | null) =>
    state.accounts.find((a) => a.account === account)?.positions.find((p) => p.id === position);
  const known = new Set<string>();
  const list = ops.map((op): Operation => {
    known.add(`${op.account} ${op.position}`);
    const sides = op.sides.map((side) => {
      known.add(`${side.account} ${side.position}`);
      return side.status === "no_data" && find(side.account, side.position) ? { ...side, status: "open" as const } : side;
    });
    return { ...op, sides };
  });
  for (const account of state.accounts) {
    // Con una copia sin confirmar, una posición desconocida puede ser esa copia.
    const doubtful = state.copies.some((c) => c.account === account.account && c.status === "unconfirmed");
    const own = account.role === "master" ? account.positions : doubtful ? [] : foreign(state, account);
    for (const { id, symbol, side, opened_at, volume, price } of own) {
      if (known.has(`${account.account} ${id}`)) continue;
      const sides: OperationSide[] = [{ ...NOTHING, account: account.account, position: id, status: "open", volume, price }];
      for (const copy of account.role === "master" ? state.copies.filter((c) => c.master === id) : []) {
        const position = copyPosition(state, copy);
        const status = position ? "open" : copy.status !== "not_copied" ? "open" : copy.position === null ? "not_copied" : "no_data";
        sides.push({
          ...NOTHING, account: copy.account, position: copy.position, status, volume: position?.volume ?? null, price: position?.price ?? null, reason: copy.reason,
        });
      }
      list.push({
        position: id, account: account.account, symbol, side, opened_at: opened_at ?? state.at, kind: account.role === "master" ? "master" : "foreign", sides,
      });
    }
  }
  return list.sort((a, b) => b.opened_at - a.opened_at);
}

/** Falta un resultado que puede estar al llegar: MT5 tarda unos instantes en darlo tras cada cierre. */
export function unsettled(ops: Operation[], state: PanelState): boolean {
  const open = new Set(state.accounts.flatMap((a) => a.positions.map((p) => `${a.account} ${p.id}`)));
  return ops.some((op) => op.sides.some((s) => (s.status === "no_data" || s.status === "open") && !open.has(`${s.account} ${s.position}`)));
}

/** Cambia cuando se abre o se cierra algo en una cuenta: hay que volver a preguntar. */
export const signature = (state: PanelState): string =>
  JSON.stringify([state.accounts.map((a) => [a.account, a.positions.map((p) => p.id)]), state.copies.map((c) => [c.master, c.account, c.position])]);

// --- Motivos ---

export const NO_REASON = "No se sabe el motivo.";

const REASONS = new Map([
  ["Settling", "Ya estaba abierta cuando se conectó el copiador, y solo se copian las nuevas."],
  ["Gap", "Se abrió durante un corte de la maestra, y al volver ya era tarde para copiarla."],
  ["Late", "La copia llegó tarde: habían pasado más de 3 segundos desde que se abrió en la maestra."],
  ["StaleClock", "Su hora no cuadraba con la del bróker, y no se podía saber si llegaba a tiempo."],
  ["SymbolNotConfigured", "Ese símbolo no está entre los que se copian."],
  ["MissingSpec", "Faltaban los datos de ese símbolo en alguna de las cuentas."],
  ["ContractSize", "El contrato de ese símbolo no es del mismo tamaño en las dos cuentas."],
  ["FillingMode", "La cuenta no admite para ese símbolo el tipo de orden que usa el copiador."],
  ["BelowMinimum", "Con ese lotaje salía menos del mínimo que admite el bróker."],
  ["AboveMaximum", "Con ese lotaje salía más del máximo que admite el bróker."],
  ["SlaveNotFree", "No había sitio: ya tenía otra operación abierta, no respondía o no podía operar. Cada seguidora lleva solo una a la vez."],
  ["Broker", "La rechazó el bróker."],
  ["NotSent", "No se llegó a enviar: el precio ya era peor, había pasado el momento o la cuenta estaba ocupada."],
  ["NoTrace", "Se envió, pero nunca apareció en la cuenta."],
  ["ClosedByMaster", "Se cerró porque cerró la maestra."],
  ["ClosedInSlave", "Se cerró en la propia seguidora."],
  ["FinishedByUser", "La diste por terminada."],
  ["Off", "El copiador estaba apagado."],
]);

/** El motivo (`Reason` en core/src/types.rs, u `Off`) en una frase. */
export const reasonText = (reason: string | null): string => REASONS.get(reason ?? "") ?? NO_REASON;

// --- Barras ---

/** Del menor al mayor, siempre con el cero, en pasos de 1, 2 o 5. En céntimos. */
export function scaleOf(values: number[]): { lo: number; hi: number; step: number } {
  const [min, max] = [Math.min(0, ...values), Math.max(0, ...values)];
  if (min === max) return { lo: 0, hi: 1000, step: 1000 };
  const rough = (max - min) / 3.5;
  const unit = 10 ** Math.floor(Math.log10(rough));
  const step = Math.max(1, [1, 2, 5, 10].map((n) => n * unit).find((n) => n >= rough)!);
  return { lo: Math.floor(min / step) * step + 0, hi: Math.ceil(max / step) * step, step };
}
