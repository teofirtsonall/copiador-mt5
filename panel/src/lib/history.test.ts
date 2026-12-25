import { readFileSync } from "node:fs";
import { afterEach, expect, test } from "vitest";

import type { CopyStatus, Operation, OperationSide, PanelState } from "@/lib/types";

import { account, foreign, HISTORY, operation, side } from "../../test/history";
import { BUY, copyState, position, scene, SELL } from "../../test/scenes";
import { byDay, dayName, dayOf, known, lookBack, NO_REASON, range, reasonText, scaleOf, signature, startOf, sum, type Day, totalOf, unsettled, wider, withState } from "./history";

const NOW = new Date(2026, 11, 24, 11, 1);
const [M, S1, S2] = ["1001", "2001", "2002"];
const ALL = [M, S1, S2];
const at = (day: number, hours = 10, minutes = 0, seconds = 0) => new Date(2026, 11, day, hours, minutes, seconds).getTime();
/** Con todo pedido desde el día 1 y nada recién cerrado. */
const merged = (ops: Operation[], state: PanelState) => withState(ops, state, at(1), {});
const missing = (ops: Operation[], state: PanelState) => unsettled(ops, state, {});
const days = (list: Day[]) => list.map((d) => d.day);
const zone = process.env.TZ;
afterEach(() => { process.env.TZ = zone; });

test("la suma de los días es la suma de las cuentas y la de la tabla", () => {
  // Mil operaciones de céntimos que en coma flotante se descuadran: 0,1 + 0,2…
  const many = Array.from({ length: 1000 }, (_, i) =>
    operation({ position: `${i}`, opened_at: at(1 + (i % 24), 9), profits: [0.1, 0.2, -1.15], closed_at: at(1 + (i % 24)) }));
  for (const ops of [HISTORY, many]) {
    const list = byDay(ops, NOW);
    const accounts = sum(list).totals;
    const table = list.flatMap((d) => d.rows).flatMap((r) => Object.values(r.cells)).reduce((n, c) => n + (c.kind === "closed" ? c.cents : 0), 0);
    expect(totalOf(accounts, ALL)).toBe(table);
    expect(list.reduce((n, d) => n + totalOf(d.totals, ALL), 0)).toBe(table);
    expect(Object.values(accounts).every(Number.isInteger)).toBe(true);
  }
  expect(sum(byDay(many, NOW)).totals).toEqual({ [M]: 10_000, [S1]: 20_000, [S2]: -115_000 });
});

test("una operación cerrada en dos días sale en los dos, cada uno con lo suyo", () => {
  const op = operation({ position: "1", opened_at: at(21), closed_at: at(21, 12), profits: [5, 5, 2.5] });
  op.sides[1].closed_at = at(22, 9);
  const list = byDay([op], NOW);
  expect(list.map((d) => [d.day, d.totals])).toEqual([["2026-12-21", { [M]: 500, [S2]: 250 }], ["2026-12-22", { [S1]: 500 }]]);
  expect(list[0].rows[0].cells[S1]).toEqual({ kind: "other_day", day: "2026-12-22" });
  expect(list[1].rows[0].cells[M]).toEqual({ kind: "other_day", day: "2026-12-21" });
});

test("las abiertas salen hoy y no suman", () => {
  const op = operation({ position: "1", opened_at: at(18), closed_at: null });
  const list = byDay([op], NOW);
  expect(list).toMatchObject([{ day: "2026-12-24", totals: {} }]);
  expect(list[0].rows[0].cells[M]).toEqual({ kind: "open" });
  // Cerrada ya en la maestra: ese día cuenta lo suyo, y la copia abierta sigue hoy.
  op.sides[0] = side({ account: M, profit: 7, closed_at: at(22) });
  expect(byDay([op], NOW).map((d) => [d.day, d.totals])).toEqual([["2026-12-22", { [M]: 700 }], ["2026-12-24", {}]]);
  // Sin posición conocida no se sabe si se abrió.
  op.sides[1].position = null;
  expect(byDay([op], NOW)[1].rows[0].cells[S1]).toEqual({ kind: "unconfirmed" });
});

