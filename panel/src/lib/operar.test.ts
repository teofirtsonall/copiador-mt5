import { expect, test } from "vitest";

import type { Copy, Position } from "@/lib/types";

import { copyState, position, scene, SELL } from "../../test/scenes";
import { accountNote, chartSymbol, copyOf, copySummary, digitsOf, example, foreign, needsPermission, protection, shown, statusText, total, valueAt } from "./operar";

const MASTER = "1001";
const [S1, S2] = ["2001", "2002"];
/** La maestra con estas posiciones, y las copias que se digan. */
function trades(positions: Position[], copies: Copy[]) {
  const state = scene();
  state.accounts[0].positions = positions;
  state.copies = copies;
  return state;
}

test("muestra la elegida; si no, la más antigua con copias; si no, la más antigua", () => {
  const [old, mid, late] = [3, 1, 2].map((id, i) => position({ id: String(id), opened_at: 1000 + i }));
  const copies = [copyState({ master: "1", account: S1 }), copyState({ master: "2", account: S2, position: "700000002" })];
  const state = trades([late, mid, old], copies);
  expect(shown(state, "3", MASTER)?.id).toBe("3");
  expect(shown(state, null, MASTER)?.id).toBe("1");
  expect(shown(state, "ya-no-está", MASTER)?.id).toBe("1");
  expect(shown(trades([late, mid, old], []), null, MASTER)?.id).toBe("3");
  // Una copia que su cuenta ya no muestra no está abierta.
  expect(shown(trades([late, old], [copyState({ master: "2", account: S1, status: "not_copied", position: "9" })]), null, MASTER)?.id).toBe("3");
  // Sin hora conocida va detrás de las que sí la tienen, y entre ellas manda el orden de la cuenta.
  const unknown = ["8", "9"].map((id) => position({ id, opened_at: null }));
  expect(shown(trades([...unknown, late], []), null, MASTER)?.id).toBe("2");
  expect(shown(trades(unknown, []), null, MASTER)?.id).toBe("8");
  expect(shown(trades([], []), "3", MASTER)).toBeNull();
});

test("al elegir una seguidora se ve su operación; si no tiene, la que había", () => {
  const state = trades([position({ id: "1" }), position({ id: "2" })], [
    copyState({ master: "1", account: S1 }),
    copyState({ master: "1", account: S2, status: "not_copied", position: null }),
    copyState({ master: "2", account: S2, status: "not_copied", position: null }),
  ]);
  expect(shown(state, "2", S1)?.id).toBe("1");
  expect(shown(state, "2", S2)?.id).toBe("2");
  // Su copia se está cerrando y la maestra ya no tiene la operación: no hay otra que enseñar.
  state.copies.push(copyState({ master: "ya-cerrada", account: S2, status: "closing", position: "700000002" }));
  expect(shown(state, "2", S2)?.id).toBe("2");
  expect(copyOf(state, S2)?.status).toBe("closing");
});

test("total: suma todas las posiciones, también las no copiadas y las ajenas", () => {
  const state = scene();
  expect(total(state)).toEqual({ value: expect.closeTo(30.6), counted: 3, of: 3 });
  state.accounts[1].positions.push(position({ id: "800000001", profit: -5 }));
  expect(total(state).value).toBeCloseTo(25.6);
  expect(foreign(state, state.accounts[1]).map((p) => p.id)).toEqual(["800000001"]);
  expect(foreign(state, state.accounts[0])).toEqual([]);
});

test("una cuenta desconectada queda fuera: 2 de 3", () => {
  const state = scene();
  state.accounts[2].up = false;
  expect(total(state)).toEqual({ value: expect.closeTo(25.12), counted: 2, of: 3 });
  // Conectada, pero aún no se sabe nada de ella.
  Object.assign(state.accounts[1], { balance: null, positions: [] });
  expect(total(state)).toEqual({ value: expect.closeTo(14.16), counted: 1, of: 3 });
});

