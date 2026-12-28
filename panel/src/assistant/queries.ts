import "server-only";

import { tool } from "ai";
import { z } from "zod";

import { hour, listed } from "@/lib/format";
import {
  awaited, byDay, counts, type Day, dayOf, endOf, known, lacking, lookBack, operationsIn, type OperationView, reasonText, type Row, type SideView, startOf, sum, unseen, within, withState,
} from "@/lib/history";
import { copyPosition, foreign, lotText, statusText, total } from "@/lib/operar";
import { publicNames } from "@/lib/story";
import type { Account, Copy, PanelState, Position } from "@/lib/types";
import { PanelError } from "@/server/error";
import { getGone, getHistory, getState } from "@/server/read";
import { refOf } from "@/server/refs";

import { COORDINATOR_DOWN } from "./errors";

// Lo que el asistente puede consultar. Todo sale hacia Thesys: cada respuesta se escribe campo a campo, con los
// nombres de las cuentas y nunca con sus números, y sin los textos que escriben MT5 o el coordinador.

const MAX_DAYS = 31;
const MAX_OPERATIONS = 200;
const DAY_MS = 86_400_000;
/** Lo que se recupera de MT5 en el primer arranque. */
const RECOVERED_DAYS = 30;

type Failure = { error: string };
type Span = { desde: string; hasta: string };
type Filter = { cuenta?: string | null; copiadas?: boolean | null };

/** Una petición que no se puede atender, dicho para el modelo. */
class Refusal extends Error {}

/** Ningún fallo llega con su texto original: los del coordinador pueden llevar números de cuenta. */
async function answer<T extends object>(ask: () => Promise<T>): Promise<T | Failure> {
  try {
    return await ask();
  } catch (error) {
    if (error instanceof Refusal) return { error: error.message };
    if (!(error instanceof PanelError)) return { error: "Ha fallado la consulta en el panel." };
    return { error: error.status === 400 ? "El coordinador no ha podido hacer esta consulta." : COORDINATOR_DOWN };
  }
}

// --- Piezas ---

const SIDES = { buy: "compra", sell: "venta" };
const stamp = (at: number): string => `${dayOf(at)} ${hour(at)}`;
const round = (n: number): number => Math.round(n * 100) / 100;

/** El estado, con nombres que se pueden mandar. */
async function readState(): Promise<PanelState> {
  const state = await getState();
  if (!state) throw new PanelError("", 503);
  const names = publicNames(state.accounts);
  return { ...state, accounts: state.accounts.map((a, i) => ({ ...a, name: names[i] })) };
}

const nameIn = ({ accounts }: PanelState) => (account: string): string => accounts.find((a) => a.account === account)?.name ?? "otra cuenta";

function find({ accounts }: PanelState, name: string): Account {
  const plain = (text: string) => text.trim().toLocaleLowerCase("es");
  const found = accounts.find((a) => plain(a.name) === plain(name));
  if (!found) throw new Refusal(`No hay ninguna cuenta con ese nombre. Las que hay son ${listed(accounts.map((a) => a.name))}.`);
  return found;
}

/** Los dos días, enteros y a la hora del PC. */
function limits({ desde, hasta }: Span): { from: number; to: number } {
  for (const day of [desde, hasta]) {
    if (!/^20\d\d-\d\d-\d\d$/.test(day) || dayOf(startOf(day)) !== day) {
      throw new Refusal("«desde» y «hasta» deben ser días que existan, escritos como AAAA-MM-DD.");
    }
  }
  if (desde > hasta) throw new Refusal("«desde» no puede ser posterior a «hasta».");
  const [from, to] = [startOf(desde), endOf(hasta)];
  if (Math.round((to - from) / DAY_MS) > MAX_DAYS) throw new Refusal(`El periodo puede tener como mucho ${MAX_DAYS} días, contando el primero y el último. Haz varias consultas.`);
  return { from, to };
}

/** Su resultado está por llegar. Una copia recién abierta que aún no se ve en su cuenta no espera ninguno. */
const pending = (op: OperationView, side: SideView, state: PanelState, gone: Record<string, number>): boolean => side.status === "no_data" && awaited(op, side, state, gone);

