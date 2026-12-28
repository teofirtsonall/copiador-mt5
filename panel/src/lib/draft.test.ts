import { expect, test } from "vitest";

import { position, scene } from "../../test/scenes";
import { advance, commit, conflicts, type Draft, halfway, levels, note, problem, put, read, start, step, toSend, type } from "./draft";

const state = scene();
const gold = position({});
const symbol = state.symbols[0];
const market = { position: gold, symbol, digits: 2 };
const none: Draft = { position: gold.id };
const wrong = "En una compra, el SL debe quedar por debajo del precio.";

test("lee los precios como se escriben en España", () => {
  const two = (text: string) => read(text, 2);
  expect(["3.644,02", "3644,02", "3644.02", " 3644 ", "3.644", "3644,"].map(two)).toEqual([3644.02, 3644.02, 3644.02, 3644, 3644, 3644]);
  expect(two("0.250")).toBe(0.25);
  // Con 3 decimales o más, un solo punto es el decimal: 156.123 no son 156 mil.
  expect([read("156.123", 3), read("1.085", 5), read("1.234.567", 5), read("1,08534", 5)]).toEqual([156.123, 1.085, 1234567, 1.08534]);
});

test("lo que no es un precio no se adivina", () => {
  for (const text of ["hola", "1,2,3", "3,640.12", "36.40,5", "1e3", "-5", "+5", "3 640", "0x10", ",5", ".", "Infinity", "36.4.0", "0.250,5", "0.250.000"]) expect(read(text, 2), text).toBeNaN();
  expect(read("", 2)).toBe(0); // vaciarlo es quitarlo
  expect(read("  ", 2)).toBe(0);
});

test("al escribir solo cuenta lo que cambia, y al salir se enseña ajustado al paso del símbolo", () => {
  const typed = type(none, market, "sl", "3640,123");
  expect(typed.sl).toMatchObject({ text: "3640,123", value: 3640.12, typing: true });
  const { draft, adjusted } = commit(typed, market);
  expect(adjusted).toBe(true);
  expect(draft.sl).toMatchObject({ text: "3.640,12", value: 3640.12, typing: false });
  expect(toSend(draft, gold)).toEqual({ sl: 3640.12 });
  // Escribir lo que ya tiene no es un cambio.
  expect(commit(type(none, market, "sl", "3.633,51"), market).draft).toEqual(none);
  expect(toSend(type(none, market, "sl", "3633,51"), gold)).toEqual({});
  const coarse = { ...market, symbol: { ...symbol, tick_size: 0.25 } };
  expect(commit(type(none, coarse, "sl", "3640,3"), coarse).draft.sl?.text).toBe("3.640,25");
});

test("flechas: 10 puntos; con Mayús, 100", () => {
  let draft = step(none, market, "sl", 1, false);
  expect(draft.sl?.value).toBe(3633.61);
  draft = step(draft, market, "sl", -1, true);
  expect(draft.sl?.value).toBe(3632.61);
  // Con un paso mayor que 10 puntos, va de paso en paso.
  const coarse = { ...market, symbol: { ...symbol, tick_size: 0.25 }, position: position({ sl: 3633.5 }) };
  expect(step(none, coarse, "sl", 1, false).sl?.value).toBe(3633.75);
  expect(step(none, coarse, "sl", 1, true).sl?.value).toBe(3634.5);
  // Sin SL empieza a 100 puntos del precio, en su lado.
  const bare = { ...market, position: position({ sl: 0, tp: 0 }) };
  expect([step(none, bare, "sl", 1, false).sl?.value, step(none, bare, "tp", -1, false).tp?.value]).toEqual([3648.5, 3650.5]);
});

test("SL a la entrada; Asegurar la mitad: entrada 3644,02 y precio 3651,10 → 3647,56", () => {
  const at = { ...market, position: position({ current: 3651.1 }) };
  expect(put(none, at, "sl", at.position.price).sl?.value).toBe(3644.02);
  expect(halfway(at.position)).toBeCloseTo(3647.56);
  expect(put(none, at, "sl", halfway(at.position)).sl).toMatchObject({ value: 3647.56, text: "3.647,56" });
  // En pérdida quedaría por encima del precio: no cambia nada y lo dice.
  const losing = { ...market, position: position({ current: 3639.4 }) };
  const refused = put(none, losing, "sl", losing.position.price);
  expect([note(refused, losing), refused.sl]).toEqual([wrong, undefined]);
  // Cuando ya valdría, no se queda dicho, ni vuelve.
  const later = advance(refused, at);
  expect([note(later, at), note(later, losing)]).toEqual([null, null]);
  expect(advance(refused, losing)).toBe(refused);
});