test("valueAt: compra 0,02 a 3644,02 con SL 3633,51 → −21,02 en la maestra", () => {
  const state = scene();
  state.copies = [];
  expect(valueAt(state, "500000001", 3633.51)).toBeCloseTo(-21.02);
  expect(valueAt(state, SELL.id, 3650)).toBeCloseTo(2.2); // una venta gana al bajar
  // Con las copias, que tienen otro volumen y otro nombre de símbolo; las desconectadas, fuera.
  const all = scene();
  all.accounts[2].positions[0].symbol = "XAUUSD";
  expect(valueAt(all, "500000001", 3633.51)).toBeCloseTo(-52.55);
  all.accounts[2].up = false;
  expect(valueAt(all, "500000001", 3633.51)).toBeCloseTo(-42.04);
  all.accounts[0].up = false;
  expect(valueAt(all, "500000001", 3633.51)).toBeCloseTo(-21.02);
  all.accounts[1].up = false;
  expect(valueAt(all, "500000001", 3633.51)).toBeNull();
  expect(valueAt(all, "no-existe", 3633.51)).toBeNull();
});

test("sin tick_value el resultado es null, no cero", () => {
  for (const field of ["tick_value", "tick_size"] as const) {
    for (const unknown of [null, 0]) {
      const state = scene();
      state.symbols[0][field] = unknown;
      expect(valueAt(state, "500000001", 3633.51), `${field} ${unknown}`).toBeNull();
    }
  }
  expect(valueAt({ ...scene(), symbols: [] }, "500000001", 3633.51)).toBeNull();
});

test("estado de cada copia, en palabras", () => {
  const text = (status: Copy["status"], position: string | null = "7") => statusText(copyState({ status, position }));
  expect(text("same")).toBe("Igual que la maestra");
  expect(text("changing")).toBe("Cambiando…");
  expect(text("sl_differs")).toBe("SL distinto");
  expect(text("tp_differs")).toBe("TP distinto");
  expect(text("moves_on_return")).toBe("Se moverá al volver");
  expect(text("closing")).toBe("Cerrando…");
  expect(text("closes_on_return")).toBe("Se cerrará al volver");
  expect(text("unconfirmed", null)).toBe("Sin confirmar");
  expect(text("not_copied", null)).toBe("No copiada");
  expect(text("not_copied")).toBe("Cerrada");
});

test("resumen de las copias de una operación", () => {
  const state = scene();
  expect(copySummary(state, "500000001")).toEqual({ text: "2 de 2 abiertas", mark: "copiada" });
  expect(copySummary(state, SELL.id)).toEqual({ text: "No copiada", mark: "sin copiar" });
  state.accounts[1].positions = [];
  state.copies[0].status = "not_copied";
  expect(copySummary(state, "500000001").text).toBe("1 de 2 abiertas");
  state.accounts[2].positions = [];
  state.copies[1].status = "not_copied";
  expect(copySummary(state, "500000001")).toEqual({ text: "Cerrada", mark: "copiada" });
  Object.assign(state.copies[0], { status: "unconfirmed", position: null });
  state.copies[1].position = null;
  expect(copySummary(state, "500000001")).toEqual({ text: "Sin confirmar", mark: "sin confirmar" });
});

test("bajo el nombre de cada cuenta va lo que más importa", () => {
  const state = scene();
  const note = (i: number) => accountNote(state, state.accounts[i]);
  expect([0, 1, 2].map((i) => note(i).text)).toEqual(["Aquí operas tú", "Copia: mismo lote", "Copia: lote × 0,50"]);
  state.accounts[2].lot = { mode: "multiplier", factor: 0.125 };
  expect(note(2).text).toBe("Copia: lote × 0,125");
  state.accounts[1].lot = { mode: "proportional" };
  expect(note(1)).toEqual({ text: "Copia: proporcional al saldo", warn: false });
  state.paused = true;
  expect(note(1)).toEqual({ text: "En pausa", warn: false });
  state.copies[0].status = "sl_differs";
  expect(note(1)).toEqual({ text: "SL distinto", warn: true });
  state.copies[0].status = "changing";
  expect(note(1)).toEqual({ text: "Cambiando…", warn: false });
  state.accounts[2].positions.push(position({ id: "9" }));
  expect(note(2)).toEqual({ text: "Posición ajena", warn: true });
  state.accounts[1].trade_problem = "el trading algorítmico está desactivado";
  expect(note(1)).toEqual({ text: "No puede operar", warn: true });
  state.accounts[1].up = false;
  expect(note(1)).toEqual({ text: "Sin conexión", warn: true });
});

