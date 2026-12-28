import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { GET as place } from "@/app/api/operation/route";
import { dayOf } from "@/lib/history";
import type { Operation, PanelState } from "@/lib/types";
import { type Link, sharedLink } from "@/server/link";

import { FakeCoordinator } from "../../test/fake-coordinator";
import { answered, foreign, HISTORY, OPEN, operation } from "../../test/history";
import { position, scene } from "../../test/scenes";
import { current, operations, results, times } from "./queries";

const KEY = "clave-muy-secreta";
const SERVER = "XMGlobal-MT5 7";
const dir = mkdtempSync(join(tmpdir(), "panel-asistente-"));
let fake: FakeCoordinator;
let history: Operation[];

beforeEach(async () => {
  fake = await FakeCoordinator.start();
  history = [...OPEN, ...HISTORY];
  fake.state = scene();
  fake.answer = ({ id, action, from, to }) =>
    action === "history" ? { type: "reply", id, ok: true, error: null, data: answered(history, from, to) } : { type: "reply", id, ok: true, error: null, data: null };
  const path = join(dir, "config.toml");
  writeFileSync(path, `clave_local = "${KEY}"\npuerto = ${fake.port}\n`);
  vi.stubEnv("COPIADOR_CONFIG", path);
});
afterEach(async () => {
  const slot = globalThis as { copiadorLinks?: Record<string, Link> };
  Object.values(slot.copiadorLinks ?? {}).forEach((l) => l.close());
  delete slot.copiadorLinks;
  await fake.stop();
  vi.unstubAllEnvs();
});
afterAll(() => rmSync(dir, { recursive: true }));

const at = (day: number, hours = 10, minutes = 0) => new Date(2026, 11, day, hours, minutes).getTime();
const WEEK = { desde: "2026-12-18", hasta: "2026-12-24" };
/** Sin nada abierto. */
const quiet = (): PanelState => ({ ...scene(), copies: [], accounts: scene().accounts.map((a) => ({ ...a, positions: [] })) });
/** Lo que contesta una consulta que ha ido bien. */
async function ok<T extends object>(answer: Promise<T>): Promise<Exclude<T, { error: string }>> {
  const got = await answer;
  expect(got).not.toHaveProperty("error");
  return got as Exclude<T, { error: string }>;
}

describe("los totales coinciden con los de la pantalla Historial", () => {
  // Los mismos números que comprueba test/historial.spec.ts en la pantalla.
  test("cinco días, con dos operaciones abiertas que no suman", async () => {
    const got = await ok(results(WEEK));
    expect(got).toMatchObject({ operaciones: 10, de_ellas_abiertas: 2, moneda: "USD", total: { resultado: 91.85 } });
    expect(got.por_cuenta).toEqual([
      { cuenta: "Maestra", resultado: 32.9, operaciones: 10 },
      { cuenta: "Seguidora 1", resultado: 39.3, copiadas: 8, de: 10 },
      { cuenta: "Seguidora 2", resultado: 19.65, copiadas: 8, de: 10 },
    ]);
    expect(got.por_dia.map((d) => [d.dia, d.total.resultado])).toEqual([
      ["2026-12-18", 31], ["2026-12-21", -21.5], ["2026-12-22", 21.6], ["2026-12-23", 37.75], ["2026-12-24", 23],
    ]);
    expect(got.por_dia.map((d) => d.de_ellas_abiertas)).toEqual([0, 0, 0, 0, 2]);
    expect(got).not.toHaveProperty("avisos");
  });

  test("treinta días", async () => {
    const got = await ok(results({ desde: "2026-11-25", hasta: "2026-12-24" }));
    expect(got).toMatchObject({ operaciones: 42, total: { resultado: 320.95 } });
    expect(got.por_cuenta.map((a) => a.resultado)).toEqual([131.5, 126.3, 63.15]);
    expect((await ok(operations({ desde: "2026-11-25", hasta: "2026-12-24" }))).total).toEqual({ resultado: 320.95 });
  });

  test("una operación cerrada en dos días cuenta en cada uno lo suyo", async () => {
    const op = operation({ position: "1", opened_at: at(23, 9), closed_at: at(23, 9, 30), profits: [-10, -10, 2] });
    op.sides[2].closed_at = at(24, 8, 5);
    history = [op];
    fake.state = quiet();
    expect(await ok(results(WEEK))).toMatchObject({ operaciones: 1, total: { resultado: -18 } });
    expect((await ok(results({ desde: "2026-12-23", hasta: "2026-12-23" }))).total).toEqual({ resultado: -20 });
    const last = await ok(operations({ desde: "2026-12-24", hasta: "2026-12-24" }));
    expect(last).toMatchObject({ hay: 1, total: { resultado: 2 } });
    expect(last.operaciones[0].cuentas.map((s) => [s.estado, s.resultado, s.cerrada])).toEqual([
      ["cerrada fuera del periodo: no suma", undefined, "2026-12-23 09:30"], ["cerrada fuera del periodo: no suma", undefined, "2026-12-23 09:30"], ["cerrada", 2, "2026-12-24 08:05"],
    ]);
  });

  test("lo que falta se dice, y no es un cero", async () => {
    const op = operation({ position: "1", opened_at: at(23), closed_at: at(23, 11), profits: [7, 0, 3] });
    Object.assign(op.sides[1], { status: "no_data", close_price: null, closed_at: null, profit: null, closed_by: null });
    history = [op];
    fake.state = quiet();
    const got = await ok(results(WEEK));
    expect(got.total).toEqual({ resultado: 10, resultados_que_faltan: 1 });
    expect(got.por_cuenta[1]).toMatchObject({ resultado: null, resultados_que_faltan: 1 });
  });
});

