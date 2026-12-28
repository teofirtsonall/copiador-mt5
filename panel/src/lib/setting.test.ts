import { expect, test } from "vitest";

import type { PanelState } from "@/lib/types";

import { scene } from "../../test/scenes";
import { answered, applied, type Change, follow, forgotten, place, readDeviation, readFactor, reconnected, unsavedText, withAliases } from "./setting";

const pause = (paused: boolean, account: string | null = null): Change => ({ action: "pause", account, paused });
const lot: Change = { action: "lot", account: "2002", mode: "multiplier", factor: 0.3 };
const symbol: Change = { action: "symbol", name: "GOLD", max_deviation: 0.3, aliases: { "2002": "XAUUSD" } };
const yes = { id: "a", ok: true, error: null };
const no = (error: string) => ({ id: "a", ok: false, error });
const LOST = { id: "a", ok: false, error: "El coordinador no ha respondido. No se sabe si lo ha hecho", unknown: true };

function state(change?: (s: PanelState) => void): PanelState {
  const s = scene();
  change?.(s);
  return s;
}
const paused = state((s) => { s.paused = true; });
const lotted = state((s) => { s.accounts[2].lot = { mode: "multiplier", factor: 0.3 }; });

test("si el estado ya enseña lo pedido", () => {
  expect([applied(state(), pause(true)), applied(paused, pause(true)), applied(paused, pause(false, "2001"))]).toEqual([false, true, true]);
  expect([applied(state(), lot), applied(lotted, lot)]).toEqual([false, true]);
  expect(applied(state(), { action: "lot", account: "2001", mode: "same" })).toBe(true);
  const own = (aliases: Record<string, string>, configured = true) => state((s) => { Object.assign(s.symbols[0], { max_deviation: 0.1 + 0.2, aliases, configured }); });
  const names: Record<string, string>[] = [{ "2002": "XAUUSD" }, {}, { "2002": "XAUUSD", "2001": "X" }];
  expect(names.map((a) => applied(own(a), symbol))).toEqual([true, false, false]);
  expect(applied(own({ "2002": "XAUUSD" }, false), symbol)).toBe(false);
});

test("un lotaje: ocupado hasta que se ve, y un sí no basta", () => {
  let s = follow(place(state(), lot, 0), state(), 100);
  expect(s).toMatchObject({ busy: true, text: "Guardando…" });
  s = follow(answered(s, yes, 200), state(), 1000);
  expect(s).toMatchObject({ busy: true, text: "Guardando…" });
  expect(follow(s, lotted, 1100)).toMatchObject({ busy: false, bad: false, done: true });
  // Si no llega a verse, no se da por hecho.
  expect(follow(s, state(), 9000)).toMatchObject({ busy: false, bad: true, text: "El coordinador contestó que sí, pero aquí aún no se ve." });
  // Verlo basta: solo se aplica lo guardado.
  expect(follow(place(state(), lot, 0), lotted, 1000)).toMatchObject({ busy: false, done: true });
  // Al rato, o si cambia otra vez, ya no se dice.
  s = follow(s, lotted, 1100);
  expect(follow(s, lotted, 60_000).text).toBe("");
  expect(follow(s, state(), 1200).text).toBe("");
});

test("una pausa rechazada que ya vale conserva su texto hasta que se guarda", () => {
  let s = follow(place(state(), pause(true), 0), paused, 300);
  expect(s.busy).toBe(true); // el segundo clic de un doble clic
  s = follow(s, paused, 1000);
  expect(s).toMatchObject({ busy: false, text: "" });
  s = follow(answered(s, no("El copiado está en pausa, pero no se ha guardado"), 5000), paused, 5000);
  expect(s).toMatchObject({ busy: false, bad: true, text: "El copiado está en pausa, pero no se ha guardado." });
  const unsaved = { ...paused, pause_unsaved: true };
  s = follow(follow(s, unsaved, 5200), unsaved, 90_000);
  expect(s.text).toContain("no se ha guardado");
  expect(follow(s, paused, 90_000).text).toBe("");
  // La respuesta puede llegar antes que el estado.
  const early = answered(place(state(), pause(true), 0), no("En pausa, sin guardar."), 10);
  expect(follow(follow(early, state(), 1000), unsaved, 1200).text).toBe("En pausa, sin guardar.");
});

