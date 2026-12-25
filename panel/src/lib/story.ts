import type { Account, OperationSide } from "@/lib/types";

import { dayName, dayOf, type OperationView, reasonText, type SideView } from "./history";
import { hour, listed } from "./format";

/** La hora, con su día si no es el de la operación. */
const moment = (at: number, op: OperationView, now: Date): string =>
  dayOf(at) === dayOf(op.opened_at) ? hour(at) : `${dayName(dayOf(at), now)}, ${hour(at)}`;

type Closer = NonNullable<OperationSide["closed_by"]>;

/** Cómo cierra la primera cuenta: la maestra, o la seguidora donde se abrió a mano. */
const FIRST: Record<Closer, (place: string) => string> = {
  user: (place) => `La cierras en ${place}`,
  sl: (place) => `Salta el SL en ${place}`,
  tp: (place) => `Llega al TP en ${place}`,
  stop_out: (place) => `El bróker la cierra en ${place} por falta de margen`,
  // Un programa: el EA por orden del panel, o cualquier otro.
  panel: (place) => `La cierra en ${place} el panel u otro programa`,
  master: (place) => `Se cierra en ${place}`,
  other: (place) => `Se cierra en ${place}`,
};

const COPY: Record<Closer, (name: string) => string> = {
  user: (name) => `Cierras la copia de ${name}`,
  sl: (name) => `Salta el SL en ${name}`,
  tp: (name) => `Llega al TP en ${name}`,
  stop_out: (name) => `El bróker cierra la copia de ${name} por falta de margen`,
  panel: (name) => `Cierras la copia de ${name} desde el panel`,
  master: (name) => `Se cierra la copia de ${name}, tras la maestra`,
  other: (name) => `Se cierra la copia de ${name}`,
};

export type Step = { when: string; text: string };

/** Qué pasó con una operación: cuándo se abrió en cada cuenta, y quién la cerró. */
export function steps(op: OperationView, name: (account: string) => string, now: Date): Step[] {
  const place = op.kind === "master" ? "la maestra" : name(op.account);
  const first = op.sides.find((s) => s.account === op.account);
  const copies = op.sides.filter((s) => s !== first && s.status !== "not_copied");
  const list: Step[] = [];
  if (copies.length || op.kind === "foreign") list.push({ when: hour(op.opened_at), text: `Se abre en ${place}` });
  for (const { account, status, delay_ms, position } of copies) {
    const when = delay_ms === null ? "–" : `+${(delay_ms / 1000).toFixed(2).replace(".", ",")} s`;
    list.push({ when, text: position === null && (status === "unconfirmed" || status === "open") ? `Sin confirmar en ${name(account)}` : `Abierta en ${name(account)}` });
  }
  // Las que se cerraron detrás de la maestra, en el mismo minuto, van en su misma línea.
  const end = first?.closed_at ?? null;
  const behind = (s: SideView) => end !== null && s.closed_by === "master" && s.closed_at !== null && Math.abs(s.closed_at - end) < 60_000;
  const together = copies.filter(behind);
  const own = [...(first ? [first] : []), ...copies.filter((s) => !behind(s))];
  for (const side of own.filter((s) => s.closed_at !== null).sort((a, b) => a.closed_at! - b.closed_at!)) {
    const by = side.closed_by ?? "other";
    let text = side === first ? FIRST[by](place) : COPY[by](name(side.account));
    if (side === first && together.length) text += ` y ${followers(together.map((s) => name(s.account)), copies.length)}`;
    list.push({ when: moment(side.closed_at!, op, now), text });
  }
  return list;
}

function followers(names: string[], copies: number): string {
  if (names.length < copies) return names.length === 1 ? `se cierra la copia de ${names[0]}` : `se cierran las copias de ${listed(names)}`;
  return names.length === 1 ? "se cierra la copia" : `se cierran las ${names.length === 2 ? "dos" : names.length} copias`;
}

/** Por qué no se copió, con las cuentas de cada motivo. */
export function reasons(op: OperationView, name: (account: string) => string): { names: string; text: string }[] {
  const groups = new Map<string, string[]>();
  for (const { account, status, reason } of op.sides) {
    if (status !== "not_copied") continue;
    const text = reasonText(reason);
    groups.set(text, [...(groups.get(text) ?? []), name(account)]);
  }
  return [...groups].map(([text, names]) => ({ names: listed(names), text }));
}

/** De cuándo a cuándo, en la cuenta donde se abrió: las copias pueden cerrar en otro momento. */
export function span(op: OperationView, now: Date): string {
  const day = dayName(dayOf(op.opened_at), now);
  const start = hour(op.opened_at);
  const first = op.sides.find((s) => s.account === op.account);
  if (first?.status === "open") return `${day}, abierta a las ${start}`;
  const end = first?.closed_at;
  if (!end) return `${day}, ${start}, sin hora de cierre`;
  return dayOf(end) === dayOf(op.opened_at) ? `${day}, de ${start} a ${hour(end)}` : `${day}, ${start}, a ${dayName(dayOf(end), now)}, ${hour(end)}`;
}

// --- Cuentas ---

/** Los nombres que se dan al asistente: el que lleve un número de cuenta se cambia por el de su sitio, y los repetidos se numeran. */
export function publicNames(accounts: Account[]): string[] {
  const names = accounts.map(({ name, role }, i) => (!accounts.some((a) => name.includes(a.account)) ? name : role === "master" ? "Maestra" : `Seguidora ${i}`));
  return names.map((name, i) => (names.indexOf(name) === i ? name : `${name} (${i + 1})`));
}

/** Cuentas que se dibujan juntas, con el mismo color. */
export type Group = { name: string; color: string; accounts: string[] };

export const COLORS = ["var(--c1)", "var(--c2)", "var(--c3)"];

/**
 * Hasta tres cuentas, cada una con su color. Con más no habría colores que distinguir ni sitio para las
 * barras: la maestra, y las seguidoras sumadas.
 */
export function groupsOf(accounts: Account[]): Group[] {
  if (accounts.length <= COLORS.length) return accounts.map((a, i) => ({ name: a.name, color: COLORS[i], accounts: [a.account] }));
  const [master, ...slaves] = accounts;
  return [
    { name: master.name, color: COLORS[0], accounts: [master.account] },
    { name: `${slaves.length} seguidoras`, color: COLORS[1], accounts: slaves.map((a) => a.account) },
  ];
}