test("el periodo son los dos días enteros, hora del PC, por la conexión de solo lectura", async () => {
  await ok(results({ desde: "2026-12-22", hasta: "2026-12-23" }));
  expect(fake.panel(true).received[1]).toMatchObject({ action: "history", from: at(22, 0), to: at(24, 0) });
  await ok(results({ desde: "2026-10-15", hasta: "2026-11-14" })); // 31, con un cambio de hora en muchos países
});

test("un periodo imposible, al revés o de más de 31 días se explica sin preguntar", async () => {
  const bad = [
    ["2026-02-30", "2026-03-01"], ["2026-13-01", "2026-13-02"], ["24/12/2026", "24/12/2026"], ["", "2026-12-24"], ["hoy", "hoy"], ["0001-01-01", "0001-01-02"],
    ["2026-12-24", "2026-12-23"], ["2026-11-23", "2026-12-24"],
  ];
  for (const [desde, hasta] of bad) {
    for (const ask of [operations, results, times]) expect(await ask({ desde, hasta }), desde).toEqual({ error: expect.stringMatching(/AAAA-MM-DD|posterior|31 días/) });
  }
  expect(fake.panels).toHaveLength(0);
});

test("las operaciones se filtran por cuenta y por si se copiaron", async () => {
  const some = operation({ position: "1", opened_at: at(23, 8), closed_at: at(23, 8, 30), profits: [4, 4, 0] });
  some.sides[2] = { ...OPEN[0].sides[2], reason: "BelowMinimum" };
  history = [some, foreign({ position: "9", opened_at: at(23, 7), closed_at: at(23, 7, 45), profit: 5 }), ...HISTORY];
  fake.state = quiet();
  const day = { desde: "2026-12-23", hasta: "2026-12-23" };
  const hours = async (filter: object) => (await ok(operations({ ...day, ...filter }))).operaciones.map((o) => o.abierta.slice(11));
  expect(await hours({})).toEqual(["09:47", "08:00", "07:00"]);
  expect(await hours({ cuenta: null, copiadas: null })).toEqual(["09:47", "08:00", "07:00"]);
  expect(await hours({ copiadas: true })).toEqual(["09:47", "08:00"]);
  expect(await hours({ copiadas: false })).toEqual(["08:00"]);
  expect(await hours({ cuenta: " seguidora 2 " })).toEqual(["09:47", "08:00"]);
  expect(await hours({ cuenta: "Seguidora 2", copiadas: true })).toEqual(["09:47"]);
  expect(await hours({ cuenta: "Maestra", copiadas: false })).toEqual(["08:00"]);

  const got = await ok(operations({ ...day, cuenta: "Seguidora 1" }));
  expect(got).toMatchObject({ hay: 3, de_ellas_abiertas: 0, total: { resultado: 24.1 }, por_cuenta: [{ cuenta: "Seguidora 1", resultado: 24.1, copiadas: 2, de: 2, a_mano: 1 }] });
  expect(got.operaciones[0].cuentas).toEqual([
    { cuenta: "Seguidora 1", estado: "cerrada", resultado: 15.1, cerrada: "2026-12-23 10:53", cerrada_por: "la maestra", lotes: 0.02, entrada: 3632.5, salida: 3640.05, tardo_segundos: expect.any(Number) },
  ]);
  expect(got.operaciones[2]).toMatchObject({ sentido: "venta", origen: "abierta a mano en Seguidora 1" });
  const missed = await ok(operations({ ...day, copiadas: false }));
  expect(missed.operaciones[0].cuentas[2]).toEqual({ cuenta: "Seguidora 2", estado: "no copiada", motivo: expect.stringContaining("menos del mínimo") });
});

