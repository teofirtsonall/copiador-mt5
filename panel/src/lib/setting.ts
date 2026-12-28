import type { Account, Action, Lot, PanelState, SymbolInfo } from "@/lib/types";

import { read } from "./draft";
import { exact, listed, sentence } from "./format";
import type { Reply } from "./order";

/** Cambiar una pausa, un lotaje o un símbolo. El mando enseña siempre lo que dice el estado; esto es lo que se cuenta al lado. */

export type Change = Extract<Action, { action: "pause" | "lot" | "symbol" }>;

export type Setting = {
  change: Change;
  /** `accepted`: contestó que sí y falta verlo. `gone`: ya no hay nada que contar. */
  phase: "asked" | "accepted" | "unknown" | "refused" | "done" | "gone";
  at: number;
  /** Desde cuándo está en esa fase. */
  since: number;
  /** El estado ya lo enseñaba al pedirlo. */
  already: boolean;
  /** Se ha visto puesto. */
  seen: boolean;
  /** Se ha visto que las pausas no son las del archivo. */
  unsaved: boolean;
  /** No se puede volver a pedir. */
  busy: boolean;
  done: boolean;
  bad: boolean;
  text: string;
};

/** El segundo clic de un doble clic en Pausar no puede reanudar: Windows los junta hasta 500 ms. */
const HOLD_MS = 600;
const SEEN_MS = 5000;
/** Lo que dura a la vista que algo salió bien. */
const DONE_MS = 10_000;
/** Los del coordinador. */
const UNIT = 1e8;
const MAX_FACTOR = 100;
const MAX_DEVIATION = 1e6;
const MAX_NAME = 31;

const units = (value: number) => Math.round(value * UNIT);

export const sameLot = (a: Lot, b: Lot): boolean =>
  a.mode === b.mode && (a.mode !== "multiplier" || b.mode !== "multiplier" || units(a.factor) === units(b.factor));

const sameNames = (a: Record<string, string>, b: Record<string, string>) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([account, name]) => b[account] === name);

/** Si el estado ya enseña eso. */
export function applied(state: PanelState, change: Change): boolean {
  if (change.action === "symbol") {
    const own = state.symbols.find((s) => s.name === change.name && s.configured);
    return own !== undefined && units(own.max_deviation ?? 0) === units(change.max_deviation) && sameNames(own.aliases, change.aliases);
  }
  if (change.action === "pause" && change.account === null) return state.paused === change.paused;
  const own = state.accounts.find((a) => a.account === change.account);
  if (change.action === "pause") return own?.paused === change.paused;
  return own?.lot ? sameLot(own.lot, change) : false;
}

const pausing = ({ change }: Setting) => change.action === "pause" && change.paused;

function working({ change, already }: Setting): string {
  if (change.action !== "pause") return "Guardando…";
  return already && change.paused ? "Guardando la pausa…" : change.paused ? "Pausando…" : "Reanudando…";
}

const FROM_NOW = "opia lo que abras a partir de ahora. Lo abierto en pausa, o justo al reanudar, no.";

const copies = (a: Account) => a.role === "slave" && a.up && !a.paused && !a.trade_problem;

/** Qué ha quedado hecho, y qué pasa ahora: puede haber cambiado desde entonces. De una pausa puesta ya habla la pantalla. */
function success({ change, already }: Setting, state: PanelState): string {
  if (change.action !== "pause") return "Guardado. Vale para las siguientes operaciones; las abiertas no cambian.";
  if (change.paused) return already ? "La pausa está guardada en config.toml." : "";
  const copying = state.accounts.some((a) => a.role === "master" && a.up) ? state.accounts.filter(copies) : [];
  if (change.account !== null) {
    if (state.paused) return "Su pausa se ha quitado, pero está puesta la general: aún no copia.";
    return copying.some((a) => a.account === change.account) ? `C${FROM_NOW}` : "Su pausa se ha quitado.";
  }
  const still = state.accounts.filter((a) => a.paused).map((a) => a.name);
  return `${copying.length ? `Copia reanudada: se c${FROM_NOW}` : "La pausa general se ha quitado."}${still.length ? ` Sigue en pausa: ${listed(still)}.` : ""}`;
}

