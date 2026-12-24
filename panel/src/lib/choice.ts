import type { Account, Candle, PanelState, Position } from "@/lib/types";

import type { Live } from "./live";
import { chartSymbol, copyOf, shown } from "./operar";

/** Lo que ha elegido el usuario, y el símbolo que se está viendo. */
export type Choice = { account: string | null; trade: string | null; symbol: string | undefined };
export const NOTHING_CHOSEN: Choice = { account: null, trade: null, symbol: undefined };

/** Qué se enseña con lo elegido. `choice` vuelve puesta al día, y es la misma si no cambia nada. */
export function settle(state: PanelState, choice: Choice): { choice: Choice; account: Account | undefined; trade: Position | null } {
  const account = state.accounts.find((a) => a.account === choice.account) ?? state.accounts.find((a) => a.role === "master");
  const trade = shown(state, choice.trade, account?.account ?? "");
  const symbol = chartSymbol(state, trade, choice.symbol);
  // La que tiene copiada la seguidora queda como elegida: si su copia se cierra, se sigue viendo la misma.
  const followed = trade && account?.role === "slave" && copyOf(state, account.account)?.master === trade.id;
  const next = { ...choice, symbol, trade: followed ? trade.id : choice.trade };
  return { choice: next.symbol === choice.symbol && next.trade === choice.trade ? choice : next, account, trade };
}

/** Se guarda la operación que se verá con la cuenta nueva, que puede ser la que ya se veía. */
export function select(state: PanelState, choice: Choice, account: string): Choice {
  const before = settle(state, choice);
  if (before.account?.account === account) return before.choice;
  return { ...before.choice, account, trade: shown(state, before.trade?.id ?? null, account)?.id ?? null };
}

/** Las velas de ese símbolo, nunca las de otro, o por qué no hay. `old`: son de antes de un corte. */
export function chartOf(state: PanelState, chart: Live["chart"], symbol: string | undefined): { candles: Candle[]; message: string; old: boolean } {
  const own = chart && chart.symbol === symbol ? chart : null;
  const up = state.accounts.some((a) => a.role === "master" && a.up);
  const waiting = !symbol ? "No hay símbolos configurados." : up ? "Esperando las velas…" : "Las velas llegarán cuando se conecte la maestra.";
  return { candles: own?.candles ?? [], message: own?.problem ?? waiting, old: own?.old ?? false };
}
