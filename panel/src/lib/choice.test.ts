import { expect, test } from "vitest";

import type { Candle, PanelState } from "@/lib/types";

import { BUY, copyState, position, scene, SELL } from "../../test/scenes";
import { chartOf, type Choice, NOTHING_CHOSEN, select, settle } from "./choice";

/** Cada estado que llega se asienta sobre lo elegido, como en la página. */
const see = (choice: Choice, ...states: PanelState[]) => states.reduce((c, s) => settle(s, c).choice, choice);
const trade = (state: PanelState, choice: Choice) => settle(state, choice).trade?.id;
/** `S1` copia la compra y `S2`, la venta. */
function split(): PanelState {
  const state = scene();
  state.copies = [copyState({}), copyState({ master: SELL.id, account: "2002", position: "700000002" })];
  return state;
}
/** La copia de la segunda seguidora ya no está. */
function closed(state: PanelState): PanelState {
  state.accounts[2].positions = [];
  Object.assign(state.copies.find((c) => c.account === "2002")!, { status: "not_copied" });
  return state;
}

test("al cerrarse la copia de la seguidora elegida se queda la operación que había", () => {
  const choice = select(split(), NOTHING_CHOSEN, "2002");
  expect(trade(split(), choice)).toBe(SELL.id);
  expect(trade(closed(split()), choice)).toBe(SELL.id);
});

test("si la copia le llega después de elegirla, también", () => {
  const before = split();
  before.copies.pop();
  before.accounts[2].positions = [];
  const choice = see(select(before, NOTHING_CHOSEN, "2002"), before, split());
  expect(trade(split(), choice)).toBe(SELL.id);
  expect(trade(closed(split()), choice)).toBe(SELL.id);
});

test("si la cuenta elegida desaparece, se vuelve a la maestra con la misma operación", () => {
  const choice = select(split(), NOTHING_CHOSEN, "2002");
  const without = split();
  without.accounts.pop();
  expect(settle(without, choice).account?.name).toBe("Maestra");
  expect(trade(without, choice)).toBe(SELL.id);
});

test("sin elegir nada se sigue la regla, aunque se pulse la maestra", () => {
  const before = scene();
  before.copies = [];
  const choice = see(select(before, NOTHING_CHOSEN, "1001"), before);
  expect(trade(before, choice)).toBe(BUY.id);
  const after = scene();
  after.copies = [copyState({ master: SELL.id })];
  expect(trade(after, choice)).toBe(SELL.id); // ahora es la más antigua con copias
});

test("la operación elegida que se cierra deja paso a la que toca", () => {
  const choice = { ...NOTHING_CHOSEN, trade: SELL.id };
  const without = scene();
  without.accounts[0].positions = [BUY];
  expect([trade(scene(), choice), trade(without, choice)]).toEqual([SELL.id, BUY.id]);
});

test("sin operación se conserva el último símbolo, y al abrir vale el primero", () => {
  const empty = scene();
  empty.accounts.forEach((a) => (a.positions = []));
  empty.copies = [];
  empty.symbols.unshift({ ...empty.symbols[0], name: "EURUSD" });
  expect(settle(empty, NOTHING_CHOSEN).choice.symbol).toBe("EURUSD");
  expect(see(NOTHING_CHOSEN, scene(), empty).symbol).toBe("GOLD");
  const other = scene();
  other.accounts[0].positions = [position({ symbol: "US500" })];
  expect(see(NOTHING_CHOSEN, scene(), other).symbol).toBe("US500");
});

test("asentar dos veces lo mismo no cambia nada", () => {
  for (const choice of [NOTHING_CHOSEN, select(split(), NOTHING_CHOSEN, "2002")]) {
    const once = settle(split(), choice).choice;
    expect(settle(split(), once).choice).toBe(once);
  }
});

test("solo se dibujan las velas del símbolo que se ve", () => {
  const candle: Candle = [1, 1, 1, 1, 1];
  const chart = { symbol: "GOLD", candles: [candle], problem: null, old: false };
  const state = scene();
  expect(chartOf(state, chart, "GOLD").candles).toEqual([candle]);
  expect(chartOf(state, { ...chart, old: true }, "GOLD")).toMatchObject({ candles: [candle], old: true });
  expect(chartOf(state, chart, "EURUSD")).toEqual({ candles: [], message: "Esperando las velas…", old: false });
  expect(chartOf(state, { symbol: "GOLD", candles: [], problem: "No cabe", old: false }, "GOLD").message).toBe("No cabe");
  expect(chartOf(state, { symbol: "GOLD", candles: [], problem: "No cabe", old: false }, "EURUSD").message).toBe("Esperando las velas…");
  state.accounts[0].up = false;
  expect(chartOf(state, null, "GOLD").message).toBe("Las velas llegarán cuando se conecte la maestra.");
  expect(chartOf(state, null, undefined).message).toBe("No hay símbolos configurados.");
});