test("con una cuenta elegida, abiertas son las que lo están en ella", async () => {
  const day = { desde: "2026-12-24", hasta: "2026-12-24" };
  // La venta sigue abierta en la maestra y no se copió: en Seguidora 1 solo está abierta la compra.
  expect(await ok(operations({ ...day, cuenta: "Maestra" }))).toMatchObject({ hay: 3, de_ellas_abiertas: 2 });
  expect(await ok(operations({ ...day, cuenta: "Seguidora 1" }))).toMatchObject({ hay: 3, de_ellas_abiertas: 1 });
});

describe("un resultado que está por llegar se distingue del que falta", () => {
  const WAIT = expect.stringContaining("aún no ha llegado");
  /** La compra se cierra en todas las cuentas, y se ve en el estado antes de que su resultado se guarde. */
  async function close(): Promise<void> {
    await ok(current());
    const state = scene();
    state.accounts.forEach((a, i) => (a.positions = i ? [] : [state.accounts[0].positions[1]]));
    fake.push({ accounts: state.accounts, copies: state.copies.slice(2) });
    await vi.waitFor(async () => expect((await ok(current())).cuentas[1].posiciones).toBe(0));
  }

  test("recién cerrada", async () => {
    await close();
    const waiting = structuredClone(OPEN[1]);
    waiting.sides.forEach((s) => (s.status = "no_data"));
    history = [OPEN[0], waiting, ...HISTORY];
    const today = { desde: "2026-12-24", hasta: "2026-12-24" };
    expect((await ok(results(today))).avisos).toEqual([WAIT]);
    const got = await ok(operations(today));
    expect(got.avisos).toEqual([WAIT]);
    expect(got.operaciones[1].cuentas.map((s) => s.estado)).toEqual(Array(3).fill("esperando el resultado"));
    // Pasado un minuto largo ya no se espera.
    fake.push({ at: fake.state.at + 70_000 });
    await vi.waitFor(async () => expect(await ok(results(today))).not.toHaveProperty("avisos"));
    expect((await ok(operations(today))).operaciones[1].cuentas[0].estado).toBe("sin dato");
  });

  test("abierta otro día, el registro no la da hasta tener su resultado", async () => {
    history = HISTORY;
    await close();
    expect((await ok(results({ desde: "2026-12-24", hasta: "2026-12-24" }))).avisos).toEqual([WAIT]);
    // En un periodo que no llega a hoy no cambia nada.
    expect(await ok(results({ desde: "2026-12-21", hasta: "2026-12-23" }))).not.toHaveProperty("avisos");
  });

  test("una copia recién cerrada de una operación antigua no se cerró antes del periodo", async () => {
    const state = scene();
    state.accounts[0].positions[0].opened_at = at(20);
    fake.state = state;
    history = HISTORY;
    await ok(current());
    const after = structuredClone(state);
    after.accounts[1].positions = [];
    Object.assign(after.copies[0], { status: "not_copied", reason: "ClosedInSlave" });
    fake.push({ accounts: after.accounts, copies: after.copies });
    await vi.waitFor(async () => expect((await ok(current())).cuentas[1].posiciones).toBe(0));
    const got = await ok(operations({ desde: "2026-12-24", hasta: "2026-12-24" }));
    expect(got.operaciones.find((o) => o.abierta.startsWith("2026-12-20"))!.cuentas[1].estado).toBe("esperando el resultado");
  });
});