/** Lo mismo que enseña Historial en esos días. */
async function read(span: Span): Promise<{ state: PanelState; gone: Record<string, number>; recovered: number; days: (keep?: (op: OperationView) => boolean) => Day[]; notes: string[] }> {
  const { from, to } = limits(span);
  const operations = await getHistory(from, to);
  const state = await readState();
  const gone = getGone();
  const now = new Date(state.at);
  const views = withState(operations, state, from, gone);
  const recovered = lookBack(RECOVERED_DAYS, now).from;
  const waiting = views.some((op) => op.sides.some((s) => pending(op, s, state, gone))) || (to > state.at && unseen(views, state, gone));
  const notes = [
    waiting ? "Acaba de cerrarse alguna operación y su resultado aún no ha llegado: no está en las sumas. Se sabrá en un minuto." : "",
    lacking(state.accounts), from < recovered ? `De antes del ${dayOf(recovered)} puede faltar lo que el copiador no vio.` : "",
  ];
  return { state, gone, recovered, days: (keep = () => true) => within(byDay(views.filter(keep), now), from, to), notes: notes.filter(Boolean) };
}

const withNotes = (notes: string[]) => (notes.length ? { avisos: notes } : {});

/** Lo que suman esas cuentas. Vacío si no se conoce ninguno de sus resultados. */
function amount(days: Day[], accounts: Account[]) {
  const { cents, missing } = known(sum(days), accounts.map((a) => a.account));
  return { resultado: cents === null ? null : cents / 100, ...(missing ? { resultados_que_faltan: missing } : {}) };
}

/** Cuántas hay, y cuántas de ellas siguen abiertas en alguna cuenta, o en la elegida: sin decirlo, el modelo las da todas por cerradas. */
function howMany(days: Day[], own: (side: SideView) => boolean = () => true) {
  const all = operationsIn(days);
  return { operaciones: all.length, de_ellas_abiertas: all.filter((op) => op.sides.some((s) => own(s) && (s.status === "open" || s.status === "unconfirmed"))).length };
}

function perAccount(days: Day[], accounts: Account[]) {
  const operations = operationsIn(days);
  return accounts.map((account) => {
    const { all, copies, copied, manual } = counts(operations, account.account);
    const own = account.role === "master" ? { operaciones: all } : { copiadas: copied, de: copies, ...(manual ? { a_mano: manual } : {}) };
    return { cuenta: account.name, ...amount(days, [account]), ...own };
  });
}

// --- estado_actual ---

/** Cero es «sin SL». */
const level = (value: number): number | null => value || null;

const figures = ({ volume, price, current, sl, tp, profit }: Position) =>
  ({ lotes: volume, entrada: price, precio_actual: current, sl: level(sl), tp: level(tp), resultado: round(profit) });

const opened = (p: Position) => ({ simbolo: p.symbol, sentido: SIDES[p.side], ...figures(p), abierta: p.opened_at === null ? null : stamp(p.opened_at) });

function copyLine(state: PanelState, copy: Copy) {
  const position = copyPosition(state, copy);
  const missed = copy.status === "not_copied" && copy.position === null;
  return { cuenta: nameIn(state)(copy.account), estado: statusText(copy), ...(missed ? { motivo: reasonText(copy.reason) } : {}), ...(position ? figures(position) : {}) };
}

function accountLine(account: Account) {
  const { name, role, up, down_since, balance, trade_problem, paused, positions } = account;
  return {
    cuenta: name, papel: role === "master" ? "maestra" : "seguidora", conectada: up, ...(down_since === null ? {} : { sin_conexion_desde: stamp(down_since) }),
    saldo: balance, resultado_abierto: round(positions.reduce((n, p) => n + p.profit, 0)), posiciones: positions.length,
    ...(role === "slave" ? { en_pausa: paused, lotaje: lotText(account) } : {}),
    ...(up && trade_problem ? { problema: `${role === "master" ? "Ahora no se puede mover ni cerrar desde el panel" : "No puede operar"}. El motivo se ve en Operar.` } : {}),
  };
}

