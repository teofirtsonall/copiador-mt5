import type { Account, Copy, CopyStatus, PanelState, Position, SymbolInfo } from "@/lib/types";

import { listed, lots } from "./format";

const master = (state: PanelState) => state.accounts.find((a) => a.role === "master");

/** La copia, si la última foto de su cuenta la muestra. Los símbolos no valen para emparejar: cada cuenta usa los suyos. */
export function copyPosition(state: PanelState, copy: Copy): Position | null {
  const account = state.accounts.find((a) => a.account === copy.account);
  return account?.positions.find((p) => p.id === copy.position) ?? null;
}

const copiesOf = (state: PanelState, position: string) => state.copies.filter((c) => c.master === position);
const isOpen = (state: PanelState, position: string) => copiesOf(state, position).some((c) => copyPosition(state, c));

/** La copia que lleva una seguidora: la que se ve abierta o, si no, la que esté sin terminar. */
export function copyOf(state: PanelState, account: string): Copy | null {
  const copies = state.copies.filter((c) => c.account === account);
  return copies.find((c) => copyPosition(state, c)) ?? copies.find((c) => c.status !== "not_copied") ?? null;
}

/** Posiciones de una seguidora que no abrió el copiador. */
export function foreign(state: PanelState, account: Account): Position[] {
  if (account.role === "master") return [];
  const copied = state.copies.filter((c) => c.account === account.account).map((c) => c.position);
  return account.positions.filter((p) => !copied.includes(p.id));
}

/**
 * La operación de la maestra que se enseña: la que tiene copiada la seguidora elegida, la que pulsó
 * el usuario, la más antigua con copias abiertas o la más antigua, por ese orden.
 */
export function shown(state: PanelState, chosen: string | null, account: string): Position | null {
  const positions = master(state)?.positions ?? [];
  const find = (id?: string | null) => positions.find((p) => p.id === id);
  const age = (p: Position) => p.opened_at ?? Number.MAX_SAFE_INTEGER;
  const oldest = [...positions].sort((a, b) => age(a) - age(b));
  return find(copyOf(state, account)?.master) ?? find(chosen) ?? oldest.find((p) => isOpen(state, p.id)) ?? oldest[0] ?? null;
}

/** De todas las posiciones de las cuentas conectadas de las que ya se sabe algo. */
export function total(state: PanelState): { value: number; counted: number; of: number } {
  const known = state.accounts.filter((a) => a.up && a.balance !== null);
  const value = known.flatMap((a) => a.positions).reduce((sum, p) => sum + p.profit, 0);
  return { value, counted: known.length, of: state.accounts.length };
}

const symbolInfo = (state: PanelState, name: string): SymbolInfo | undefined => state.symbols.find((s) => s.name === name);

/** Con qué otro nombre se copia en cada seguidora, y en qué cuentas no existe con el que se busca. */
export function symbolNotes(state: PanelState, { name, aliases, missing_in }: SymbolInfo): { text: string; warn: boolean }[] {
  const nameOf = (account: string) => state.accounts.find((a) => a.account === account)?.name ?? "otra cuenta";
  const notes = Object.entries(aliases).filter(([account]) => !missing_in.includes(account))
    .map(([account, alias]) => ({ text: `En ${nameOf(account)} es ${alias}.`, warn: false }));
  const lacking = new Map<string, string[]>();
  for (const account of missing_in) {
    // Sin él en la maestra no se puede ni abrir.
    if (account === master(state)?.account) notes.push({ text: `Falta en ${nameOf(account)}: no se copia.`, warn: true });
    else lacking.set(aliases[account] ?? name, [...(lacking.get(aliases[account] ?? name) ?? []), nameOf(account)]);
  }
  for (const [wanted, names] of lacking) notes.push({ text: `Falta ${wanted === name ? "" : `${wanted} `}en ${listed(names)}: ahí no se copia.`, warn: true });
  return notes;
}

/** Lo que daría una operación de la maestra a ese precio, con sus copias. Nada si no se puede calcular. */
export function valueAt(state: PanelState, position: string, price: number): number | null {
  const source = master(state);
  const own = source?.positions.find((p) => p.id === position);
  const { tick_size, tick_value } = (own && symbolInfo(state, own.symbol)) ?? {};
  if (!source || !own || !tick_size || !tick_value) return null;
  const up = (account: string) => state.accounts.some((a) => a.account === account && a.up);
  const copies = copiesOf(state, position).filter((c) => up(c.account)).map((c) => copyPosition(state, c));
  const counted = [source.up ? own : null, ...copies].filter((p) => p !== null);
  if (!counted.length) return null;
  const points = (p: Position) => (p.side === "buy" ? price - p.price : p.price - price) / tick_size;
  return counted.reduce((sum, p) => sum + points(p) * tick_value * p.volume, 0);
}

/** El EA de la maestra no mueve ni cierra hasta que el usuario lo autoriza en sus parámetros. */
export const needsPermission = ({ trade_problem }: Account): boolean => trade_problem.includes("autorizo mover y cerrar");

