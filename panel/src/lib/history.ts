import type { Account, Copy, Operation, OperationSide, PanelState } from "@/lib/types";

import { listed } from "./format";
import { openIn } from "./live";
import { copyPosition, foreign } from "./operar";

/**
 * Un lado con lo que añade el estado. `earlier`: cerró antes de los días que se han pedido.
 * `unconfirmed`: no se sabe si se abrió, o si sigue abierta.
 */
export type SideView = Omit<OperationSide, "status"> & { status: OperationSide["status"] | "earlier" | "unconfirmed" };
export type OperationView = Omit<Operation, "sides"> & { sides: SideView[] };

export type Period = "today" | "5d" | "30d";

/** Lo que enseña una cuenta en la fila de un día. El dinero, en céntimos enteros: sumado así, siempre cuadra. */
export type Cell =
  | { kind: "closed"; cents: number }
  /** Cerró, pero otro día: allí cuenta. */
  | { kind: "other_day"; day: string }
  | { kind: "open" | "unconfirmed" | "earlier" | "not_copied" | "no_data" };

/** Una operación en un día. En `cells` faltan las cuentas que no participaron. */
export type Row = { operation: OperationView; cells: Record<string, Cell> };
/** Céntimos por cuenta, y cuántos resultados le faltan. Una cuenta sin ninguno conocido no está en `totals`. */
export type Sums = { totals: Record<string, number>; missing: Record<string, number> };
export type Day = Sums & { day: string; rows: Row[] };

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

/** El principio del día siguiente. */
export const endOf = (day: string): number => startIn(new Date(startOf(day)), 1);

const WEEK = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];
const MONTH = new Intl.DateTimeFormat("es-ES", { month: "short" });

/** «Hoy» o «Mié 23», con el mes si hace 30 días o más. */
export function dayName(day: string, now: Date): string {
  const at = new Date(startOf(day));
  if (day === dayOf(now.getTime())) return "Hoy";
  return `${WEEK[at.getDay()]} ${at.getDate()}${at.getTime() < startIn(now, -29) ? ` ${MONTH.format(at)}` : ""}`;
}

// --- Reparto por días ---

const closedOn = ({ status, closed_at, profit }: SideView): string | null =>
  status === "closed" && closed_at !== null && profit !== null ? dayOf(closed_at) : null;

function cell(side: SideView, day: string, own: boolean): Cell {
  const closed = closedOn(side);
  if (closed) return closed === day ? { kind: "closed", cents: Math.round(side.profit! * 100) } : { kind: "other_day", day: closed };
  if (side.status === "open") return { kind: side.position === null && !own ? "unconfirmed" : "open" };
  return { kind: side.status === "closed" ? "no_data" : side.status };
}

/**
 * Cada resultado, en el día en que se cerró. Lo abierto sale hoy y no suma; lo que no tiene ni una cosa
 * ni la otra, el día en que se abrió. Los días van del más antiguo al más reciente, y sus filas al revés.
 */
export function byDay(ops: OperationView[], now: Date = new Date()): Day[] {
  const days = new Map<string, Day>();
  for (const operation of [...ops].sort((a, b) => b.opened_at - a.opened_at)) {
    const { sides } = operation;
    const when = new Set(sides.map(closedOn).filter((day) => day !== null));
    if (sides.some((s) => s.status === "open" || s.status === "unconfirmed")) when.add(dayOf(now.getTime()));
    if (!when.size) when.add(dayOf(operation.opened_at));
    for (const day of when) {
      const { rows, totals, missing } = days.get(day) ?? days.set(day, { day, rows: [], totals: {}, missing: {} }).get(day)!;
      const cells = Object.fromEntries(sides.map((s) => [s.account, cell(s, day, s.account === operation.account)]));
      rows.push({ operation, cells });
      for (const [account, c] of Object.entries(cells)) {
        if (c.kind === "closed") totals[account] = (totals[account] ?? 0) + c.cents;
        if (c.kind === "no_data") missing[account] = (missing[account] ?? 0) + 1;
      }
    }
  }
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
}

/** Los que caen en `[from, to)`. */
export const within = (days: Day[], from: number, to: number): Day[] => days.filter((d) => startOf(d.day) >= from && startOf(d.day) < to);

/** Las de esos días, sin repetir: una cerrada en dos días tiene dos filas, pero es una. */
export const operationsIn = (days: Day[]): OperationView[] => [...new Set(days.flatMap((d) => d.rows.map((r) => r.operation)))];