test("lo rechazado se dice hasta que deja de ser verdad", () => {
  const s = follow(answered(place(paused, pause(false), 0), no("Reinicia. El copiado sigue en pausa."), 100), paused, 1000);
  expect(s).toMatchObject({ busy: false, bad: true, text: "Reinicia. El copiado sigue en pausa." });
  expect(follow(s, paused, 90_000)).toBe(s);
  expect(follow(s, state(), 90_000).bad).toBe(false);
});

test("sin respuesta no se sabe, y si se ve después ya no hay duda", () => {
  for (const [change, after] of [[lot, lotted], [pause(true), paused]] as const) {
    const s = follow(answered(place(state(), change, 0), LOST, 5000), state(), 5000);
    expect(s).toMatchObject({ busy: false, bad: true, text: `${LOST.error}.${change === lot ? "" : " Aquí se ve siempre lo que hay puesto."}` });
    expect(follow(s, after, 9000)).toMatchObject({ bad: false, done: true });
  }
  // Lo que no llegó al coordinador no se ha hecho.
  expect(answered(place(state(), lot, 0), { id: null, ok: false, error: "No hay conexión con el coordinador" }, 10).text)
    .toBe("No hay conexión con el coordinador. No se ha cambiado nada.");
});

test("volver a pedir la pausa que ya está espera a la respuesta", () => {
  const s = follow(place(paused, pause(true), 0), paused, 3000);
  expect(s).toMatchObject({ busy: true, text: "Guardando la pausa…" });
  expect(follow(answered(s, yes, 3100), paused, 3100)).toMatchObject({ busy: false, done: true, text: "La pausa está guardada en config.toml." });
});

test("al reanudar se dice qué sigue en pausa", () => {
  const some = state((s) => { s.accounts[2].paused = true; });
  const s = follow(answered(place({ ...some, paused: true }, pause(false), 0), yes, 100), some, 1000);
  expect(s.text).toMatch(/^Copia reanudada: .* Sigue en pausa: Seguidora 2\.$/);
});

test("lo que se dice al reanudar es lo que pasa ahora, no lo que pasaba al hacerlo", () => {
  const resumed = (change: Change, now: PanelState) => follow(answered(place({ ...paused, accounts: state((s) => { s.accounts[2].paused = true; }).accounts }, change, 0), yes, 100), now, 1000);
  const own = resumed(pause(false, "2002"), state());
  expect(own.text).toBe("Copia lo que abras a partir de ahora. Lo abierto en pausa, o justo al reanudar, no.");
  expect(follow(own, paused, 2000).text).toBe("Su pausa se ha quitado, pero está puesta la general: aún no copia.");
  for (const change of [{ up: false }, { trade_problem: "falta la autorización" }]) {
    expect(follow(own, state((s) => { Object.assign(s.accounts[2], change); }), 2000).text).toBe("Su pausa se ha quitado.");
  }
  expect(follow(own, state((s) => { s.accounts[0].up = false; }), 2000).text).toBe("Su pausa se ha quitado.");
  const general = resumed(pause(false), state());
  expect(general.text).toMatch(/^Copia reanudada: se copia /);
  expect(follow(general, state((s) => { s.accounts[1].paused = s.accounts[2].paused = true; }), 2000).text)
    .toBe("La pausa general se ha quitado. Sigue en pausa: Seguidora 1 y Seguidora 2.");
  expect(follow(general, state((s) => { s.accounts[1].paused = true; s.accounts[2].up = false; }), 2000).text)
    .toBe("La pausa general se ha quitado. Sigue en pausa: Seguidora 1.");
  expect(follow(general, state((s) => { s.accounts[0].up = false; }), 2000).text).toBe("La pausa general se ha quitado.");
});

test("un rechazo de antes de un corte se olvida al volver: puede haberse reiniciado", () => {
  const refused = follow(answered(place(paused, pause(false), 0), no("Reinicia el coordinador."), 100), paused, 1000);
  expect(reconnected(refused, 5000)).toMatchObject({ text: "", bad: false });
  expect(reconnected(refused, 50)).toBe(refused); // se rechazó por el propio corte
  const lost = answered(place(state(), lot, 0), LOST, 100);
  expect(reconnected(lost, 5000)).toBe(lost);
});

