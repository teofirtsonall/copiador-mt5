import { expect, test } from "vitest";

import type { Answer, PanelState } from "@/lib/types";

import { BUY, copyState, scene, SELL } from "../../test/scenes";
import { admits, answered, closeText, follow, moveText, type Order, pending, place, progress } from "./order";

const move = { action: "move", position: BUY.id, sl: 3640 } as const;
const close = { action: "close", position: BUY.id } as const;
const closeCopy = { action: "close_copy", position: BUY.id, account: "2001" } as const;
const BUSY = "Espera a que termine el cambio anterior.";
const LOST = "El coordinador no ha respondido. No se sabe si lo ha hecho";
const yes = { ok: true, error: null };

/** Con el SL nuevo en las `n` primeras cuentas. Las copias que faltan están cambiando. */
function moved(n: number, change?: (state: PanelState) => void): PanelState {
  const state = scene();
  state.accounts.slice(0, n).forEach((a) => (a.positions[0] = { ...a.positions[0], sl: 3640 }));
  state.copies.slice(Math.max(0, n - 1), 2).forEach((c) => { if (n) c.status = "changing"; });
  change?.(state);
  return state;
}
/** Sin la posición en las `n` primeras cuentas. */
function closed(n: number, change?: (state: PanelState) => void): PanelState {
  const state = scene();
  state.accounts.slice(0, n).forEach((a) => a.positions.shift());
  if (n) state.copies.slice(0, 2).forEach((c, i) => (c.status = i + 1 < n ? "not_copied" : "closing"));
  change?.(state);
  return state;
}
const after = (order: Order, state: PanelState, outcomes: Record<string, Answer> = {}, now = 1000) => follow(order, state, outcomes, now);
const sent = (action: Parameters<typeof place>[1], state = scene()) => place(state, action, 0);
const accepted = (action: Parameters<typeof place>[1], state = scene()) => answered(sent(action, state), { id: "a", ...yes }, 10);

test("progreso: 1 de 3, 2 de 3, 3 de 3, según las fotos; el outcome por sí solo no dice aplicado", () => {
  const copies = scene().copies.slice(0, 2);
  expect([0, 1, 2, 3].map((n) => progress(moved(n), copies, move))).toEqual([0, 1, 2, 3].map((done) => ({ done, of: 3 })));
  let order = accepted(move);
  expect(order).toMatchObject({ busy: true, text: "Aplicado en 0 de 3 cuentas…" });
  order = after(order, moved(0), { a: yes });
  expect(order).toMatchObject({ busy: true, over: false, text: "Aplicado en 0 de 3 cuentas…" });
  for (const n of [1, 2]) {
    order = after(order, moved(n), { a: yes });
    expect(order).toMatchObject({ busy: true, over: false, text: `Aplicado en ${n} de 3 cuentas…` });
  }
  order = after(order, moved(3), { a: yes });
  expect(order).toMatchObject({ busy: false, over: true, bad: false, text: "Aplicado en 3 de 3 cuentas." });
  // Lo que pase después no cambia lo que se dijo.
  expect(after(order, moved(0))).toBe(order);
});

test("solo cuentan las cuentas conectadas y el campo pedido", () => {
  const state = moved(2, (s) => { s.accounts[2].up = false; s.copies[1].status = "moves_on_return"; });
  const order = after(accepted(move, state), state);
  expect(order).toMatchObject({ busy: false, over: true, text: "Aplicado en 2 de 2 cuentas. Seguidora 2 se moverá al volver." });
  // Su TP es otro, pero se pidió el SL.
  const other = moved(3, (s) => { s.accounts[1].positions[0].tp = 1; s.copies[0].status = "tp_differs"; });
  expect(after(accepted(move), other).text).toBe("Aplicado en 3 de 3 cuentas.");
  // El bróker de la seguidora lo redondeó y el copiador lo da por igual.
  const rounded = moved(3, (s) => { s.accounts[2].positions[0].sl = 3640.1; });
  expect(after(accepted(move), rounded).text).toBe("Aplicado en 3 de 3 cuentas.");
});