test("la maestra abierta desde hace días y sus copias cerradas otro día: no falta ningún resultado", async () => {
  const state = scene();
  state.at = at(22, 11);
  state.accounts[0].positions = [{ ...state.accounts[0].positions[0], opened_at: at(20) }];
  state.copies = state.copies.slice(0, 2);
  fake.state = state;
  // Lo que contesta el registro el 24: nada, porque las copias cerraron antes y tienen su resultado.
  history = [];
  await ok(current());
  const shut = { accounts: state.accounts.map((a, i) => (i ? { ...a, positions: [] } : a)), copies: state.copies.map((c) => ({ ...c, status: "not_copied" as const, reason: "ClosedInSlave" })) };
  fake.push(shut);
  const today = { desde: "2026-12-24", hasta: "2026-12-24" };
  await vi.waitFor(async () => expect((await ok(current())).cuentas[1].posiciones).toBe(0));
  fake.push({ at: at(24, 11) });
  await vi.waitFor(async () => expect((await ok(current())).hora).toBe("2026-12-24 11:00"));
  const got = await ok(results(today));
  expect(got.total).toEqual({ resultado: 0 });
  expect(got).not.toHaveProperty("avisos");
  expect((await ok(operations(today))).operaciones[0].cuentas.map((s) => s.estado)).toEqual(["abierta", "cerrada antes del periodo", "cerrada antes del periodo"]);
});

test("una copia recién abierta que aún no se ve en su cuenta no espera ningún resultado", async () => {
  const state = scene();
  state.accounts[1].positions = [];
  history = [{ ...OPEN[1], opened_at: state.at - 1000 }];
  fake.state = state;
  const got = await ok(operations({ desde: "2026-12-24", hasta: "2026-12-24" }));
  expect(got.operaciones.find((o) => o.sentido === "compra")!.cuentas[1].estado).toBe("abierta");
  expect(got).not.toHaveProperty("avisos");
});

test("una cuenta que no existe devuelve los nombres que valen, sin repetir lo escrito", async () => {
  for (const cuenta of ["Seguidora 9", "2001"]) {
    const { error } = (await operations({ ...WEEK, cuenta })) as { error: string };
    expect(error).toContain("Maestra, Seguidora 1 y Seguidora 2");
    expect(error).not.toContain(cuenta);
  }
});

test("más de 200 operaciones: lo dice en vez de recortarlas en silencio", async () => {
  fake.state = quiet();
  history = Array.from({ length: 250 }, (_, i) => operation({ position: `${i + 1}`, opened_at: at(23, 1, i), closed_at: at(23, 12), profits: [1, 1, 0.1] }));
  const got = await ok(operations(WEEK));
  expect(got.operaciones).toHaveLength(200);
  expect(got.operaciones[0].abierta).toBe("2026-12-23 05:09"); // las últimas
  expect(got).toMatchObject({ hay: 250, total: { resultado: 525 } });
  expect(got.avisos!.join()).toMatch(/Hay 250 operaciones.*200/);
  history = history.slice(50);
  expect(await ok(operations(WEEK))).not.toHaveProperty("avisos");
});

test("los tiempos de copia, por seguidora", async () => {
  fake.state = quiet();
  const op = (n: number, delays: number[]) => operation({ position: `${n}`, opened_at: at(23, n), closed_at: at(23, n, 30), profits: [1, 1, 1], delays });
  history = [op(8, [300, 1204]), op(9, [500, 400]), operation({ position: "3", opened_at: at(23, 7), closed_at: at(23, 8), profits: [1], copied: "Late" })];
  Object.assign(history[1].sides[2], { delay_ms: null });
  expect(await ok(times(WEEK))).toEqual({
    periodo: WEEK,
    todas: { copias: 4, con_tiempo: 3, media_segundos: 0.67, minimo_segundos: 0.3, maximo_segundos: 1.2, la_mas_lenta: "GOLD, abierta 2026-12-23 08:00, en Seguidora 2" },
    por_cuenta: [
      { cuenta: "Seguidora 1", copias: 2, no_copiadas: 1, con_tiempo: 2, media_segundos: 0.4, minimo_segundos: 0.3, maximo_segundos: 0.5, la_mas_lenta: "GOLD, abierta 2026-12-23 09:00, en Seguidora 1" },
      { cuenta: "Seguidora 2", copias: 2, no_copiadas: 1, con_tiempo: 1, media_segundos: 1.2, minimo_segundos: 1.2, maximo_segundos: 1.2, la_mas_lenta: "GOLD, abierta 2026-12-23 08:00, en Seguidora 2" },
    ],
  });
  history = [];
  expect((await ok(times(WEEK))).todas).toEqual({ copias: 0, con_tiempo: 0 });
});