test("sin resultado y sin nada abierto, cuenta el día en que se abrió, y no suma", () => {
  const op = operation({ position: "1", opened_at: at(18), closed_at: null });
  op.sides.forEach((s) => (s.status = "no_data"));
  expect(byDay([op], NOW)).toMatchObject([{ day: "2026-12-18", totals: {}, rows: [{ cells: { [M]: { kind: "no_data" } } }] }]);
});

test("5 días son días con operaciones; 30, días naturales", () => {
  expect(range("today", NOW, HISTORY)).toEqual({ from: at(24, 0), to: at(25, 0) });
  expect(range("30d", NOW, HISTORY)).toEqual({ from: new Date(2026, 10, 25).getTime(), to: at(25, 0) });
  // 18, 21, 22, 23 y 24: entre medias hay un fin de semana.
  expect(range("5d", NOW, HISTORY)).toEqual({ from: at(18, 0), to: at(25, 0) });
  // Hoy sin operaciones no gasta un día.
  const before = HISTORY.filter((o) => o.opened_at < at(24, 0));
  expect(range("5d", NOW, before).from).toBe(at(17, 0));
  expect(range("5d", NOW, []).from).toBe(at(24, 0));
  // Lo cerrado antes de lo que se pidió es solo un trozo de aquel día: no cuenta.
  const split = operation({ position: "1", opened_at: at(1), closed_at: at(1, 12), profits: [1, 1, 1] });
  split.sides[1].closed_at = at(23);
  expect(range("5d", NOW, [split], at(10, 0)).from).toBe(at(23, 0));
});

test("se pregunta por 30 días, y por más si no hay 5 con operaciones", () => {
  const few = HISTORY.filter((o) => o.opened_at > at(22, 0));
  expect(wider("5d", NOW, { operations: few, days: 30 })).toBe(90);
  expect(wider("5d", NOW, { operations: few, days: 90 })).toBe(365);
  expect(wider("5d", NOW, { operations: few, days: 365 })).toBe(365);
  expect(wider("5d", NOW, { operations: HISTORY, days: 30 })).toBe(30);
  expect(wider("30d", NOW, { operations: few, days: 30 })).toBe(30);
  expect(wider("today", NOW, { operations: few, days: 365 })).toBe(365); // lo ya sabido vale
  expect(wider("5d", NOW, null)).toBe(30);
  const { from, to } = lookBack(365, NOW);
  expect(to - from).toBeLessThanOrEqual(366 * 86_400_000);
});

test("el día es el del PC: cerrada a las 23:59 y a las 00:01", () => {
  const one = (closed_at: number) => operation({ position: `${closed_at}`, opened_at: at(20), closed_at, profits: [1, 1, 1] });
  expect(days(byDay([one(at(22, 23, 59, 59)), one(at(23, 0, 0, 0)), one(at(23, 0, 1))], NOW))).toEqual(["2026-12-22", "2026-12-23"]);
});

test("los días de cambio de hora tienen 23 y 25 horas", () => {
  process.env.TZ = "Europe/Madrid";
  const hours = (now: Date) => {
    const { from, to } = range("today", now, []);
    return (to - from) / 3_600_000;
  };
  expect(hours(new Date(2026, 2, 29, 12))).toBe(23);
  expect(hours(new Date(2026, 9, 25, 12))).toBe(25);
  const { from, to } = range("30d", new Date(2026, 9, 25, 23, 30), []);
  expect([dayOf(from), new Date(from).getHours(), dayOf(to), new Date(to).getHours()]).toEqual(["2026-09-26", 0, "2026-10-26", 0]);
  expect(startOf("2026-10-26")).toBe(to);
  for (let day = 0; day < 366; day++) {
    const span = lookBack(365, new Date(2026, 0, 1 + day, 12));
    expect(span.to - span.from).toBeLessThanOrEqual(366 * 86_400_000);
  }
});