export function place(state: PanelState, change: Change, now: number): Setting {
  const setting: Setting = {
    change, phase: "asked", at: now, since: now, already: applied(state, change), seen: false, unsaved: false, busy: true, done: false, bad: false, text: "",
  };
  return { ...setting, text: working(setting) };
}

/** Lo que contestó el coordinador. */
export function answered(setting: Setting, { id, ok, error, unknown }: Reply, now: number): Setting {
  if (setting.phase !== "asked") return setting;
  if (ok) return { ...setting, phase: "accepted", since: now };
  const said = sentence(error ?? "No se ha podido cambiar");
  if (unknown) {
    // En un lotaje o un símbolo se ve lo escrito, y lo que hay puesto se dice aparte.
    const shown = setting.change.action === "pause" ? " Aquí se ve siempre lo que hay puesto." : "";
    return { ...setting, phase: "unknown", since: now, bad: true, text: `${said}${shown}` };
  }
  // Sin identificador no salió del panel; si lo rechazó el coordinador, él dice cómo queda.
  return { ...setting, phase: "refused", since: now, bad: true, text: id === null ? `${said} No se ha cambiado nada.` : said };
}

/** Al llegar un estado o pasar el tiempo. Es el mismo si no cambia nada. */
export function follow(before: Setting, state: PanelState, now: number): Setting {
  const next = advance(before, state, now);
  return (Object.keys(next) as (keyof Setting)[]).every((key) => next[key] === before[key]) ? before : next;
}

function advance(before: Setting, state: PanelState, now: number): Setting {
  const shows = applied(state, before.change);
  const setting = { ...before, seen: before.seen || shows, unsaved: before.unsaved || state.pause_unsaved };
  const held = setting.change.action === "pause" && now - setting.at < HOLD_MS;
  const done = (): Setting => ({ ...setting, phase: "done", since: now, busy: held, done: true, bad: false, text: success(setting, state) });
  const gone = (): Setting => ({ ...setting, phase: "gone", busy: held, done: false, bad: false, text: "" });
  // Que se vea vale tanto como que lo conteste, si no estaba ya: solo se aplica lo que se ha guardado.
  const fresh = shows && !setting.already;
  switch (setting.phase) {
    case "asked":
      if (!fresh) return setting;
      // Salvo una pausa: vale antes de guardarse, y falta saber si se pudo.
      return pausing(setting) ? { ...setting, busy: held, text: held ? setting.text : "" } : done();
    case "accepted":
      if (setting.seen) return done();
      if (now - setting.since <= SEEN_MS) return setting;
      return { ...setting, phase: "unknown", busy: false, bad: true, text: "El coordinador contestó que sí, pero aquí aún no se ve." };
    case "unknown":
      return fresh ? done() : { ...setting, busy: held };
    case "refused": {
      if (fresh && !pausing(setting)) return done();
      const outdated = (setting.seen && !shows) || (before.change.action === "pause" && setting.unsaved && !state.pause_unsaved);
      return outdated ? gone() : { ...setting, busy: held };
    }
    case "done":
      return !shows || now - setting.since > DONE_MS ? gone() : { ...setting, busy: held, text: success(setting, state) };
    case "gone":
      return { ...before, busy: held };
  }
}

/** Sin lo que se contaba. De lo que está en curso aún hay que saber cómo acaba. */
export const forgotten = (setting: Setting): Setting =>
  ["asked", "accepted"].includes(setting.phase) ? setting : { ...setting, phase: "gone", done: false, bad: false, text: "" };