/** En cuántas participó una cuenta: las de la maestra que le tocaban, las que copió y las abiertas a mano. */
export function counts(operations: OperationView[], account: string): { all: number; copies: number; copied: number; manual: number } {
  const own = operations.flatMap((op) => op.sides.filter((s) => s.account === account).map((s) => ({ kind: op.kind, copied: s.status !== "not_copied" })));
  const copies = own.filter((s) => s.kind === "master");
  return { all: own.length, copies: copies.length, copied: copies.filter((s) => s.copied).length, manual: own.length - copies.length };
}

/** Lo que aún puede faltar por no haberse recuperado. */
export function lacking(accounts: Account[]): string {
  const [here, away] = [true, false].map((up) => accounts.filter((a) => !a.recovered && a.up === up).map((a) => a.name));
  return [here.length ? "Recuperando el historial de MT5…" : "", away.length ? `Falta conectar ${listed(away)}: puede haber operaciones suyas.` : ""].filter(Boolean).join(" ");
}

/** Las de esos días, juntas. Una operación con filas en dos días no pierde el mismo resultado dos veces. */
export function sum(days: Day[]): Sums {
  const total: Sums = { totals: {}, missing: {} };
  for (const [account, cents] of days.flatMap((d) => Object.entries(d.totals))) total.totals[account] = (total.totals[account] ?? 0) + cents;
  const cells = new Map(days.flatMap((d) => d.rows).map((r) => [r.operation, r.cells]));
  for (const [account, c] of [...cells.values()].flatMap((own) => Object.entries(own))) {
    if (c.kind === "no_data") total.missing[account] = (total.missing[account] ?? 0) + 1;
  }
  return total;
}

/** Lo que suman esas cuentas y los resultados que faltan. `cents` va vacío si no se conoce ninguno. */
export function known({ totals, missing }: Sums, accounts: string[]): { cents: number | null; missing: number } {
  const lost = totalOf(missing, accounts);
  return { cents: lost && !accounts.some((a) => a in totals) ? null : totalOf(totals, accounts), missing: lost };
}

export const totalOf = (totals: Record<string, number>, accounts: string[]): number => accounts.reduce((n, a) => n + (totals[a] ?? 0), 0);

// --- Periodos ---

const ENOUGH = 5;
/** Días que se piden, hasta reunir cinco con operaciones. Con 366, un cambio de hora pasaría del límite. */
export const YEAR = 365;
const SPANS = [30, 90, YEAR];

/** Los últimos `days` días naturales, con hoy. */
export const lookBack = (days: number, now: Date): { from: number; to: number } => ({ from: startIn(now, 1 - days), to: startIn(now, 1) });

/**
 * Hoy, los últimos 30 días naturales o los últimos 5 con operaciones. `since` es desde cuándo se pidieron
 * `ops`: de los días anteriores solo hay trozos, y no cuentan.
 */
export function range(period: Period, now: Date, ops: OperationView[], since = -Infinity): { from: number; to: number } {
  if (period !== "5d") return lookBack(period === "today" ? 1 : 30, now);
  const { from, to } = lookBack(1, now);
  const starts = byDay(ops, now).map((d) => startOf(d.day)).filter((at) => at >= since && at < to);
  return { from: starts.slice(-ENOUGH)[0] ?? from, to };
}

/** Cuántos días hay que pedir para enseñar ese periodo, con lo que ya se sabe. */
export function wider(period: Period, now: Date, known: { operations: OperationView[]; days: number } | null): number {
  if (!known) return SPANS[0];
  if (period !== "5d") return known.days;
  const { from, to } = lookBack(known.days, now);
  const found = byDay(known.operations, now).filter((d) => startOf(d.day) >= from && startOf(d.day) < to).length;
  return found >= ENOUGH ? known.days : SPANS.find((n) => n > known.days) ?? known.days;
}

// --- Lo que solo sabe el estado ---

const NOTHING = { volume: null, price: null, close_price: null, closed_at: null, profit: null, closed_by: null, delay_ms: null, reason: null };

/** Lo que cuesta a MT5 dar un resultado y al panel dejar de preguntar por él. */
const SETTLE_MS = 65_000;

/** Falta su resultado, pero acaba de cerrar y puede estar al llegar. Sin conexión, el tiempo no pasa. */
export function awaited(op: OperationView, side: SideView, state: PanelState, gone: Record<string, number>): boolean {
  if (side.status !== "no_data" && side.status !== "open") return false;
  const key = `${side.account} ${side.position}`;
  return !openIn(state).has(key) && Math.max(op.opened_at, gone[key] ?? 0, ...op.sides.map((s) => s.closed_at ?? 0)) > state.at - SETTLE_MS;
}

