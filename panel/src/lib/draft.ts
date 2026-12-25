import type { Position, SymbolInfo } from "@/lib/types";

import { price } from "./format";

/** El SL y el TP que el usuario está preparando para una posición. Nada de esto sale de la pestaña. */

export type Kind = "sl" | "tp";
export const KINDS: Kind[] = ["sl", "tp"];

/** Cero es quitarlo y `NaN`, que lo escrito no vale. `base` es el que tenía la cuenta al empezar a tocarlo. */
type Field = { text: string; value: number; base: number; typing: boolean };
/** Un campo que no está no se ha tocado: sigue a la cuenta. `note` es lo que falta por hacer; `refused`, lo último que no pudo ponerse. */
export type Draft = { position: string | null; sl?: Field; tp?: Field; note?: string; refused?: { kind: Kind; value: number } };
export type Levels = { sl: number; tp: number };
/** Con qué se comprueba. `digits`, los decimales con que se enseñan sus precios. */
export type Market = { position: Position; symbol: SymbolInfo | undefined; digits: number };

/** Más lejos del precio actual es casi seguro un error al escribir. */
const FAR = 0.2;
const POINTS = 10;

/**
 * Lo que dice un texto escrito en español: coma decimal y puntos de miles. Se admite el punto decimal cuando no
 * puede ser otra cosa. «3.644» son 3644, salvo si el símbolo usa 3 decimales o más. Lo demás no se adivina.
 */
export function read(raw: string, digits: number): number {
  const text = raw.trim();
  if (!text) return 0;
  // Con un cero delante no son miles: 0.250 es 0,25.
  const thousands = /^[1-9]\d{0,2}(\.\d{3})+$/.test(text) && (digits < 3 || text.split(".").length > 2);
  if (thousands || /^[1-9]\d{0,2}(\.\d{3})+,\d*$/.test(text)) return Number(text.replaceAll(".", "").replace(",", "."));
  return /^\d+([.,]\d*)?$/.test(text) ? Number(text.replace(",", ".")) : NaN;
}

const name = (kind: Kind) => kind.toUpperCase();
/** El hueco entre dos precios posibles. Nada si aún no se sabe. */
const tickOf = ({ symbol }: Market) => (symbol?.tick_size && symbol.digits !== null ? symbol.tick_size : null);

/** El precio posible más cercano. */
function adjust(value: number, market: Market): number {
  const tick = tickOf(market);
  return tick && value ? Number((Math.round(value / tick) * tick).toFixed(market.digits)) : value;
}

export const show = (value: number, { digits }: Market) => (value ? price(value, digits) : "");

/** Por qué no se puede poner ese valor, o nada. */
function wrong(kind: Kind, { value, text }: Pick<Field, "value" | "text">, market: Market): string | null {
  const { side, current, symbol } = market.position;
  const now = price(current, market.digits);
  if (Number.isNaN(value)) {
    return Number.isNaN(read(text, market.digits)) ? `El ${name(kind)} no es un precio. Escríbelo así: ${now}.` : `Para quitar el ${name(kind)}, deja el campo vacío.`;
  }
  if (!value) return null;
  if (!tickOf(market)) return `La maestra aún no ha mandado los datos de ${symbol}. De momento solo se puede quitar el SL o el TP, o cerrar.`;
  if (current <= 0) return `La maestra no tiene precio de ${symbol}.`;
  if (Math.abs(value - current) > current * FAR) return `El ${name(kind)} está a más del 20 % del precio actual, ${now}. Revísalo.`;
  const below = (kind === "sl") === (side === "buy");
  if (below ? value < current : value > current) return null;
  return `En una ${side === "buy" ? "compra" : "venta"}, el ${name(kind)} debe quedar por ${below ? "debajo" : "encima"} del precio.`;
}

const field = (draft: Draft, { position }: Market, kind: Kind, text: string, value: number, typing: boolean): Draft => ({
  position: draft.position, sl: draft.sl, tp: draft.tp, [kind]: { text, value, base: draft[kind]?.base ?? position[kind], typing },
});

/** Lo que va escribiendo, tal cual. */
export const type = (draft: Draft, market: Market, kind: Kind, text: string): Draft =>
  field(draft, market, kind, text, adjust(read(text, market.digits), market) || (text.trim() ? NaN : 0), true);

/** Un valor puesto de otra forma: flechas, botones o arrastrando. Si no puede ser, se queda el que había y se dice. */
export function put(draft: Draft, market: Market, kind: Kind, value: number): Draft {
  const next = adjust(value, market);
  const text = show(next, market);
  const before = draft[kind] ?? { value: market.position[kind], text: "" };
  // Si el de antes ya era malo, porque lo cruzó el precio, se deja ir acercándolo.
  if (wrong(kind, { value: next, text }, market) && !wrong(kind, before, market)) return { ...draft, note: undefined, refused: { kind, value: next } };
  return drop(field(draft, market, kind, text, next, false), market.position);
}

/** Lo que mueve una flecha: 10 o 100 puntos, y nunca menos que un precio posible. */
export function stepSize(market: Market, big: boolean): number {
  const size = (big ? 10 * POINTS : POINTS) * 10 ** -market.digits;
  const tick = tickOf(market) ?? size;
  return Math.max(1, Math.round(size / tick)) * tick;
}