export const current = () => answer(async () => {
  const state = await readState();
  const { value, counted, of } = total(state);
  const master = state.accounts.filter((a) => a.role === "master").flatMap((a) => a.positions);
  // Las que siguen en marcha después de cerrar la maestra.
  const late = state.copies.filter((c) => c.status !== "not_copied" && !master.some((p) => p.id === c.master));
  return {
    hora: stamp(state.at), moneda: "USD", copia_en_pausa: state.paused,
    resultado_abierto: { resultado: round(value), cuentas_contadas: counted, de: of },
    cuentas: state.accounts.map(accountLine),
    abiertas_en_la_maestra: master.map((p) => ({ ...opened(p), copias: state.copies.filter((c) => c.master === p.id).map((c) => copyLine(state, c)) })),
    ...(late.length ? { copias_con_la_maestra_cerrada: late.map((c) => copyLine(state, c)) } : {}),
    fuera_del_copiador: state.accounts.flatMap((a) => {
      const doubtful = state.copies.some((c) => c.account === a.account && c.status === "unconfirmed");
      return foreign(state, a).map((p) => ({ cuenta: a.name, origen: doubtful ? "puede ser la copia sin confirmar" : "abierta a mano", ...opened(p) }));
    }),
    ...withNotes(state.accounts.some((a) => !a.up) ? ["De las cuentas sin conexión, el saldo y las posiciones son los últimos que se conocen."] : []),
  };
});

// --- operaciones ---

const CLOSED_BY = {
  user: "el usuario", sl: "el SL", tp: "el TP", master: "la maestra", panel: "el panel u otro programa", stop_out: "el bróker, por falta de margen", other: "otro motivo",
};
const STATUS = {
  closed: "cerrada", other_day: "cerrada fuera del periodo: no suma", open: "abierta", unconfirmed: "sin confirmar", earlier: "cerrada antes del periodo", not_copied: "no copiada", no_data: "sin dato",
};

/** Lo que pasó en una cuenta. `rows`: las de esa operación en el periodo, una por día. `waiting`: su resultado está por llegar. */
function sideLine(side: SideView, rows: Row[], name: string, waiting: boolean) {
  const cells = rows.map((r) => r.cells[side.account]);
  const cell = cells.find((c) => c.kind === "closed") ?? cells[0];
  return {
    cuenta: name, estado: waiting ? "esperando el resultado" : STATUS[cell.kind],
    ...(cell.kind === "closed" ? { resultado: cell.cents / 100 } : {}),
    ...(side.closed_at === null ? {} : { cerrada: stamp(side.closed_at) }),
    ...(side.closed_by === null ? {} : { cerrada_por: CLOSED_BY[side.closed_by] ?? CLOSED_BY.other }),
    ...(side.volume === null ? {} : { lotes: side.volume }),
    ...(side.price === null ? {} : { entrada: side.price }),
    ...(side.close_price === null ? {} : { salida: side.close_price }),
    ...(side.delay_ms === null ? {} : { tardo_segundos: round(side.delay_ms / 1000) }),
    ...(side.status === "not_copied" ? { motivo: reasonText(side.reason) } : {}),
  };
}

export const operations = ({ cuenta, copiadas, desde, hasta }: Span & Filter) => answer(async () => {
  const { state, gone, recovered, days: select, notes } = await read({ desde, hasta });
  const name = nameIn(state);
  const account = cuenta?.trim() ? find(state, cuenta) : null;
  const own = (s: SideView) => !account || s.account === account.account;
  const keep = (op: OperationView): boolean => {
    if (!op.sides.some(own)) return false;
    if (typeof copiadas !== "boolean") return true;
    // De la maestra se mira si la copió alguna; de una seguidora, si la copió ella.
    const copies = op.kind === "master" ? op.sides.filter((s) => s.account !== op.account && (account?.role !== "slave" || own(s))) : [];
    return copies.some((s) => (s.status !== "not_copied") === copiadas);
  };
  const days = select(keep);
  const rows = Map.groupBy(days.flatMap((d) => d.rows), (r) => r.operation);
  const all = [...rows.keys()].sort((a, b) => b.opened_at - a.opened_at);
  if (all.length > MAX_OPERATIONS) {
    notes.unshift(`Hay ${all.length} operaciones y aquí solo van las ${MAX_OPERATIONS} últimas. Los totales son los de todas. Para ver las demás, pide menos días.`);
  }
  const accounts = account ? [account] : state.accounts;
  /** Historial enseña 30 días: una anterior no tiene a dónde llevar. */
  const reachable = (op: OperationView) =>
    op.sides.some((s) => s.status === "open" || s.status === "unconfirmed") || Math.max(op.opened_at, ...op.sides.map((s) => s.closed_at ?? 0)) >= recovered;
  return {
    periodo: { desde, hasta }, hay: all.length, de_ellas_abiertas: howMany(days, own).de_ellas_abiertas, moneda: "USD", total: amount(days, accounts), por_cuenta: perAccount(days, accounts), ...withNotes(notes),
    operaciones: all.slice(0, MAX_OPERATIONS).map((op) => ({
      ...(reachable(op) ? { ref: refOf(op) } : {}), abierta: stamp(op.opened_at), simbolo: op.symbol, sentido: SIDES[op.side],
      origen: op.kind === "master" ? "la maestra" : `abierta a mano en ${name(op.account)}`,
      cuentas: op.sides.filter(own).map((s) => sideLine(s, rows.get(op)!, name(s.account), pending(op, s, state, gone))),
    })),
  };
});