export const unsettled = (ops: OperationView[], state: PanelState, gone: Record<string, number>): boolean =>
  ops.some((op) => op.sides.some((side) => awaited(op, side, state, gone)));

/** Acaba de cerrarse algo que el registro aún no da de ninguna forma: lo que se abrió otro día no sale hasta tener su resultado. */
export function unseen(ops: OperationView[], state: PanelState, gone: Record<string, number>): boolean {
  const known = new Set(ops.flatMap((op) => op.sides.map((s) => `${s.account} ${s.position}`)));
  return Object.entries(gone).some(([key, at]) => at > state.at - SETTLE_MS && !known.has(key));
}

/** Corrige y completa el historial, pedido desde `from`, con lo que cada cuenta tiene abierto ahora. */
export function withState(ops: Operation[], state: PanelState, from: number, gone: Record<string, number>): OperationView[] {
  const find = (account: string, position: string | null) =>
    state.accounts.find((a) => a.account === account)?.positions.find((p) => p.id === position);
  const known = new Set<string>();
  const doubt = (master: string, account: string) => state.copies.some((c) => c.master === master && c.account === account && c.status === "unconfirmed");
  const list = ops.map((op): OperationView => {
    known.add(`${op.account} ${op.position}`);
    const sides = op.sides.map((side): SideView => {
      known.add(`${side.account} ${side.position}`);
      if (side.status !== "no_data" && side.status !== "open") return side;
      if (op.kind === "master" && doubt(op.position, side.account)) return { ...side, status: "unconfirmed" };
      return find(side.account, side.position) ? { ...side, status: "open" } : side;
    });
    return { ...op, sides };
  });
  for (const account of state.accounts) {
    // Con una copia sin confirmar, una posición desconocida puede ser esa copia.
    const doubtful = state.copies.some((c) => c.account === account.account && c.status === "unconfirmed");
    const own = account.role === "master" ? account.positions : doubtful ? [] : foreign(state, account);
    for (const { id, symbol, side, opened_at, volume, price } of own) {
      if (known.has(`${account.account} ${id}`)) continue;
      const sides: SideView[] = [{ ...NOTHING, account: account.account, position: id, status: "open", volume, price }];
      for (const copy of account.role === "master" ? state.copies.filter((c) => c.master === id) : []) {
        const position = copyPosition(state, copy);
        // Lo que cierra en esos días viene en el historial, salvo que acabe de cerrar.
        const closed = opened_at !== null && opened_at < from && !(`${copy.account} ${copy.position}` in gone) ? "earlier" : "no_data";
        const status = copy.status === "unconfirmed" ? "unconfirmed" : position || copy.status !== "not_copied" ? "open" : copy.position === null ? "not_copied" : closed;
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

/** De una copia, lo que cambia el historial. Un SL que se mueve sin parar aplazaría la consulta una y otra vez. */
const settled = ({ status }: Copy) => (status === "unconfirmed" || status === "not_copied" ? status : "");

/** Cambia cuando se abre o se cierra algo en una cuenta, se resuelve una copia o se guardan resultados: hay que volver a preguntar. */
export const signature = (state: PanelState): string =>
  JSON.stringify([state.results, state.accounts.map((a) => [a.account, a.positions.map((p) => p.id)]), state.copies.map((c) => [c.master, c.account, c.position, settled(c)])]);

// --- Motivos ---

export const NO_REASON = "No se sabe el motivo.";

const REASONS = new Map([
  ["Settling", "Ya estaba abierta al conectarse la maestra, o se abrió mientras se sincronizaba su lista. Solo se copian las que se abren después."],
  ["Gap", "Se abrió durante un corte de la maestra, y al volver ya era tarde para copiarla."],
  ["Late", "El copiador la vio tarde: más de 3 segundos después de abrirse en la maestra, o tardó más de 2 en atenderla."],
  ["StaleClock", "Su hora no cuadraba con la del bróker, y no se podía saber si llegaba a tiempo."],
  ["SymbolNotConfigured", "Ese símbolo no está entre los que se copian."],
  ["Paused", "Se abrió con el copiado en pausa o justo al reanudarlo, y tampoco se copia después."],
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
  ["ClosedByUser", "La cerraste tú desde el panel."],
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
