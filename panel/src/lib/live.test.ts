import { expect, test } from "vitest";

import type { Candle, LiveMessage } from "@/lib/types";

import { scene } from "../../test/scenes";
import { banner, type Live, LOST, receive, stale, START } from "./live";

const at = (i: number, close = 1): Candle => [i * 60_000, 1, 2, 0, close];
const candles = (reset: boolean, list: Candle[], symbol = "GOLD"): LiveMessage => ({ type: "candles", symbol, reset, candles: list });
const state = (): LiveMessage => ({ type: "state", ...scene() });
const all = (...messages: LiveMessage[]) => messages.reduce(receive, START);

test("las velas se unen por hora, y con reset se cambian todas", () => {
  let live = all(candles(true, [at(1), at(2)]), candles(false, [at(2, 5), at(3)]));
  expect(live.chart).toEqual({ symbol: "GOLD", candles: [at(1), at(2, 5), at(3)], problem: null, old: false });
  live = receive(live, candles(false, Array.from({ length: 130 }, (_, i) => at(i + 2))));
  expect([live.chart!.candles.length, live.chart!.candles[0], live.chart!.candles.at(-1)]).toEqual([120, at(12), at(131)]);
  expect(receive(live, candles(true, [at(9)])).chart!.candles).toEqual([at(9)]);
  // Las de otro símbolo nunca se mezclan con las que había.
  expect(receive(live, candles(false, [at(9)], "EURUSD")).chart).toEqual({ symbol: "EURUSD", candles: [at(9)], problem: null, old: false });
});

test("sin sitio para la gráfica se dice, hasta que llegan sus velas", () => {
  const live = all(candles(true, [at(1)], "EURUSD"), { type: "no_chart", symbol: "GOLD", reason: "No cabe" });
  expect(live.chart).toEqual({ symbol: "GOLD", candles: [], problem: "No cabe", old: false });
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

test("con cifras ya en pantalla, todo lo que no sea estar conectado las hace viejas y lleva aviso", () => {
  expect(stale(START)).toBe(false);
  for (const status of ["connecting", "down", "refused"] as const) {
    const live = all(state(), { type: "connection", status, reason: status === "refused" ? "x" : null });
    expect(stale(live), status).toBe(true);
    expect(banner(live), status).toContain("Las cifras son las últimas que llegaron.");
  }
  expect(stale(all(state(), { type: "connection", status: "up", reason: null }))).toBe(false);
});

test("si cae el propio panel se dice que hay que abrirlo, también si antes fallaba el coordinador", () => {
  const up: Live = all({ type: "connection", status: "up", reason: null }, state());
  const cut = receive(up, LOST);
  expect(cut.state).toBe(up.state);
  expect(banner(cut)).toContain("Vuelve a abrir el panel");
  for (const status of ["down", "refused"] as const) {
    const before = all({ type: "connection", status, reason: "motivo" });
    // El panel corta tras decir un fallo de configuración: un solo corte no prueba que haya caído.
    const once = receive(before, LOST);
    expect(banner(once), status).toContain("motivo");
    expect(banner(receive(once, LOST)), status).toContain("Vuelve a abrir el panel");
    // Si vuelve a decirlo en cada intento, sigue vivo.
    const alive = receive(receive(once, { type: "connection", status, reason: "motivo" }), LOST);
    expect(banner(alive), status).toContain("motivo");
  }
});

test("las velas de antes de un corte son viejas hasta que llegan todas otra vez", () => {
  const up: LiveMessage = { type: "connection", status: "up", reason: null };
  const before = all(up, state(), candles(true, [at(1), at(2)]));
  expect(before.chart!.old).toBe(false);
  for (const cut of [LOST, { type: "connection", status: "down", reason: null }] as const) {
    let live = [cut, up, state()].reduce(receive, before);
    expect([stale(live), live.chart!.old]).toEqual([false, true]);
    live = receive(live, candles(false, [at(9)])); // con un hueco en medio
    expect(live.chart!.old).toBe(true);
    expect(receive(live, candles(true, [at(9)])).chart).toMatchObject({ candles: [at(9)], old: false });
  }
});

test("sin conexión la hora sigue, y el estado no cambia", () => {
  const live = all(state());
  expect(live.now).toBe(live.state!.at);
  const later = receive(live, { type: "clock", now: live.now + 1000 });
  expect([later.now, later.state]).toEqual([live.now + 1000, live.state]);
});

test("lo que deja de estar abierto se recuerda, también si cerró durante un corte", () => {
  const [open, shut] = [scene(), scene()];
  shut.accounts[1].positions = [];
  shut.at += 5000;
  const live = all({ type: "state", ...open }, { type: "connection", status: "down", reason: null }, { type: "state", ...shut }, { type: "state", ...shut, at: shut.at + 2000 });
  expect(live.gone).toEqual({ "2001 700000001": shut.at });
  expect(receive(live, { type: "state", ...open }).gone).toEqual({}); // MT5 aún sincronizaba
});

test("lo que cerró hace más de un minuto se olvida", () => {
  const [open, shut] = [scene(), scene()];
  shut.accounts[1].positions = [];
  const live = all({ type: "state", ...open }, { type: "state", ...shut });
  const after = (ms: number) => receive(live, { type: "state", ...shut, at: shut.at + ms });
  expect(after(64_000).gone).toEqual({ "2001 700000001": shut.at });
  expect(after(66_000).gone).toEqual({});
  // Tampoco lo nuevo arrastra lo viejo.
  expect(Object.keys(receive(live, { type: "state", ...shut, at: shut.at + 66_000, accounts: shut.accounts.map((a) => ({ ...a, positions: [] })) }).gone)).not.toContain("2001 700000001");
});

test("se guarda cómo acabó cada petición, solo de las últimas", () => {
  const outcome = (i: number, error: string | null = null): LiveMessage => ({ type: "outcome", id: `p${i}`, ok: error === null, error });
  const { outcomes } = all(state(), ...Array.from({ length: 21 }, (_, i) => outcome(i)), outcome(21, "No."));
  expect(Object.keys(outcomes)).toHaveLength(20);
  expect(outcomes.p21).toEqual({ ok: false, error: "No." });
  expect([outcomes.p1, outcomes.p2]).toEqual([undefined, { ok: true, error: null }]);
});