test("una copia que no lo acepta no se cuenta, y se dice cuál", () => {
  const order = after(accepted(move), moved(2, (s) => (s.copies[1].status = "sl_differs")));
  expect(order).toMatchObject({ busy: false, over: true, bad: true, text: "Aplicado en 2 de 3 cuentas. Seguidora 2 no tiene lo mismo que la maestra." });
  // La que ya lo tiene no cuenta como rechazada aunque su TP sea otro: falta la que está cambiando.
  expect(after(accepted(move), moved(2, (s) => (s.copies[0].status = "tp_differs"))).over).toBe(false);
});

test("una copia lenta no bloquea para siempre, y se sigue contando", () => {
  let order = after(accepted(move), moved(2), { a: yes }, 1000);
  order = after(order, moved(2), {}, 9000);
  expect(order.busy).toBe(true);
  order = after(order, moved(2), {}, 12_000);
  expect(order).toMatchObject({ busy: false, over: false, text: "Aplicado en 2 de 3 cuentas…" });
  expect(after(order, moved(3), {}, 60_000)).toMatchObject({ over: true, text: "Aplicado en 3 de 3 cuentas." });
});

test("lo que se rechaza se explica y libera el botón", () => {
  expect(answered(sent(move), { id: "a", ok: false, error: BUSY }, 10)).toMatchObject({ busy: false, over: true, bad: false, text: BUSY });
  const rejected = "El bróker lo rechazó: está demasiado cerca del precio.";
  const order = after(accepted(move), moved(0), { a: { ok: false, error: rejected } });
  // Se sabe que no se hizo: no hay nada más que esperar.
  expect(order).toMatchObject({ busy: false, over: true, bad: true, text: rejected });
  // Si no se sabe, aún puede verse.
  // Lo dice la marca, no cómo empiece el texto: el de un corte es otro.
  const unknown = after(accepted(move), moved(0), { a: { ok: false, error: "Se ha cortado la conexión.", unknown: true } });
  expect(unknown).toMatchObject({ busy: false, over: false, bad: true });
  expect(after(unknown, moved(1)).text).toBe("Aplicado en 1 de 3 cuentas…");
  expect(after(accepted(move), moved(0), { a: { ok: false, error: "No se ha podido confirmar." } }).over).toBe(true);
});

test("«Espera a que termine…» se quita cuando ya se admite otra y llega una foto más nueva", () => {
  const at = (seconds: number, busy: boolean) => moved(0, (s) => {
    s.at += seconds * 1000;
    if (busy) s.master_order = { action: "change", position: BUY.id, sl: 3640 };
  });
  let order = after(answered(sent(move), { id: "a", ok: false, error: BUSY }, 10), at(0, true));
  expect(order.text).toBe(BUSY);
  order = after(order, at(0, false)); // el mismo momento: aún no se sabe nada nuevo
  expect(order.text).toBe(BUSY);
  order = after(order, at(2, true));
  expect(order.text).toBe(BUSY);
  expect(after(order, at(4, false)).text).toBe("");
  // Un rechazo de verdad se queda.
  const no = after(answered(sent(move), { id: "a", ok: false, error: "No." }, 10), at(0, false));
  expect(after(no, at(4, false)).text).toBe("No.");
});