test("el estado de ahora: cuentas, posiciones y copias", async () => {
  const state = scene();
  state.accounts[2].positions.push(position({ id: "10", side: "sell", sl: 0, tp: 0, profit: -3, opened_at: at(24, 10, 55) }));
  Object.assign(state.accounts[1], { up: false, down_since: at(24, 10, 58), paused: true });
  fake.state = state;
  const got = await ok(current());
  expect(got).toMatchObject({ hora: "2026-12-24 11:01", copia_en_pausa: false, resultado_abierto: { resultado: 16.64, cuentas_contadas: 2, de: 3 } });
  expect(got.cuentas).toEqual([
    { cuenta: "Maestra", papel: "maestra", conectada: true, saldo: 1022.1, resultado_abierto: 14.16, posiciones: 2 },
    { cuenta: "Seguidora 1", papel: "seguidora", conectada: false, sin_conexion_desde: "2026-12-24 10:58", saldo: 1018.4, resultado_abierto: 10.96, posiciones: 1, en_pausa: true, lotaje: "mismo lote" },
    { cuenta: "Seguidora 2", papel: "seguidora", conectada: true, saldo: 1009.75, resultado_abierto: 2.48, posiciones: 2, en_pausa: false, lotaje: "lote × 0,50" },
  ]);
  expect(got.abiertas_en_la_maestra[0]).toEqual({
    simbolo: "GOLD", sentido: "compra", lotes: 0.02, entrada: 3644.02, precio_actual: 3649.5, sl: 3633.51, tp: 3660, resultado: 10.96, abierta: "2026-12-24 10:42",
    copias: [
      { cuenta: "Seguidora 1", estado: "Igual que la maestra", lotes: 0.02, entrada: 3644.02, precio_actual: 3649.5, sl: 3633.51, tp: 3660, resultado: 10.96 },
      { cuenta: "Seguidora 2", estado: "Igual que la maestra", lotes: 0.01, entrada: 3644.02, precio_actual: 3649.5, sl: 3633.51, tp: 3660, resultado: 5.48 },
    ],
  });
  expect(got.abiertas_en_la_maestra[1]).toMatchObject({ sl: null, tp: null, copias: [{ cuenta: "Seguidora 1", estado: "No copiada", motivo: expect.stringContaining("No había sitio") }, {}] });
  expect(got.fuera_del_copiador).toEqual([expect.objectContaining({ cuenta: "Seguidora 2", origen: "abierta a mano", sentido: "venta", resultado: -3 })]);
});

test("con una copia sin confirmar, de una posición desconocida no se dice que se abrió a mano", async () => {
  const state = scene();
  Object.assign(state.copies[0], { status: "unconfirmed", position: null });
  fake.state = state;
  const got = await ok(current());
  expect(got.abiertas_en_la_maestra[0].copias[0]).toEqual({ cuenta: "Seguidora 1", estado: "Sin confirmar" });
  expect(got.fuera_del_copiador).toEqual([expect.objectContaining({ cuenta: "Seguidora 1", origen: "puede ser la copia sin confirmar" })]);
});

test("el historial a medio recuperar se avisa", async () => {
  fake.state = quiet();
  Object.assign(fake.state.accounts[2], { up: false, recovered: false });
  expect((await ok(results(WEEK))).avisos).toEqual([expect.stringContaining("Falta conectar Seguidora 2")]);
  fake.push({ accounts: quiet().accounts });
  await vi.waitFor(async () => expect(await ok(results(WEEK))).not.toHaveProperty("avisos"));
  expect((await ok(results({ desde: "2026-11-20", hasta: "2026-12-01" }))).avisos).toEqual([expect.stringContaining("2026-11-25")]);
});

test("sin conexión lo dice, y no inventa un estado vacío", async () => {
  const all = () => Promise.all([current(), operations(WEEK), results(WEEK), times(WEEK)]);
  fake.refusal = `la cuenta 2001 en ${SERVER}`;
  for (const answer of await all()) expect(answer).toEqual({ error: expect.stringContaining("No hay conexión con el coordinador") });
  await fake.stop();
  for (const answer of await all()) expect(answer).toEqual({ error: expect.stringContaining("No hay conexión con el coordinador") });
});

