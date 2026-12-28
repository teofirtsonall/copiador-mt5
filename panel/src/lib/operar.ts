import type { Account, Copy, CopyStatus, Lot, PanelState, Position, SymbolInfo } from "@/lib/types";

import { exact, listed, lots } from "./format";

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

/** En qué cuentas no existe un símbolo con el nombre con que se busca. `checking`: acaba de cambiar, y aún no han contestado. */
export function symbolNotes(state: PanelState, { name, aliases, missing_in }: SymbolInfo, checking: boolean): { text: string; warn: boolean }[] {
  const notes: { text: string; warn: boolean }[] = [];
  const missing = state.accounts.filter((a) => missing_in.includes(a.account));
  if (checking && missing.length) return [{ text: `Comprobando si está en ${listed(missing.map((a) => a.name))}…`, warn: false }];
  const lacking = new Map<string, string[]>();
  for (const { account, name: owner, role, up } of missing) {
    // Lo que se sabe de ella es de antes de caerse: puede que el nombre haya cambiado después.
    if (!up) notes.push({ text: `${owner} no está conectada: al volver se sabrá si lo tiene.`, warn: false });
    // Sin él en la maestra no se puede ni abrir.
    else if (role === "master") notes.push({ text: `Falta en ${owner}: no se copia.`, warn: true });
    else lacking.set(aliases[account] ?? name, [...(lacking.get(aliases[account] ?? name) ?? []), owner]);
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
  if (account.lot?.mode === "multiplier") return `lote × ${exact(account.lot.factor)}`;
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

const UNIT = 1e8;
const whole = (value: number, unit: number) => BigInt(Math.max(0, Math.round(value * unit)));

/**
 * Lo que abriría una seguidora con 0,10 en la maestra, con las cuentas de `prepare` (`core/src/opening.rs`): a la baja
 * y sin subir nunca al mínimo; cero es que no se copia. El paso, el mínimo y el máximo de su bróker no llegan al
 * panel: se cuenta con 0,01, el habitual. Nada si falta un saldo.
 */
export function example(state: PanelState, account: Account, lot: Lot | null = account.lot): number | null {
  const [own, reference] = [account.balance, master(state)?.balance];
  let [part, of] = [BigInt(1), BigInt(1)];
  if (lot?.mode === "multiplier") [part, of] = [whole(lot.factor, UNIT), BigInt(UNIT)];
  if (lot?.mode === "proportional") {
    if (own === null || !reference || reference < 0) return null;
    [part, of] = [whole(own, 100), whole(reference, 100)];
  }
  const volume = (whole(0.1, UNIT) * part) / of;
  return Number(volume / whole(0.01, UNIT)) / 100;
}

/** El ejemplo, en palabras. `edited`: con un lotaje que aún no está guardado. */
export function exampleText(state: PanelState, account: Account, lot: Lot, edited: boolean): { text: string; warn: boolean } {
  const opens = example(state, account, lot);
  if (opens === null) return { text: "Para dar un ejemplo falta saber el saldo de las dos cuentas.", warn: false };
  const start = edited ? "Con este lotaje, si abres" : "Si abres";
  if (!opens) return { text: `${start} 0,10 en la maestra, aquí no se copiará: saldrían menos de 0,01, el mínimo habitual.`, warn: true };
  return { text: `${start} 0,10 en la maestra, aquí se abrirán ${lots(opens)}.`, warn: false };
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