test("cada Reason de core y Off tienen su frase", () => {
  const source = readFileSync(new URL("../../../core/src/types.rs", import.meta.url), "utf8");
  const body = source.match(/pub enum Reason \{([\s\S]*?)\n\}/)![1];
  const names = [...body.matchAll(/^ {4}([A-Z]\w+),/gm)].map((m) => m[1]);
  expect(names.length).toBeGreaterThanOrEqual(17);
  const texts = [...names, "Off"].map((name) => [name, reasonText(name)]);
  for (const [name, text] of texts) {
    expect(text, name).not.toBe(NO_REASON);
    expect(text, name).toMatch(/^[A-ZÁÉÍÓÚ].*\.$/);
    expect(text, name).not.toMatch(/[a-z][A-Z]/);
  }
  expect(new Set(texts.map(([, text]) => text)).size).toBe(texts.length);
  expect([reasonText("Nuevo"), reasonText(null), reasonText("toString")]).toEqual([NO_REASON, NO_REASON, NO_REASON]);
});

test("lo abierto en la maestra que el historial no trae se añade desde el estado", () => {
  const state = scene();
  const ops = merged([], state);
  expect(ops.map((o) => [o.position, o.kind, o.opened_at, o.sides.map((s) => [s.account, s.status, s.reason])])).toEqual([
    [SELL.id, "master", SELL.opened_at, [[M, "open", null], [S1, "not_copied", "SlaveNotFree"], [S2, "not_copied", "SlaveNotFree"]]],
    [BUY.id, "master", BUY.opened_at, [[M, "open", null], [S1, "open", null], [S2, "open", null]]],
  ]);
  expect(ops[1].sides[2]).toMatchObject({ position: "700000002", volume: 0.01, price: 3644.02 });
  // Lo que ya trae no se repite.
  expect(merged(ops as Operation[], state)).toEqual(ops);
  // Una copia ya terminada que tampoco viene: no se sabe cuánto dio. Una dudosa, ni si se abrió.
  state.accounts[1].positions = [];
  Object.assign(state.copies[0], { status: "not_copied", reason: "ClosedInSlave" });
  Object.assign(state.copies[1], { status: "unconfirmed", position: null });
  expect(merged([], state)[1].sides.map((s) => [s.status, s.position])).toEqual([["open", BUY.id], ["no_data", "700000001"], ["unconfirmed", null]]);
});

test("«no_data» con la posición en el estado es que sigue abierta", () => {
  const state = scene();
  const op = operation({ position: SELL.id, opened_at: at(23), closed_at: null, copied: "SlaveNotFree" });
  op.sides[0].status = "no_data";
  const lone = operation({ position: "ya-cerrada", opened_at: at(23), closed_at: null, copied: "SlaveNotFree" });
  lone.sides[0].status = "no_data";
  const ops = merged([op, lone], state);
  const status = (id: string) => ops.find((o) => o.position === id)!.sides[0].status;
  expect([status(SELL.id), status("ya-cerrada")]).toEqual(["open", "no_data"]);
  expect(op.sides[0].status).toBe("no_data"); // no se toca lo recibido
  // Con las copias cerradas otro día, sale ese día con lo suyo y hoy como abierta.
  const old = operation({ position: SELL.id, opened_at: at(21), closed_at: at(22), profits: [0, 4, 2] });
  old.sides[0] = side({ account: M, position: SELL.id, status: "no_data" });
  const list = byDay(merged([old], state), NOW);
  expect(list.map((d) => d.day)).toEqual(["2026-12-22", "2026-12-24"]);
  expect(list[1].rows.find((r) => r.operation.position === SELL.id)!.cells).toEqual({
    [M]: { kind: "open" }, [S1]: { kind: "other_day", day: "2026-12-22" }, [S2]: { kind: "other_day", day: "2026-12-22" },
  });
});