test("qué pausas pueden perderse al reiniciar, y cómo conservarlas", () => {
  const differ = "Las pausas de ahora no son las de config.toml: al reiniciar cambiarían.";
  const keep = "La que no esté guardada se perdería: para conservarla, antes de reiniciar guárdala o escribe pausada = true en config.toml,";
  const removed = "Si has quitado otra, borra su pausada = true, o volvería.";
  const own = state((s) => { s.accounts[2].paused = true; });
  expect(unsavedText(paused)).toBe(`${differ} ${keep} al principio. ${removed}`);
  expect(unsavedText(own)).toBe(`${differ} ${keep} debajo de su cuenta. ${removed} La de Seguidora 2 se guarda en Operar, en su cuenta.`);
  expect(unsavedText({ ...own, paused: true }))
    .toBe(`${differ} ${keep} al principio la general, y debajo de su cuenta la de una seguidora. ${removed} La de Seguidora 2 se guarda en Operar, en su cuenta.`);
  expect(unsavedText(state())).toBe("config.toml dice que hay una pausa puesta que aquí se ha quitado: al reiniciar el coordinador volvería. Para evitarlo, quita pausada = true de config.toml.");
  // Sin conexión no hay botón con que guardarla, y el coordinador puede estar cerrado.
  const offline = "Las pausas que había no son las que dice config.toml. La que no esté guardada se perderá al abrir o reiniciar el coordinador: para conservarla, escribe antes pausada = true en config.toml,";
  expect(unsavedText(own, false)).toBe(`${offline} debajo de su cuenta. ${removed}`);
  expect(unsavedText(state(), false)).toBe("config.toml dice que hay una pausa puesta que aquí se había quitado: al abrir o reiniciar el coordinador volverá. Para evitarlo, quita antes pausada = true de config.toml.");
});

test("lo leído se quita en el acto, pero no lo que está en curso ni el freno del doble clic", () => {
  const asked = place(state(), pause(true), 0);
  expect(forgotten(asked)).toBe(asked);
  const s = follow(forgotten(follow(answered(asked, no("Sin guardar."), 50), paused, 100)), paused, 200);
  expect(s).toMatchObject({ busy: true, text: "", bad: false });
  expect(follow(s, paused, 1000).busy).toBe(false);
});

test("el factor: coma decimal, y nunca miles", () => {
  expect(["0,5", " 0.5 ", "2", "0,125", "0.125", "1.500", "100"].map(readFactor)).toEqual([0.5, 0.5, 2, 0.125, 0.125, 1.5, 100]);
  for (const text of ["", "0", "-1", "hola", "100,01", "1e1", "0,000000001", "1.234,5"]) expect(readFactor(text), text).toBeNull();
});

test("la diferencia: lo que puede leerse de dos formas no se adivina", () => {
  expect(["0,5", "0.5", "0.250", "0,00025", "1.234,5", "1000000"].map((t) => readDeviation(t))).toEqual([0.5, 0.5, 0.25, 0.00025, 1234.5, 1e6].map((value) => ({ value })));
  for (const text of ["", "0", "-1", "hola", "1000001", "0,000000001"]) expect(readDeviation(text), text).toHaveProperty("error");
  expect(readDeviation("1.500")).toEqual({ error: "«1.500» puede leerse de dos formas. Escribe 1,50 o 1500." });
});

test("los otros nombres van todos; vacío o igual es llamarse igual", () => {
  const own = { ...scene().symbols[0], aliases: { "2001": "XAUUSD", "2002": "Gold.b" } };
  expect(withAliases(own, {})).toEqual(own.aliases);
  expect(withAliases(own, { "2002": " XAUUSD.a " })).toEqual({ "2001": "XAUUSD", "2002": "XAUUSD.a" });
  expect(withAliases(own, { "2001": "", "2002": "GOLD" })).toEqual({});
  expect(own.aliases).toEqual({ "2001": "XAUUSD", "2002": "Gold.b" });
});