test("el outcome puede llegar antes que la respuesta, sin ella o tras un 504 con el mismo id", () => {
  const early = { a: { ok: false, error: "No" } };
  const waiting = after(sent(move), moved(0), early); // aún no se sabe que es el suyo
  expect(waiting.busy).toBe(true);
  expect(after(answered(waiting, { id: "a", ...yes }, 20), moved(0), early)).toMatchObject({ busy: false, text: "No." });

  const lost = answered(sent(move), { id: "a", ok: false, error: LOST, unknown: true }, 5000);
  expect(lost).toMatchObject({ busy: false, over: false, bad: true, text: `${LOST}.` });
  expect(after(lost, moved(0), {}, 6000).text).toBe(`${LOST}.`);
  expect(after(lost, moved(0), early)).toMatchObject({ busy: false, bad: true, text: "No." });
  // Se hizo: el outcome no basta para decirlo, y la foto sí, haya outcome o no.
  expect(after(lost, moved(0), { a: yes })).toMatchObject({ bad: false, text: "Aplicado en 0 de 3 cuentas…" });
  expect(after(after(lost, moved(0), { a: yes }, 6000), moved(0), {}, 12_000)).toMatchObject({ busy: false, bad: true });
  expect(after(lost, moved(1))).toMatchObject({ bad: false, text: "Aplicado en 1 de 3 cuentas…" });
  // Y una respuesta que no trae id.
  expect(answered(sent(move), { id: null, ok: false, error: "El panel no responde", unknown: true }, 20).busy).toBe(false);
});

test("si no llega nada, no se queda ocupado ni se da por hecho", () => {
  const silent = "No se ha podido confirmar. Mira la cuenta antes de repetir.";
  expect(after(accepted(move), moved(0), {}, 7000).busy).toBe(true);
  expect(after(accepted(move), moved(0), {}, 9000)).toMatchObject({ busy: false, bad: true, text: silent });
  const done = after(accepted(move), moved(0), { a: yes }, 1000);
  expect(after(done, moved(0), {}, 5000).busy).toBe(true);
  expect(after(done, moved(0), {}, 7000)).toMatchObject({ busy: false, bad: true, text: "La maestra contestó que sí, pero su cuenta aún no lo muestra. Míralo antes de repetir." });
});

test("si la maestra cambia otra vez, o la operación se cierra, deja de contarse", () => {
  const order = after(accepted(move), moved(1));
  const again = moved(1, (s) => (s.accounts[0].positions[0].sl = 3641));
  expect(after(order, again)).toMatchObject({ busy: false, over: true, text: "" });
  expect(after(order, closed(1))).toMatchObject({ busy: false, over: true, text: "" });
  expect(after(accepted(move), closed(1))).toMatchObject({ busy: false, over: true, bad: true, text: "Compra de GOLD: se cerró antes de moverla." });
});

test("cerrar todo: cuenta las que ya no la tienen", () => {
  let order = accepted(close);
  expect(order.text).toBe("Compra de GOLD: cerrada en 0 de 3 cuentas…");
  for (const n of [1, 2]) {
    order = after(order, closed(n), { a: yes });
    expect(order).toMatchObject({ busy: true, seen: true, text: `Compra de GOLD: cerrada en ${n} de 3 cuentas…` });
  }
  expect(after(order, closed(3))).toMatchObject({ busy: false, over: true, text: "Compra de GOLD: cerrada en 3 de 3 cuentas." });
  const down = (s: PanelState) => { s.accounts[2].up = false; };
  const state = closed(2, (s) => { down(s); s.copies[1].status = "closes_on_return"; });
  const before = scene();
  down(before);
  expect(after(accepted(close, before), state).text).toBe("Compra de GOLD: cerrada en 2 de 2 cuentas. Seguidora 2 se cerrará al volver.");
  // Si la maestra se cae antes, no se sabe: no se dice que esté cerrada.
  expect(after(accepted(close), closed(0, (s) => (s.accounts[0].up = false)))).toMatchObject({ busy: true, seen: false });
});

test("una operación sin copias se nombra en la maestra", () => {
  expect(accepted({ action: "close", position: SELL.id }).text).toBe("Venta de GOLD: cerrando en la maestra…");
  const gone = scene();
  gone.accounts[0].positions.pop();
  expect(after(accepted({ action: "close", position: SELL.id }), gone).text).toBe("Venta de GOLD: cerrada en la maestra.");
  expect(accepted({ action: "move", position: SELL.id, sl: 3660 }).text).toBe("Moviendo en la maestra…");
});