const STATUS: Record<CopyStatus, string> = {
  same: "Igual que la maestra",
  changing: "Cambiando…",
  sl_differs: "SL distinto",
  tp_differs: "TP distinto",
  moves_on_return: "Se moverá al volver",
  closing: "Cerrando…",
  closes_on_return: "Se cerrará al volver",
  unconfirmed: "Sin confirmar",
  not_copied: "No copiada",
};

/** Una copia terminada se da como no copiada, pero con la posición que tuvo. */
export const statusText = (copy: Copy): string =>
  copy.status === "not_copied" && copy.position !== null ? "Cerrada" : STATUS[copy.status];

/** Para la tabla y para la marca de la gráfica. */
export function copySummary(state: PanelState, position: string): { text: string; mark: string } {
  const copies = copiesOf(state, position);
  const open = copies.filter((c) => copyPosition(state, c)).length;
  const waiting = copies.some((c) => c.status === "unconfirmed");
  const mark = copies.some((c) => c.position !== null) ? "copiada" : waiting ? "sin confirmar" : "sin copiar";
  if (open) return { text: `${open} de ${copies.length} ${copies.length === 1 ? "abierta" : "abiertas"}`, mark };
  return { text: waiting ? "Sin confirmar" : mark === "copiada" ? "Cerrada" : "No copiada", mark };
}

export function lotText(account: Account): string {
  if (account.lot?.mode === "multiplier") return `lote × ${lots(account.lot.factor)}`;
  return account.lot?.mode === "proportional" ? "proporcional al saldo" : "mismo lote";
}

/** Lo que va bajo el nombre de la cuenta: lo más urgente, o cómo copia. */
export function accountNote(state: PanelState, account: Account): { text: string; warn: boolean } {
  if (!account.up) return { text: "Sin conexión", warn: true };
  if (account.role === "master") return { text: "Aquí operas tú", warn: false };
  if (account.trade_problem) return { text: "No puede operar", warn: true };
  const copy = copyOf(state, account.account);
  if (copy && copy.status !== "same" && copy.status !== "not_copied") {
    return { text: statusText(copy), warn: copy.status !== "changing" && copy.status !== "closing" };
  }
  if (foreign(state, account).length) return { text: "Posición ajena", warn: true };
  if (state.paused || account.paused) return { text: "En pausa", warn: false };
  return { text: `Copia: ${lotText(account)}`, warn: false };
}

/** Lo que abriría una seguidora con 0,10 en la maestra, a la baja como el copiador. Nada si falta un saldo. */
export function example(state: PanelState, account: Account): number | null {
  const [own, reference] = [account.balance, master(state)?.balance];
  let volume = 0.1;
  if (account.lot?.mode === "multiplier") volume *= account.lot.factor;
  if (account.lot?.mode === "proportional") {
    if (own === null || !reference) return null;
    volume *= own / reference;
  }
  return Math.floor(volume * 100 + 1e-6) / 100;
}

/** El de la operación; sin ninguna, el último que se vio o, al abrir la página, el primero configurado. */
export const chartSymbol = (state: PanelState, position: Position | null, last?: string): string | undefined =>
  position?.symbol ?? last ?? state.symbols.find((s) => s.configured)?.name;

/** Los decimales del símbolo; si no se saben, los que traigan sus precios. */
export function digitsOf(state: PanelState, symbol: string | undefined, prices: number[]): number {
  const known = symbol === undefined ? null : symbolInfo(state, symbol)?.digits;
  const used = prices.map((p) => String(p).split(".")[1]?.length ?? 0);
  return known ?? Math.min(8, Math.max(2, ...used));
}

/** Qué protege a las copias abiertas, según lo que muestra cada cuenta. De lo que no se sabe no se dice nada. */
export function protection(state: PanelState, position: string): { text: string; warn: boolean }[] {
  const all = copiesOf(state, position);
  const groups = new Map<string, { names: string[]; warn: boolean }>();
  for (const copy of all) {
    const account = state.accounts.find((a) => a.account === copy.account);
    const own = copyPosition(state, copy);
    if (!account?.up || !own || ["closing", "closes_on_return", "unconfirmed"].includes(copy.status)) continue;
    const { sl, tp } = own;
    const how = sl && tp ? ", con su SL y su TP puestos en el bróker"
      : sl ? " con su SL puesto en el bróker, sin TP"
      : tp ? " sin SL, con su TP puesto en el bróker" : " sin SL ni TP";
    const group = groups.get(how) ?? { names: [], warn: !sl };
    groups.set(how, group);
    group.names.push(account.name);
  }
  return [...groups].map(([how, { names, warn }]) => {
    const who = names.length === 1 ? `La copia de ${names[0]} sigue abierta`
      : `Las copias${names.length === all.length ? "" : ` de ${listed(names)}`} siguen abiertas`;
    return { text: `${who}${how}.`, warn };
  });
}
