import type { Action, Answer, Copy, PanelState, Position } from "@/lib/types";

import { listed } from "./format";
import { copyPosition } from "./operar";

/** Seguir lo que se ha pedido hasta que lo enseñan las cuentas. Lo que se conteste no basta para darlo por hecho. */

export type Asked = Extract<Action, { action: "move" | "close" | "close_copy" }>;
/** Su `id`, si lo trae, sirve para reconocer lo que llegue después. */
export type Reply = Answer & { id: string | null };

export type Order = {
  asked: Asked;
  /** Las copias que tenía abiertas al pedirlo. */
  copies: Copy[];
  /** «Compra de GOLD». */
  name: string;
  id: string | null;
  at: number;
  /** Desde cuándo se sabe lo último: que se aceptó, lo que contestó la maestra o que ya se ve en su cuenta. */
  since: number;
  /** La maestra contestó que lo hizo. */
  done: boolean;
  /** Ya se ve en la cuenta a la que se le pidió. */
  seen: boolean;
  /** Falta lo que se espera pronto. Qué se admite mientras tanto lo dice `admits`. */
  busy: boolean;
  /** No hay nada más que esperar. */
  over: boolean;
  bad: boolean;
  text: string;
  /** La foto que había al rechazarlo porque había otro en marcha. */
  waitedAt?: number;
};

/** El coordinador contesta en 5 s, y otros 5 s después dice lo que respondió la maestra. */
const ANSWER_MS = 8000;
/** De que la maestra lo hace a que se ve en su cuenta. */
const SEEN_MS = 5000;
/** Lo que se espera a las copias antes de dejar mover otra vez la misma. Se siguen contando. */
const COPIES_MS = 10_000;

/** Lo que contesta el coordinador mientras hay otro cambio en marcha. */
const WAIT = "Espera a que termine el cambio anterior.";
const SILENT = "No se ha podido confirmar. Mira la cuenta antes de repetir.";
const NOT_SEEN = "La maestra contestó que sí, pero su cuenta aún no lo muestra. Míralo antes de repetir.";

const masterOf = (state: PanelState) => state.accounts.find((a) => a.role === "master");
const nameOf = (state: PanelState, account: string) => state.accounts.find((a) => a.account === account)?.name ?? "la seguidora";
const openCopies = (state: PanelState, position: string) => state.copies.filter((c) => c.master === position && copyPosition(state, c));
/** Si esa posición ya tiene lo pedido. */
export const matches = (asked: Asked, p: Position) =>
  asked.action === "move" && (asked.sl === undefined || p.sl === asked.sl) && (asked.tp === undefined || p.tp === asked.tp);

/** Lo que hace falta para saber si se admite: no importa a qué precio. */
export type Wanted = Pick<Asked, "action" | "position">;

/**
 * Si se puede pedir eso ahora, con `order` como lo último que se pidió a esa cuenta. Lo miran el botón y el envío:
 * si no dijeran lo mismo, un clic se perdería sin explicación.
 */
export function admits(state: PanelState, order: Order | undefined, { action, position }: Wanted): boolean {
  const same = order?.asked.position === position;
  if (action === "close_copy") return !order?.busy || !same;
  // La maestra atiende una cada vez, la haya pedido quien la haya pedido.
  if (state.master_order) return false;
  if (!order?.busy) return true;
  // Mover la misma espera a sus copias. Cerrar no espera más que a que la maestra conteste.
  if (action === "move") return order.seen && !same;
  return (order.seen || order.done) && !(same && order.asked.action === "close");
}

/** Si al pasar el tiempo se dirá otra cosa. */
export const pending = ({ busy, done, over, bad }: Order): boolean => busy || (done && !over && !bad);