test("cerrar una copia: hasta que lo confirma su historial", () => {
  let order = accepted(closeCopy);
  expect(order).toMatchObject({ busy: true, text: "Cerrando la copia de Seguidora 1…" });
  const step = (status: "closing" | "unconfirmed" | "not_copied" | "closes_on_return", open: boolean) => {
    const state = scene();
    state.copies[0] = copyState({ status });
    if (!open) state.accounts[1].positions = [];
    return state;
  };
  order = after(order, step("closing", true));
  expect(order).toMatchObject({ busy: true, seen: true });
  expect(after(order, step("closing", false))).toMatchObject({ busy: true, over: false });
  expect(after(order, step("closes_on_return", true))).toMatchObject({ busy: false, over: true, text: "La copia de Seguidora 1 se cerrará al volver." });
  expect(after(order, step("not_copied", false))).toMatchObject({ busy: false, over: true, text: "Copia cerrada en Seguidora 1. La maestra sigue abierta." });
  const both = step("not_copied", false);
  both.accounts[0].positions.shift();
  expect(after(order, both).text).toBe("Copia cerrada en Seguidora 1.");
});

test("los botones dicen qué se hará y en cuántas cuentas", () => {
  const state = scene();
  expect(moveText(state, BUY, { sl: 3640 })).toBe("Mover en 3 cuentas");
  expect(moveText(state, BUY, { sl: 0 })).toBe("Quitar el SL en 3 cuentas");
  expect(moveText(state, BUY, { sl: 0, tp: 0 })).toBe("Quitar el SL y el TP en 3 cuentas");
  expect(moveText(state, BUY, { sl: 0, tp: 3670 })).toBe("Mover el TP y quitar el SL en 3 cuentas");
  expect(moveText(state, SELL, { sl: 3660 })).toBe("Mover en la maestra");
  expect(closeText(state, BUY)).toBe("Cerrar en 3 cuentas");
  expect(closeText(state, SELL)).toBe("Cerrar en la maestra");
  state.accounts[2].up = false;
  expect(moveText(state, BUY, { sl: 3640 })).toBe("Mover en 2 cuentas");
});

test("qué se admite mientras hay algo en marcha", () => {
  const other = { action: "move", position: SELL.id } as const;
  const closeOther = { action: "close", position: SELL.id } as const;
  const all = [move, close, other, closeOther];
  const admitted = (order: Order | undefined, state = scene()) => all.map((asked) => admits(state, order, asked));
  expect(admitted(undefined)).toEqual([true, true, true, true]);
  // La de otra pestaña.
  expect(admitted(undefined, { ...scene(), master_order: { action: "close", position: BUY.id } })).toEqual([false, false, false, false]);
  expect(admitted(accepted(move))).toEqual([false, false, false, false]);
  // La maestra ya contestó: cerrar no espera a verlo.
  expect(admitted(after(accepted(move), moved(0), { a: yes }))).toEqual([false, true, false, true]);
  // Ya se ve en la maestra, y faltan copias.
  expect(admitted(after(accepted(move), moved(1)))).toEqual([false, true, true, true]);
  expect(admitted(after(accepted(close), scene(), { a: yes }))).toEqual([false, false, false, true]);
  expect(admitted(after(accepted(close), closed(1)))).toEqual([false, false, true, true]);
  // Una copia: solo espera a la suya.
  expect(admits(scene(), accepted(closeCopy), closeCopy)).toBe(false);
  expect(admits(scene(), accepted(closeCopy), { ...closeCopy, position: SELL.id })).toBe(true);
});

test("el reloj solo hace falta si al pasar el tiempo se dirá otra cosa", () => {
  const no = after(accepted(move), moved(0), { a: { ok: false, error: "No." } });
  const lost = answered(sent(move), { id: "a", ok: false, error: LOST, unknown: true }, 5000);
  const slow = after(after(accepted(move), moved(2)), moved(2), {}, 60_000);
  expect([no, lost, slow].map(pending)).toEqual([false, false, false]);
  expect([accepted(move), after(accepted(move), moved(1)), after(lost, moved(0), { a: yes })].map(pending)).toEqual([true, true, true]);
});
