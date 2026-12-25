import type { Message } from "@openuidev/react-headless";

import { read } from "./draft";
import { exact, lots, money } from "./format";
import { dayName, dayOf, startOf } from "./history";

// Lo que la pantalla del asistente saca de una conversación. Las cifras vienen del modelo: aquí solo se escriben
// como en el resto del panel, y los enlaces salen de lo que contestaron las consultas.

// --- Escribir ---

/** Un importe con decimales. */
const AMOUNT = String.raw`(?:\d[\d.]*,\d{1,2}(?![\d-])|\d+\.\d{1,2}(?!\.?\d|-))`;
/** Una cantidad con su unidad, que no sea la segunda fecha de «3 de enero -5 de enero». */
const COUNTED = String.raw`(?:\d{1,3}(?:\.\d{3})+|\d+)(?:[.,]\d+)?(?:\s?(?:USD|%)(?!\p{L})|\s(?!de\s)\p{L})`;
/** Ni entre dos palabras o cifras, ni en un intervalo como «3.640,00 -3.650,00» o «entre 10 -20 USD». */
const DASH = new RegExp(String.raw`(?<![\p{L}\p{N}.,)/–−-])(?:(?<!\d[.,]\d+\s)-(?=${AMOUNT})|(?<!\d\s)-(?=${COUNTED}))`, "gu");

/** El modelo no siempre escribe el signo menos. Solo se cambia donde no puede ser otra cosa: las fechas y los textos se quedan igual. */
export const minus = (text: string): string => text.replace(DASH, "−");

export type Kind = "text" | "money" | "balance" | "price" | "count" | "seconds";

const COUNT = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 2, useGrouping: "always" });
const FORMAT = {
  money, balance: (n: number) => lots(n).replace("-", "−"), price: exact, count: (n: number) => COUNT.format(n).replace("-", "−"), seconds: (n: number) => `${n.toFixed(2).replace(".", ",")} s`,
};

/** Un número, también si llega escrito: «-6.40», «+1.234,50» o «3.644», que son miles. */
export function numberOf(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const [, sign, digits] = (typeof value === "string" && /^([+−-]?)(\d.*)$/.exec(value.trim())) || [];
  const number = digits ? read(digits, 2) : NaN;
  return Number.isNaN(number) ? null : sign && sign !== "+" ? -number : number;
}

/** «1.085» puede ser 1085 o 1,085. En dólares o en una cantidad son miles; en un precio o en segundos, no se sabe. */
const DOUBTFUL = /^[+−-]?[1-9]\d{0,2}\.\d{3}$/;

/** Como `numberOf`, pero un precio dudoso se lee como los demás de su lista, si todos se parecen a una de sus dos lecturas. */
export function amountOf(value: unknown, kind: Kind, others: unknown[] = []): number | null {
  const number = numberOf(value);
  if (number === null || (kind !== "price" && kind !== "seconds") || typeof value !== "string" || !DOUBTFUL.test(value.trim())) return number;
  const known = others.map((other) => amountOf(other, kind)).filter((n) => n !== null && n !== 0) as number[];
  return (known.length ? [number, number / 1000].find((n) => known.every((k) => k / n > 0.5 && k / n < 2)) : undefined) ?? null;
}

const UNKNOWN = "Sin dato";

/** Lo que no es ni texto ni número se queda vacío: el modelo puede mandar cualquier cosa. `others`: los de su lista. */
export function amountText(value: unknown, kind: Exclude<Kind, "text">, others?: unknown[]): string {
  if (value === null) return UNKNOWN;
  if (typeof value === "boolean") return value ? "Sí" : "No";
  const number = amountOf(value, kind, others);
  if (number !== null) return (FORMAT[kind] ?? FORMAT.count)(number);
  return typeof value === "string" ? minus(value) : "";
}

/** Un día, con hora o sin ella, como lo escribe Historial. Lo que no sea una fecha se queda como está. */
export function whenText(text: string, now: Date): string {
  const [, day, time] = /^(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d))?$/.exec(text.trim()) ?? [];
  if (!day || dayOf(startOf(day)) !== day) return minus(text);
  return dayName(day, now) + (time ? `, ${time}` : "");
}