/** En cuántas cuentas conectadas se ve ya, y de cuántas. Solo cuentan sus fotos. */
export function progress(state: PanelState, copies: Copy[], asked: Asked): { done: number; of: number } {
  const master = masterOf(state);
  const own = master?.positions.find((p) => p.id === asked.position);
  const moved = own !== undefined && matches(asked, own);
  const sides = [{ account: master?.account, position: asked.position as string | null }, ...copies]
    .flatMap(({ account, position }) => {
      const at = state.accounts.find((a) => a.account === account && a.up);
      return at ? [{ account, open: at.positions.find((p) => p.id === position) }] : [];
    });
  if (asked.action !== "move") return { done: sides.filter((s) => !s.open).length, of: sides.length };
  // El bróker de una copia puede redondearlo: el copiador lo da por igual que la maestra.
  const same = (account?: string) => moved && state.copies.some((c) => c.master === asked.position && c.account === account && c.status === "same");
  const open = sides.flatMap(({ account, open }) => (open ? [matches(asked, open) || same(account)] : []));
  return { done: open.filter(Boolean).length, of: open.length };
}

export function place(state: PanelState, asked: Asked, now: number): Order {
  const position = masterOf(state)?.positions.find((p) => p.id === asked.position);
  const name = position ? `${position.side === "buy" ? "Compra" : "Venta"} de ${position.symbol}` : "La operación";
  const copies = openCopies(state, asked.position).filter((c) => asked.action !== "close_copy" || c.account === asked.account);
  const order = { asked, copies, name, id: null, at: now, since: now, done: false, seen: false, busy: true, over: false, bad: false, text: "" };
  return { ...order, text: counting(order, state) };
}

/** Un texto del coordinador puede venir sin punto. */
const sentence = (text: string | null) => (!text ? SILENT : /[.…]$/.test(text) ? text : `${text}.`);
const failed = (order: Order, error: string | null, over: boolean): Order =>
  ({ ...order, busy: false, over, bad: error !== WAIT, text: sentence(error) });

/** Lo que contestó el coordinador al pedirlo. */
export function answered(order: Order, { id, ok, error, unknown = false }: Reply, now: number): Order {
  if (order.over) return order;
  const next = { ...order, id, since: now };
  // Puede haberse visto ya en la cuenta.
  return ok || order.seen ? next : failed(next, error, !unknown);
}

/** Cuánto va hecho. */
function counting({ asked, copies, name }: Order, state: PanelState, end = "…"): string {
  if (asked.action === "close_copy") return `Cerrando la copia de ${nameOf(state, asked.account)}${end}`;
  const { done, of } = progress(state, copies, asked);
  const close = asked.action === "close";
  if (!copies.length) return `${close ? `${name}: ` : ""}${done ? (close ? "cerrada" : "Aplicado") : close ? "cerrando" : "Moviendo"} en la maestra${end}`;
  return `${close ? `${name}: cerrada` : "Aplicado"} en ${done} de ${of} cuentas${end}`;
}

/** Al llegar algo o pasar el tiempo. Es la misma si no cambia nada. */
export function follow(order: Order, state: PanelState, outcomes: Record<string, Answer>, now: number): Order {
  if (order.over) return order.text === WAIT ? waited(order, state) : order;
  const next = order.asked.action === "close_copy" ? followCopy(order, state) : followMaster(order, state, outcomes, now);
  const late = expire(next, now);
  return (Object.keys(late) as (keyof Order)[]).every((key) => late[key] === order[key]) ? order : late;
}

/** «Espera a…» deja de ser verdad cuando ya no hay nada en marcha, y eso solo lo dice una foto posterior. */
function waited(order: Order, state: PanelState): Order {
  if (order.waitedAt === undefined) return { ...order, waitedAt: state.at };
  return state.at > order.waitedAt && !state.master_order ? { ...order, text: "" } : order;
}

function followMaster(before: Order, state: PanelState, outcomes: Record<string, Answer>, now: number): Order {
  let order = before;
  const master = masterOf(state);
  const own = master?.positions.find((p) => p.id === order.asked.position);
  const shows = master?.up && (order.asked.action === "close" ? !own : own && matches(order.asked, own));
  if (shows) {
    if (!order.seen) order = { ...order, seen: true, bad: false, since: Math.max(order.since, now) };
    return settled(order, state);
  }
  if (order.seen) return master?.up ? { ...order, busy: false, over: true, bad: false, text: "" } : order;
  const outcome = order.id !== null && !order.done ? outcomes[order.id] : undefined;
  // Si es que no se sabe, aún puede verse en la cuenta. Lo rechazado se acabó.
  if (outcome && !outcome.ok) return failed(order, outcome.error, !outcome.unknown);
  if (master?.up && !own) return { ...order, busy: false, over: true, bad: true, text: `${order.name}: se cerró antes de moverla.` };
  if (outcome) return { ...order, done: true, bad: false, since: Math.max(order.since, now), text: counting(order, state) };
  return order;
}

