import { expect, test } from "vitest";

import type { Candle, LiveMessage } from "@/lib/types";

import { scene } from "../../test/scenes";
import { banner, type Live, LOST, receive, START } from "./live";

const at = (i: number, close = 1): Candle => [i * 60_000, 1, 2, 0, close];
const candles = (reset: boolean, list: Candle[], symbol = "GOLD"): LiveMessage => ({ type: "candles", symbol, reset, candles: list });
const state = (): LiveMessage => ({ type: "state", ...scene() });
const all = (...messages: LiveMessage[]) => messages.reduce(receive, START);

test("las velas se unen por hora, y con reset se cambian todas", () => {
  let live = all(candles(true, [at(1), at(2)]), candles(false, [at(2, 5), at(3)]));
  expect(live.chart).toEqual({ symbol: "GOLD", candles: [at(1), at(2, 5), at(3)], problem: null });
  live = receive(live, candles(false, Array.from({ length: 130 }, (_, i) => at(i + 2))));
  expect([live.chart!.candles.length, live.chart!.candles[0], live.chart!.candles.at(-1)]).toEqual([120, at(12), at(131)]);
  expect(receive(live, candles(true, [at(9)])).chart!.candles).toEqual([at(9)]);
  // Las de otro símbolo nunca se mezclan con las que había.
  expect(receive(live, candles(false, [at(9)], "EURUSD")).chart).toEqual({ symbol: "EURUSD", candles: [at(9)], problem: null });
});

test("sin sitio para la gráfica se dice, hasta que llegan sus velas", () => {
  const live = all(candles(true, [at(1)], "EURUSD"), { type: "no_chart", symbol: "GOLD", reason: "No cabe" });
  expect(live.chart).toEqual({ symbol: "GOLD", candles: [], problem: "No cabe" });
  expect(receive(live, candles(true, [at(1)])).chart!.problem).toBeNull();
});

test("el aviso fijo dice qué pasa, y mientras se conecta por primera vez no hay ninguno", () => {
  const down = (reason: string | null): LiveMessage => ({ type: "connection", status: "down", reason });
  expect(banner(START)).toBeNull();
  expect(banner(all({ type: "connection", status: "connecting", reason: null }))).toBeNull();
  expect(banner(all({ type: "connection", status: "up", reason: null }, state()))).toBeNull();
  expect(banner(all(down(null)))).toBe("Sin conexión con el coordinador. Si está cerrado, ábrelo: el panel se conecta solo.");
  expect(banner(all(state(), down(null)))).toBe(
    "Sin conexión con el coordinador. Las cifras son las últimas que llegaron. Si está cerrado, ábrelo: el panel se conecta solo.",
  );
  expect(banner(all(down("clave_local: falta en la configuración")))).toBe("clave_local: falta en la configuración.");
  const refused = banner(all({ type: "connection", status: "refused", reason: "la clave local no coincide" }));
  expect(refused).toContain("la clave local no coincide");
  expect(refused).toContain("reinicia el coordinador y el panel");
});

test("al cortarse la pestaña se conserva lo último, con su motivo si ya lo había", () => {
  const up: Live = all({ type: "connection", status: "up", reason: null }, state());
  const cut = receive(up, LOST);
  expect(cut.state).toBe(up.state);
  expect(banner(cut)).toContain("El panel no responde");
  const refused = all({ type: "connection", status: "refused", reason: "x" });
  expect(receive(refused, LOST)).toBe(refused);
});