test("una posición ajena abierta en una seguidora sale como abierta a mano, y una copia sin confirmar no", () => {
  const state = scene();
  state.accounts[1].positions.push(position({ id: "8", opened_at: null }));
  const added = merged([], state).filter((o) => o.kind === "foreign");
  expect(added.map((o) => [o.account, o.position, o.opened_at, o.sides.map((s) => s.status)])).toEqual([[S1, "8", state.at, ["open"]]]);
  state.copies.push(copyState({ master: "9", status: "unconfirmed", position: null }));
  expect(merged([], state).filter((o) => o.kind === "foreign")).toEqual([]);
  // La copia de una operación que ya cerró la maestra viene en el historial: no es ajena.
  state.copies.pop();
  const copied = operation({ position: "9", opened_at: at(24), closed_at: null });
  copied.sides[1].position = "8";
  expect(merged([copied], state).filter((o) => o.kind === "foreign")).toEqual([]);
});

test("se vuelve a preguntar solo por lo que acaba de cerrar", () => {
  const state = scene();
  const closed = operation({ position: "1", opened_at: at(24, 9), closed_at: at(24, 10), profits: [1, 1, 1] });
  expect(missing([closed], state)).toBe(false);
  const without = (status: OperationSide["status"], own: string | null) => {
    const op: Operation = structuredClone(closed);
    Object.assign(op.sides[1], { status, position: own });
    return missing([op], state);
  };
  expect([without("no_data", "7"), without("open", "7")]).toEqual([false, false]); // cerró hace una hora: ya no llegará
  // Las demás acaban de cerrar, o se vio desaparecer.
  closed.sides[0].closed_at = state.at - 60_000;
  expect([without("no_data", "7"), without("open", "7")]).toEqual([true, true]);
  closed.sides[0].closed_at = state.at - 66_000;
  expect(without("no_data", "7")).toBe(false);
  closed.sides[1] = { ...closed.sides[1], status: "no_data", closed_at: null, position: "7" };
  expect([60_000, 66_000].map((ago) => unsettled([closed], state, { [`${S1} 7`]: state.at - ago }))).toEqual([true, false]);
  expect(without("open", "700000001")).toBe(false);
  expect(without("not_copied", null)).toBe(false);
});

test("una copia que ya no está: cerró antes de lo pedido, acaba de cerrar o no se sabe", () => {
  const state = scene();
  const [from, id] = [at(20), "700000001"];
  state.accounts[1].positions = [];
  Object.assign(state.copies[0], { status: "not_copied", reason: "ClosedInSlave" });
  const copy = (gone = {}) => withState([], state, from, gone).find((o) => o.position === BUY.id)!.sides[1].status;
  expect(copy()).toBe("no_data"); // se abrió hoy: vendría en el historial
  state.accounts[0].positions[0].opened_at = at(19);
  expect(copy()).toBe("earlier");
  // Recién cerrada se espera su resultado; pasado el plazo, si no vino en el historial es que cerró antes.
  expect([0, 64_000, 66_000, 2 * 86_400_000].map((ago) => copy({ [`${S1} ${id}`]: state.at - ago }))).toEqual(["no_data", "no_data", "earlier", "earlier"]);
  // Sin confirmar, aunque el historial la dé por abierta y se conozca su posición.
  Object.assign(state.copies[0], { status: "unconfirmed" });
  expect(copy()).toBe("unconfirmed");
  const op = operation({ position: BUY.id, opened_at: at(19), closed_at: null });
  expect(byDay(withState([op], state, from, {}), NOW).at(-1)!.rows.find((r) => r.operation.position === BUY.id)!.cells[S1]).toEqual({ kind: "unconfirmed" });
  // Con resultado, manda el resultado.
  const done = operation({ position: BUY.id, opened_at: at(19), closed_at: at(23), profits: [1, 1, 1] });
  expect(withState([done], state, from, {}).find((o) => o.position === BUY.id)!.sides[1].status).toBe("closed");
});