/** Ya se ve en la maestra: faltan las copias. */
function settled(order: Order, state: PanelState): Order {
  const now = (copy: Copy) => state.copies.find((c) => c.master === copy.master && c.account === copy.account);
  const up = (copy: Copy) => state.accounts.some((a) => a.account === copy.account && a.up);
  const { done, of } = progress(state, order.copies, order.asked);
  const differs = (copy: Copy) => {
    const own = copyPosition(state, copy);
    return own !== null && !matches(order.asked, own) && ["sl_differs", "tp_differs"].includes(now(copy)?.status ?? "");
  };
  const refused = order.asked.action === "move" ? order.copies.filter((c) => up(c) && differs(c)) : [];
  const waiting = order.copies.filter((c) => ["moves_on_return", "closes_on_return"].includes(now(c)?.status ?? ""));
  const names = (copies: Copy[]) => listed(copies.map((c) => nameOf(state, c.account)));
  if (done < of && done + refused.length < of) return { ...order, text: counting(order, state) };
  let text = counting(order, state, ".");
  if (done < of) text += ` ${names(refused)} no ${refused.length > 1 ? "tienen" : "tiene"} lo mismo que la maestra.`;
  if (waiting.length) text += ` ${names(waiting)} se ${order.asked.action === "move" ? "mover" : "cerrar"}${waiting.length > 1 ? "án" : "á"} al volver.`;
  return { ...order, busy: false, over: true, bad: done < of, text };
}

function followCopy(order: Order, state: PanelState): Order {
  const { position, account } = order.asked as Extract<Asked, { action: "close_copy" }>;
  const status = state.copies.find((c) => c.master === position && c.account === account)?.status ?? "not_copied";
  const name = nameOf(state, account);
  const own = state.accounts.find((a) => a.account === account);
  const open = own?.positions.some((p) => p.id === order.copies[0]?.position);
  if (status === "closes_on_return") return { ...order, busy: false, over: true, bad: false, text: `La copia de ${name} se cerrará al volver.` };
  if (status === "not_copied" && own?.up && !open) {
    const master = masterOf(state);
    const kept = master?.up && master.positions.some((p) => p.id === position);
    return { ...order, busy: false, over: true, bad: false, text: `Copia cerrada en ${name}.${kept ? " La maestra sigue abierta." : ""}` };
  }
  return status === "closing" && !order.seen ? { ...order, seen: true, busy: true, bad: false, text: counting(order, state) } : order;
}

function expire(order: Order, now: number): Order {
  if (order.over) return order;
  const wait = now - order.since;
  if (order.seen) return order.asked.action !== "close_copy" && wait > COPIES_MS ? { ...order, busy: false } : order;
  if (order.done) return wait > SEEN_MS ? { ...order, busy: false, bad: true, text: NOT_SEEN } : order;
  return order.busy && order.id !== null && wait > ANSWER_MS ? { ...order, busy: false, bad: true, text: SILENT } : order;
}

const where = (state: PanelState, position: Position) => {
  const n = openCopies(state, position.id).filter((c) => state.accounts.some((a) => a.account === c.account && a.up)).length;
  return n ? `en ${n + 1} cuentas` : "en la maestra";
};

export const closeText = (state: PanelState, position: Position): string => `Cerrar ${where(state, position)}`;

export function moveText(state: PanelState, position: Position, { sl, tp }: { sl?: number; tp?: number }): string {
  const what = sl === 0 && tp === 0 ? "Quitar el SL y el TP"
    : sl === 0 ? (tp === undefined ? "Quitar el SL" : "Mover el TP y quitar el SL")
    : tp === 0 ? (sl === undefined ? "Quitar el TP" : "Mover el SL y quitar el TP") : "Mover";
  return `${what} ${where(state, position)}`;
}