export function cellText(value: unknown, kind: Kind, now: Date, others?: unknown[]): string {
  if (kind === "text" && typeof value === "string") return whenText(value, now);
  return kind === "text" ? (value === null ? "–" : amountText(value, "count")) : amountText(value, kind, others);
}

/** El color de un importe, por su signo. */
export const colorOf = (text: string): string => (text.startsWith("+") ? "up" : text.startsWith("−") ? "dn" : text === UNKNOWN ? "mu" : "");

// --- La conversación ---

type Query = { name: string; output: unknown };
export type Turn = {
  id: string;
  question: string;
  /** Lo que ha contestado, tal cual. Vacío mientras consulta, o si no llegó a contestar. */
  content: string;
  queries: Query[];
};

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const textOf = (content: unknown): string => (typeof content === "string" ? content : "");

/** Una por pregunta. Lo que el modelo diga antes de consultar algo no es la respuesta. */
export function turnsOf(messages: Message[]): Turn[] {
  const turns: Turn[] = [];
  const names = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "user") turns.push({ id: message.id, question: textOf(message.content), content: "", queries: [] });
    const turn = turns.at(-1);
    if (!turn) continue;
    if (message.role === "assistant") {
      message.toolCalls?.forEach((c) => names.set(c.id, c.function.name));
      turn.content = message.toolCalls?.length ? "" : textOf(message.content).trim();
    }
    if (message.role === "tool") turn.queries.push({ name: names.get(message.toolCallId) ?? "", output: parsed(textOf(message.content)) });
  }
  return turns;
}

// --- Los enlaces ---

type Op = { ref: string; abierta: string };
export type Known = Map<string, Op>;

function opsIn({ queries }: Turn): Op[] {
  const lists = queries.filter((q) => q.name === "operaciones").map((q) => (q.output as { operaciones?: Op[] } | null)?.operaciones);
  return lists.flatMap((list) => (Array.isArray(list) ? list.filter((op) => op?.ref && op.abierta) : []));
}

/** Las que ha dado alguna consulta. Una referencia que no esté aquí se la ha inventado el modelo. */
export const knownOps = (turns: Turn[]): Known => new Map(turns.flatMap(opsIn).map((op) => [op.ref, op]));

const WEEKDAY = new Intl.DateTimeFormat("es-ES", { weekday: "long" });
const DATE = new Intl.DateTimeFormat("es-ES", { day: "numeric", month: "long" });
const WEEK_MS = 6.5 * 86_400_000;

function named({ abierta }: Op, now: Date, others: Op[]): string {
  const [day, time] = abierta.split(" ");
  const at = startOf(day);
  const today = startOf(dayOf(now.getTime()));
  const when = at === today ? "de hoy" : `del ${(today - at < WEEK_MS ? WEEKDAY : DATE).format(at)}`;
  return `Ver la ${when}${others.some((op) => op.abierta !== abierta && op.abierta.startsWith(day)) ? `, ${time},` : ""} en Historial`;
}

export type To = { href: string; text: string };

export const linkTo = (op: Op, now: Date, others: Op[] = []): To => ({ href: `/historial?ver=${op.ref}`, text: named(op, now, others) });

/** Con más botones que estos no se sabría cuál es cuál: cada fila de la tabla lleva el suyo. */
const BUTTONS = 3;

/** Los que van debajo de una respuesta. `inRows`: van en las filas de su tabla. */
export function linksOf(turn: Turn, known: Known, now: Date): { inRows: boolean; links: To[] } {
  const { content } = turn;
  const cited = [...new Set([...content.matchAll(/"([a-z]+)"/g)].map((m) => m[1]))].flatMap((ref) => known.get(ref) ?? []);
  if (cited.length > BUTTONS) return { inRows: true, links: [] };
  const given = [...new Map(opsIn(turn).map((op) => [op.ref, op])).values()];
  const shown = cited.length || given.length > BUTTONS ? cited : given;
  const links = shown.map((op) => linkTo(op, now, shown));
  if (!links.length && given.length) links.push({ href: "/historial", text: "Abrir Historial" });
  if (!content.includes("ReadOnly(") && /\bOperar\b/.test(content)) links.push({ href: "/", text: "Ir a Operar" });
  return { inRows: false, links };
}