test("ninguna respuesta contiene números de cuenta, identificadores, servidores ni claves", async () => {
  const state = scene();
  // Lo que escriben otros puede llevar de todo.
  const leak = `cuenta 2001 (${SERVER}), posición 500000001, ${KEY}`;
  state.notices = [{ at: at(24), text: leak }];
  state.accounts.forEach((a) => (a.trade_problem = leak));
  state.accounts[1].name = "Cuenta 2001";
  state.accounts[2].positions.push(position({ id: "987654321" }));
  state.copies[2].reason = leak;
  state.master_order = { action: "close", position: "500000001" };
  state.symbols[0].aliases = { "2002": "XAUUSD" };
  fake.state = state;
  const odd = operation({ position: "555000111", opened_at: at(23), closed_at: at(23, 11), profits: [1], copied: leak });
  odd.sides.push({ ...odd.sides[0], account: "1000", position: "555000112" }); // una cuenta que ya no está
  history = [...OPEN, odd, foreign({ position: "555000113", opened_at: at(23), closed_at: at(23, 11), profit: 5 }), ...HISTORY];
  const answers: object[] = [
    await ok(current()), await ok(operations(WEEK)), await ok(operations({ ...WEEK, cuenta: "Maestra", copiadas: false })), await ok(results(WEEK)), await ok(times(WEEK)),
    await operations({ ...WEEK, cuenta: "2001" }),
  ];
  fake.answer = ({ id }) => ({ type: "reply", id, ok: false, error: leak, data: null });
  answers.push(await results(WEEK));
  expect(answers.at(-1)).toEqual({ error: expect.stringContaining("no ha podido") });
  const text = JSON.stringify(answers);
  const ids = [...history.flatMap((o) => [o.position, ...o.sides.map((s) => s.position)]), ...state.accounts.flatMap((a) => a.positions.map((p) => p.id))];
  for (const secret of ["1001", "2001", "2002", "1000", ...ids.filter((id) => id !== null), SERVER, "XMGlobal", KEY]) {
    expect(text, secret).not.toMatch(new RegExp(`(?<![\\d.])${secret}(?![\\d.])`));
  }
  expect(text).toContain("No puede operar. El motivo se ve en Operar.");
  expect(text).toContain("Seguidora 1"); // la que se llamaba como su número
});

describe("la referencia de cada operación", () => {
  const find = async (ref: string) => {
    const response = await place(new NextRequest(`http://127.0.0.1:7801/api/operation?ref=${encodeURIComponent(ref)}`));
    return [response.status, (await response.json()).data];
  };

  test("solo el panel sabe cuál es, y es la misma en cada consulta", async () => {
    const got = (await ok(operations(WEEK))).operaciones;
    const refs = got.map((o) => o.ref!);
    expect(new Set(refs).size).toBe(10);
    for (const ref of refs) expect(ref).toMatch(/^[b-z]{6}$/); // sin cifras: no puede parecer un identificador
    expect(got[0].abierta).toBe("2026-12-24 10:51");
    expect(await find(refs[0])).toEqual([200, { account: "1001", position: "500000002" }]);
    expect(await find(refs[1])).toEqual([200, { account: "1001", position: "500000001" }]);
    expect((await ok(operations({ ...WEEK, cuenta: "Seguidora 2" }))).operaciones.map((o) => o.ref)).toEqual(refs);
  });

  test("una inventada, o de antes de reiniciar el panel, no lleva a ninguna", async () => {
    for (const ref of ["zzzzzz", "", "500000001", "__proto__"]) expect(await find(ref), ref).toEqual([404, null]);
  });

  test("solo la llevan las que Historial puede enseñar", async () => {
    const old = operation({ position: "1", opened_at: at(1, 10) - 20 * 86_400_000, closed_at: at(1, 11) - 20 * 86_400_000, profits: [1, 1, 1] });
    history = [old];
    fake.state = quiet();
    expect((await ok(operations({ desde: "2026-11-01", hasta: "2026-11-30" }))).operaciones[0]).not.toHaveProperty("ref");
    // Abierta hace mucho y cerrada hace poco, sí.
    old.sides.forEach((s) => (s.closed_at = at(23)));
    expect((await ok(operations(WEEK))).operaciones[0]).toHaveProperty("ref");
  });
});

test("la conexión del asistente es de solo lectura y no manda órdenes", async () => {
  await ok(current());
  // Lo que decide el coordinador de verdad: coordinator/tests/panel.rs, `a_read_only_panel_can_only_ask_for_history`.
  expect(fake.panel(true).received[0]).toMatchObject({ type: "panel", read_only: true });
  await expect(sharedLink("read").request({ action: "close", position: "500000001" })).rejects.toThrow("Esta conexión solo puede consultar");
  for (const ask of [operations, results, times]) expect(await ask(WEEK)).not.toHaveProperty("error");
  expect(fake.panels).toHaveLength(1);
  expect(new Set(fake.panels[0].received.slice(1).map((m) => m.action))).toEqual(new Set(["history"]));
});

test("las pruebas usan los días del boceto", () => expect(dayOf(scene().at)).toBe("2026-12-24"));