/** Al volver de un corte que empezó en `cutAt`: si se reinició el coordinador, lo que rechazó antes ya no vale. */
export const reconnected = (setting: Setting, cutAt: number): Setting =>
  setting.phase === "refused" && setting.since < cutAt ? forgotten(setting) : setting;

/**
 * Lo que dice `pause_unsaved`, con lo que hay que hacer. El estado no dice cuál es la que falta en el archivo: vale
 * para cualquiera de las puestas. Sin ninguna, solo puede ser una quitada que el archivo aún tiene. Sin conexión es lo
 * último que se supo: no hay botón con que guardarla, y el coordinador puede estar cerrado.
 */
export function unsavedText(state: PanelState, connected = true): string {
  const own = state.accounts.filter((a) => a.paused).map((a) => a.name);
  if (!state.paused && !own.length) {
    if (!connected) return "config.toml dice que hay una pausa puesta que aquí se había quitado: al abrir o reiniciar el coordinador volverá. Para evitarlo, quita antes pausada = true de config.toml.";
    return "config.toml dice que hay una pausa puesta que aquí se ha quitado: al reiniciar el coordinador volvería. Para evitarlo, quita pausada = true de config.toml.";
  }
  const place = !own.length ? "al principio" : state.paused ? "al principio la general, y debajo de su cuenta la de una seguidora" : "debajo de su cuenta";
  const removed = "Si has quitado otra, borra su pausada = true, o volvería.";
  if (!connected) {
    return "Las pausas que había no son las que dice config.toml. La que no esté guardada se perderá al abrir o reiniciar el coordinador: "
      + `para conservarla, escribe antes pausada = true en config.toml, ${place}. ${removed}`;
  }
  return "Las pausas de ahora no son las de config.toml: al reiniciar cambiarían. La que no esté guardada se perdería: "
    + `para conservarla, antes de reiniciar guárdala o escribe pausada = true en config.toml, ${place}. ${removed}`
    + (own.length ? ` La de ${listed(own)} se guarda en Operar, en su cuenta.` : "");
}

/** Si al pasar el tiempo cambiará algo. */
export const ticking = ({ phase, busy }: Setting): boolean => busy || phase === "accepted" || phase === "done";

// --- Lo que se escribe ---

export const FACTOR_ERROR = `El factor debe ser un número mayor que 0 y como mucho ${MAX_FACTOR}.`;

/** Nada si no es un factor posible. Con 100 de máximo, un punto solo puede ser el decimal. */
export function readFactor(text: string): number | null {
  const value = read(text, 8);
  return units(value) >= 1 && value <= MAX_FACTOR ? value : null;
}

/** Mal leída, una diferencia sería no tener límite: si un punto puede ser de miles o decimal, se pregunta. */
export function readDeviation(text: string): { value: number } | { error: string } {
  const [thousands, value] = [read(text, 2), read(text, 8)];
  if (!Number.isNaN(value) && thousands !== value) return { error: `«${text.trim()}» puede leerse de dos formas. Escribe ${exact(value)} o ${thousands}.` };
  return units(value) >= 1 && value <= MAX_DEVIATION ? { value } : { error: "La diferencia máxima debe ser un número mayor que 0 y como mucho 1.000.000." };
}

/** Lo que admite el coordinador como símbolo. */
export function validSymbol(name: string): boolean {
  const length = [...name].length;
  return length >= 1 && length <= MAX_NAME && name.isWellFormed() && !/\p{Cc}/u.test(name);
}

/** Todos los nombres de un símbolo, con los que se cambian: los que no se manden, el coordinador los borra. */
export function withAliases({ name, aliases }: SymbolInfo, edited: Record<string, string>): Record<string, string> {
  const all = { ...aliases };
  for (const [account, text] of Object.entries(edited)) {
    const alias = text.trim();
    if (!alias || alias === name) delete all[account];
    else all[account] = alias;
  }
  return all;
}