test("el lado equivocado y lo imposible se explican", () => {
  const say = (kind: "sl" | "tp", text: string, side: "buy" | "sell" = "buy", symbolNow = symbol as typeof symbol | undefined) => {
    const now = { ...market, position: position({ side }), symbol: symbolNow };
    return problem(commit(type(none, now, kind, text), now).draft, now);
  };
  expect(say("sl", "3640")).toBeNull();
  expect(say("sl", "3649,5")).toBe(wrong);
  expect(say("tp", "3649,5")).toBe("En una compra, el TP debe quedar por encima del precio.");
  expect(say("sl", "3640", "sell")).toBe("En una venta, el SL debe quedar por encima del precio.");
  expect(say("tp", "3655", "sell")).toBe("En una venta, el TP debe quedar por debajo del precio.");
  expect(say("sl", "hola")).toBe("El SL no es un precio. Escríbelo así: 3.649,50.");
  expect(say("sl", "3,644")).toBe("El SL está a más del 20 % del precio actual, 3.649,50. Revísalo.");
  expect(say("tp", "4400")).toBe("El TP está a más del 20 % del precio actual, 3.649,50. Revísalo.");
  expect(say("sl", "0")).toBe("Para quitar el SL, deja el campo vacío.");
  // Tampoco si es el ajuste lo que lo deja en cero, y no cuenta como quitarlo.
  expect(say("sl", "0,001")).toBe("Para quitar el SL, deja el campo vacío.");
  expect(toSend(type(none, market, "sl", "0"), market.position).sl).toBeNaN();
  expect(say("sl", "")).toBeNull();
  const blind = { ...symbol, tick_size: null };
  expect(say("sl", "3640", "buy", blind)).toBe("La maestra aún no ha mandado los datos de GOLD. De momento solo se puede quitar el SL o el TP, o cerrar.");
  expect(say("sl", "", "buy", blind)).toBeNull();
});

test("un valor bueno deja de serlo si el precio lo cruza", () => {
  const draft = put(none, market, "sl", 3648);
  expect(problem(draft, market)).toBeNull();
  expect(problem(draft, { ...market, position: position({ current: 3647.9 }) })).toBe(wrong);
});

test("lo que se dibuja sigue a lo escrito solo si es un precio cercano", () => {
  const drawn = (text: string) => levels(type(none, market, "sl", text), market).sl;
  expect([drawn("3"), drawn("36"), drawn("3640"), drawn("hola"), drawn("")]).toEqual([3633.51, 3633.51, 3640, 3633.51, 0]);
});

test("si el SL cambia en MT5 y el campo no se ha tocado, sigue al nuevo; si se ha tocado, se conserva y lo avisa", () => {
  const moved = position({ sl: 3641, tp: 3670 });
  const draft = put(none, market, "sl", 3640);
  expect(levels(draft, { ...market, position: moved })).toEqual({ sl: 3640, tp: 3670 });
  expect(conflicts(draft, moved, 2)).toBe("El SL ha cambiado en la cuenta: ahora es 3.641,00. Tu cambio sigue sin aplicar.");
  expect(conflicts(draft, position({ sl: 0 }), 2)).toBe("El SL ha cambiado en la cuenta: ahora no tiene. Tu cambio sigue sin aplicar.");
  expect(conflicts(draft, gold, 2)).toBeNull();
  // Ya tiene lo que se pedía: no queda nada por aplicar.
  expect(advance(draft, { ...market, position: position({ sl: 3640 }) })).toEqual(none);
  expect(advance(draft, { ...market, position: moved })).toBe(draft);
});

test("con otra posición, o sin ninguna, el borrador desaparece", () => {
  const draft = put(none, market, "sl", 3640);
  expect(advance(draft, { ...market, position: position({ id: "otra" }) })).toEqual({ position: "otra" });
  expect(advance(draft, null)).toEqual({ position: null });
});

test("al enviar, lo escrito a medias se ajusta y se enseña antes", () => {
  const rounded = start(type(none, market, "sl", "3640,123"), market);
  expect(rounded.send).toBeNull();
  expect(note(rounded.draft, market)).toBe("Ajustado a 3.640,12, el precio posible más cercano. Repite para mover.");
  expect(start(rounded.draft, market).send).toEqual({ sl: 3640.12 });
  expect(start(type(none, market, "sl", "3.644"), market).send).toEqual({ sl: 3644 });
  expect(start(type(none, market, "sl", "3655"), market).send).toBeNull();
  expect(start(type(type(none, market, "sl", ""), market, "tp", "3670"), market).send).toEqual({ sl: 0, tp: 3670 });
  expect(start(none, market).send).toBeNull();
  // Lo que se avisó de otra cosa no se queda al enviar.
  const refused = put(put(none, market, "sl", 3640), market, "tp", 3600);
  expect(note(refused, market)).toBe("En una compra, el TP debe quedar por encima del precio.");
  expect(note(start(refused, market).draft, market)).toBeNull();
});