// --- resultados ---

export const results = (span: Span) => answer(async () => {
  const { state: { accounts }, days: select, notes } = await read(span);
  const days = select();
  return {
    periodo: { desde: span.desde, hasta: span.hasta }, ...howMany(days), moneda: "USD", total: amount(days, accounts), por_cuenta: perAccount(days, accounts),
    por_dia: days.map((day) => ({
      dia: day.day, ...howMany([day]), total: amount([day], accounts), por_cuenta: accounts.map((a) => ({ cuenta: a.name, ...amount([day], [a]) })),
    })),
    ...withNotes(notes),
  };
});

// --- tiempos_de_copia ---

export const times = (span: Span) => answer(async () => {
  const { state, days: select, notes } = await read(span);
  const copies = operationsIn(select()).filter((op) => op.kind === "master")
    .flatMap((op) => op.sides.filter((s) => s.account !== op.account).map((side) => ({ op, side })));
  const summary = (list: typeof copies) => {
    const copied = list.filter(({ side }) => side.status !== "not_copied");
    const timed = copied.flatMap(({ op, side }) => (side.delay_ms === null ? [] : [{ op, account: side.account, ms: side.delay_ms }])).sort((a, b) => a.ms - b.ms);
    const [first, last] = [timed[0], timed.at(-1)];
    return {
      copias: copied.length, con_tiempo: timed.length,
      ...(first && last ? {
        media_segundos: round(timed.reduce((n, t) => n + t.ms, 0) / timed.length / 1000), minimo_segundos: round(first.ms / 1000), maximo_segundos: round(last.ms / 1000),
        la_mas_lenta: `${last.op.symbol}, abierta ${stamp(last.op.opened_at)}, en ${nameIn(state)(last.account)}`,
      } : {}),
    };
  };
  return {
    periodo: { desde: span.desde, hasta: span.hasta }, todas: summary(copies),
    por_cuenta: state.accounts.filter((a) => a.role === "slave").map((a) => {
      const own = copies.filter(({ side }) => side.account === a.account);
      return { cuenta: a.name, no_copiadas: own.filter(({ side }) => side.status === "not_copied").length, ...summary(own) };
    }),
    ...withNotes(notes),
  };
});

// --- Las herramientas ---

const span = {
  desde: z.string().describe("Primer día, incluido, como AAAA-MM-DD."),
  hasta: z.string().describe(`Último día, incluido, como AAAA-MM-DD. Como mucho ${MAX_DAYS} días en total.`),
};
const DAYS = "Cada resultado cuenta el día en que se cerró la operación; las abiertas salen hoy y no suman.";

export const tools = {
  estado_actual: tool({
    description: "Cómo está todo ahora: cuentas conectadas, saldos, pausas, lotajes, posiciones abiertas y cómo va cada copia.",
    inputSchema: z.object({}),
    execute: current,
  }),
  operaciones: tool({
    description: `Las operaciones de unos días, una a una, con lo que pasó en cada cuenta: precios, quién cerró, cuánto tardó la copia y por qué no se copió. ${DAYS} Para sumas basta con resultados.`,
    inputSchema: z.object({
      ...span,
      cuenta: z.string().nullish().describe("Solo las de esta cuenta, por su nombre; por ejemplo, «Seguidora 1»."),
      copiadas: z.boolean().nullish().describe("true: las que copió alguna seguidora (o la elegida). false: las que faltaron en alguna (o en la elegida)."),
    }),
    execute: operations,
  }),
  resultados: tool({
    description: `Cuánto se ganó o se perdió en unos días: total, por cuenta y por día. ${DAYS}`,
    inputSchema: z.object(span),
    execute: results,
  }),
  tiempos_de_copia: tool({
    description: "Cuánto tardaron en copiarse las operaciones de unos días: media, mínimo y máximo por seguidora, y cuántas no se copiaron.",
    inputSchema: z.object(span),
    execute: times,
  }),
};