export function step(draft: Draft, market: Market, kind: Kind, direction: 1 | -1, big: boolean): Draft {
  const from = levels(draft, market)[kind];
  if (from) return put(draft, market, kind, from + direction * stepSize(market, big));
  // Aún no tiene: empieza a 100 puntos del precio, en su lado.
  return put(draft, market, kind, market.position.current + (limit(market, kind).below ? -1 : 1) * stepSize(market, true));
}

/** Lo más cerca del precio que se arrastra: a una flecha. */
export function limit(market: Market, kind: Kind): { below: boolean; at: number } {
  const below = (kind === "sl") === (market.position.side === "buy");
  return { below, at: market.position.current + (below ? -1 : 1) * stepSize(market, false) };
}

/** A medio camino entre la entrada y el precio. */
export const halfway = ({ price, current }: Position): number => (price + current) / 2;

/** Los que se dibujan: los del borrador, si ya son un precio que puede ser, y si no los de la cuenta. */
export function levels(draft: Draft, { position }: Market): Levels {
  const value = (kind: Kind) => {
    const own = draft[kind];
    const near = own && (own.value ? Math.abs(own.value - position.current) <= position.current * FAR : !own.text.trim());
    return near ? own.value : position[kind];
  };
  return { sl: value("sl"), tp: value("tp") };
}

/** Sin los campos que ya dicen lo mismo que la cuenta. */
function drop(draft: Draft, position: Position): Draft {
  const same = KINDS.filter((kind) => draft[kind] && !draft[kind].typing && draft[kind].value === position[kind]);
  if (!same.length) return draft;
  const next = { ...draft };
  for (const kind of same) delete next[kind];
  return next;
}

/** Al salir de un campo, lo escrito se enseña como se enviaría. `adjusted`: el número ha cambiado. */
export function commit(draft: Draft, market: Market): { draft: Draft; adjusted: boolean } {
  let next = draft;
  let adjusted = false;
  for (const kind of KINDS) {
    const own = draft[kind];
    if (!own?.typing) continue;
    // Lo que no vale se deja como está escrito, para corregirlo.
    const keep = Number.isNaN(own.value);
    next = { ...next, [kind]: { ...own, text: keep ? own.text : show(own.value, market), typing: false } };
    adjusted ||= !keep && read(own.text, market.digits) !== own.value;
  }
  return { draft: drop(next, market.position), adjusted };
}

/** El campo que impide enviar. Lo que se está escribiendo aún no se juzga. */
export const faulty = (draft: Draft, market: Market): Kind | undefined =>
  KINDS.find((kind) => draft[kind] && !draft[kind].typing && wrong(kind, draft[kind], market));

/** Por qué no se puede enviar. */
export function problem(draft: Draft, market: Market): string | null {
  const kind = faulty(draft, market);
  return kind ? wrong(kind, draft[kind]!, market) : null;
}

const refusal = ({ refused }: Draft, market: Market): string | null =>
  refused ? wrong(refused.kind, { value: refused.value, text: show(refused.value, market) }, market) : null;

export const note = (draft: Draft, market: Market): string | null => refusal(draft, market) ?? draft.note ?? null;

/** Solo lo que cambia. */
export function toSend(draft: Draft, position: Position): Partial<Levels> {
  const changed = KINDS.filter((kind) => draft[kind] && draft[kind].value !== position[kind]);
  return Object.fromEntries(changed.map((kind) => [kind, draft[kind]!.value]));
}

/** Lo que se enviaría ahora. Nada si no se puede, o si al ajustarlo se vería otro número: antes hay que enseñarlo. */
export function start(typed: Draft, market: Market): { draft: Draft; send: Partial<Levels> | null } {
  const { draft, adjusted } = commit(typed, market);
  const send = toSend(draft, market.position);
  if (problem(draft, market) || !Object.keys(send).length) return { draft, send: null };
  if (!adjusted) return { draft: { ...draft, note: undefined, refused: undefined }, send };
  const texts = KINDS.filter((kind) => typed[kind]?.typing && draft[kind]).map((kind) => draft[kind]!.text).join(" y ");
  return { draft: { ...draft, refused: undefined, note: `Ajustado a ${texts}, el precio posible más cercano. Repite para mover.` }, send: null };
}

/** Los campos tocados que después han cambiado en la cuenta. */
export function conflicts(draft: Draft, position: Position, digits: number): string | null {
  const changed = KINDS.filter((kind) => draft[kind] && draft[kind].base !== position[kind]);
  if (!changed.length) return null;
  const now = (kind: Kind) => (position[kind] ? `es ${price(position[kind], digits)}` : "no tiene");
  return `${changed.map((kind) => `El ${name(kind)} ha cambiado en la cuenta: ahora ${now(kind)}.`).join(" ")} Tu cambio sigue sin aplicar.`;
}

/** Al llegar otra foto. Un borrador es de una sola posición: con otra, no queda nada. */
export function advance(draft: Draft, market: Market | null): Draft {
  const id = market?.position.id ?? null;
  if (draft.position !== id) return { position: id };
  if (!market) return draft;
  // Lo que no pudo ponerse se olvida cuando ya podría: el precio ha vuelto.
  const { refused, ...rest } = draft;
  return drop(refused && !refusal(draft, market) ? rest : draft, market.position);
}