test("lo que no se sabe se cuenta aparte, y una sola vez por operación", () => {
  const op = operation({ position: "1", opened_at: at(21), closed_at: at(22), profits: [1, 2, 3] });
  Object.assign(op.sides[1], { status: "no_data", closed_at: null, profit: null });
  op.sides[2].closed_at = at(23);
  const days = byDay([op], NOW);
  expect(days.map((d) => [d.totals, d.missing])).toEqual([[{ [M]: 100 }, { [S1]: 1 }], [{ [S2]: 300 }, { [S1]: 1 }]]);
  const sums = sum(days);
  expect(sums).toEqual({ totals: { [M]: 100, [S2]: 300 }, missing: { [S1]: 1 } });
  expect([[S1], [M], [M, S1, S2], ["otra"]].map((accounts) => known(sums, accounts))).toEqual([
    { cents: null, missing: 1 }, { cents: 100, missing: 0 }, { cents: 400, missing: 1 }, { cents: 0, missing: 0 },
  ]);
});

test("al guardarse resultados se vuelve a preguntar", () => {
  const state = scene();
  expect(signature({ ...state, results: 1 })).not.toBe(signature(state));
  expect(signature({ ...state, at: 0, notices: [] })).toBe(signature(state));
  // Una copia que se resuelve tarde: si no, se quedaría «Sin confirmar».
  const first = (status: CopyStatus) => signature({ ...state, copies: state.copies.map((c, i) => (i ? c : { ...c, status })) });
  expect(first("unconfirmed")).not.toBe(first("not_copied"));
  expect(first("unconfirmed")).not.toBe(first("same"));
  // Al mover el SL cambia sin parar, y al historial no le afecta.
  expect(first("changing")).toBe(first("same"));
});

test("Late y Settling dicen todo lo que abarcan en core/src/opening.rs", () => {
  expect(reasonText("Late")).toMatch(/más de 3 segundos.*más de 2/);
  expect(reasonText("Settling")).toMatch(/al conectarse la maestra.*sincronizaba/);
});

test("a las cuentas que faltan no se les inventa nada", () => {
  const op = foreign({ position: "1", opened_at: at(23), closed_at: at(23, 11), profit: 3.1 });
  expect(byDay([op], NOW)).toMatchObject([{ totals: { [S1]: 310 } }]);
  expect(byDay([op], NOW)[0].rows[0].cells[M]).toBeUndefined();
  const orphan = operation({ position: "2", opened_at: at(23), closed_at: at(23, 11), profits: [0, 1, 2] });
  orphan.account = account.old;
  orphan.sides.shift();
  expect(byDay([orphan], NOW)[0].totals).toEqual({ [S1]: 100, [S2]: 200 });
});

test("el nombre de cada día, con el mes si hay otro igual más cerca", () => {
  expect(["2026-12-24", "2026-12-23", "2026-11-25", "2026-11-24"].map((d) => dayName(d, NOW))).toEqual(["Hoy", "Mié 23", "Mié 25", "Mar 24 nov"]);
});

test("escala de las barras: con el cero, en pasos redondos y también con importes muy pequeños o grandes", () => {
  expect(scaleOf([1510, -860])).toEqual({ lo: -1000, hi: 2000, step: 1000 });
  expect(scaleOf([2170, -1140])).toEqual({ lo: -2000, hi: 3000, step: 1000 });
  expect(scaleOf([0, 0])).toEqual({ lo: 0, hi: 1000, step: 1000 });
  expect(scaleOf([-500])).toEqual({ lo: -600, hi: 0, step: 200 });
  expect(scaleOf([3])).toEqual({ lo: 0, hi: 3, step: 1 });
  expect(scaleOf([123_456_789])).toEqual({ lo: 0, hi: 150_000_000, step: 50_000_000 });
});