test("lo que se abriría con 0,10 en la maestra", () => {
  const state = scene();
  expect([1, 2].map((i) => example(state, state.accounts[i]))).toEqual([0.1, 0.05]);
  state.accounts[1].lot = { mode: "multiplier", factor: 0.29 };
  expect(example(state, state.accounts[1])).toBeCloseTo(0.02);
  state.accounts[1].lot = { mode: "proportional" };
  expect(example(state, state.accounts[1])).toBeCloseTo(0.09);
  state.accounts[0].balance = null;
  expect(example(state, state.accounts[1])).toBeNull();
  // Como `prepare` en core/src/opening.rs: a la baja, sin errores de decimales, y nunca sube al mínimo.
  const by = (factor: number) => example(state, state.accounts[1], { mode: "multiplier", factor });
  expect([0.1, 0.09, 0.0999, 0.7, 0.79999999, 1.1, 100].map(by)).toEqual([0.01, 0, 0, 0.07, 0.07, 0.11, 10]);
});

test("símbolo y decimales de la gráfica", () => {
  const state = scene();
  expect(chartSymbol(state, SELL)).toBe("GOLD");
  state.symbols.unshift({ ...state.symbols[0], name: "RARO", configured: false });
  expect(chartSymbol(state, null)).toBe("GOLD");
  expect(chartSymbol({ ...state, symbols: [] }, null)).toBeUndefined();
  expect(digitsOf(state, "GOLD", [])).toBe(2);
  state.symbols[1].digits = null;
  expect(digitsOf(state, "GOLD", [1.1, 1.08534, 1])).toBe(5);
  expect(digitsOf(state, "GOLD", [3644])).toBe(2);
});

test("con la maestra caída se dice la protección que tiene de verdad cada copia", () => {
  const state = scene();
  const texts = () => protection(state, "500000001").map((p) => p.text);
  const [first, second] = [state.accounts[1].positions[0], state.accounts[2].positions[0]];
  expect(texts()).toEqual(["Las copias siguen abiertas, con su SL y su TP puestos en el bróker."]);
  first.sl = 0;
  expect(protection(state, "500000001")).toEqual([
    { text: "La copia de Seguidora 1 sigue abierta sin SL, con su TP puesto en el bróker.", warn: true },
    { text: "La copia de Seguidora 2 sigue abierta, con su SL y su TP puestos en el bróker.", warn: false },
  ]);
  first.tp = second.sl = second.tp = 0;
  expect(texts()).toEqual(["Las copias siguen abiertas sin SL ni TP."]);
  second.sl = 3633.51;
  expect(texts()[1]).toBe("La copia de Seguidora 2 sigue abierta con su SL puesto en el bróker, sin TP.");
  // De una cuenta caída, o de una copia que se cierra o sin confirmar, no se afirma nada.
  state.accounts[2].up = false;
  expect(texts()).toEqual(["La copia de Seguidora 1 sigue abierta sin SL ni TP."]);
  for (const status of ["closing", "closes_on_return", "unconfirmed"] as const) {
    state.copies[0].status = status;
    expect(texts(), status).toEqual([]);
  }
});

test("solo falta el permiso si es eso lo que dice el EA de la maestra", () => {
  const says = (trade_problem: string) => needsPermission({ ...scene().accounts[0], trade_problem });
  expect(says("falta la autorización «Maestra: autorizo mover y cerrar desde el panel» en los parámetros del EA")).toBe(true);
  expect([says(""), says("el trading algorítmico está desactivado")]).toEqual([false, false]);
});
