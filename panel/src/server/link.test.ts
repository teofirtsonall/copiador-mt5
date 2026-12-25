import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { validSymbol } from "@/lib/setting";
import type { Account, Action, Candle, Copy, LiveMessage, Operation, OperationSide, PanelState, Position, SymbolInfo } from "@/lib/types";

import { examples, FakeCoordinator, STATE } from "../../test/fake-coordinator";
import { Link } from "./link";

const KEY = "clave-muy-secreta";
let fake: FakeCoordinator;
let links: Link[];

beforeEach(async () => {
  fake = await FakeCoordinator.start();
  links = [];
});
afterEach(async () => {
  vi.useRealTimers();
  links.forEach((l) => l.close());
  await fake.stop();
});

function open(readOnly = false): Link {
  const link = new Link({ port: fake.port, key: KEY, readOnly, ids: "a" });
  links.push(link);
  return link;
}

async function ready(readOnly = false): Promise<Link> {
  const link = open(readOnly);
  await link.settled();
  expect(link.connected()).toBe(true);
  return link;
}

/** Una pestaña, con lo que ha recibido. */
function tab(link: Link, symbol?: string) {
  const got: LiveMessage[] = [];
  const leave = link.subscribe((m) => got.push(m), symbol);
  const candles = () => got.filter((m) => m.type === "candles");
  const statuses = () => got.filter((m) => m.type === "connection").map((m) => m.status);
  return { got, leave, candles, statuses };
}

const until = (check: () => void) => vi.waitFor(check, { timeout: 4000, interval: 5 });
/** Sin adelantar el reloj simulado, como hace `vi.waitUntil`. */
const soon = async (check: () => unknown) => {
  while (!check()) await new Promise((resolve) => setImmediate(resolve));
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const candle = (at: number, close = 1): Candle => [at, 1, 2, 0, close];
const candles = (symbol: string, reset: boolean, list: Candle[]) => ({ type: "candles", symbol, reset, candles: list });

describe("contrato", () => {
  test("lee todos los ejemplos de protocol/to_panel.jsonl y escribe los de from_panel.jsonl", async () => {
    const [hello, ...requests] = examples("from_panel");
    const replies = examples("to_panel").filter((m) => m.type === "reply");
    fake.answer = ({ id }) => replies.find((m) => m.id === id) ?? { type: "reply", id, ok: true, error: null, data: null };
    const link = await ready();
    const answers = [];
    for (const { id, type, ...action } of requests) {
      expect([id, type]).toEqual([`a${answers.length + 1}`, "request"]);
      answers.push(await link.request(action as Action));
    }
    expect(fake.panel().received).toEqual([{ ...hello, key: KEY }, ...requests]);
    for (const { type, ...reply } of replies) expect(answers, type).toContainEqual(reply);

    const { got } = tab(link, "GOLD");
    const pushed = examples("to_panel").filter((m) => ["state", "candles", "outcome"].includes(m.type));
    pushed.forEach((m) => fake.panel().send(m));
    await until(() => expect(got).toEqual(expect.arrayContaining(pushed)));
    const { type, ...state } = STATE;
    expect([type, link.state()]).toEqual(["state", state]);

    const refused = examples("to_panel").find((m) => m.type === "refused");
    fake.refusal = refused.reason;
    const other = open();
    await other.settled();
    const last = tab(other).got.at(-1);
    expect(last).toEqual({ type: "connection", status: "refused", reason: refused.reason });
  });

  test("los tipos nombran los mismos campos que los ejemplos", () => {
    // `Record<keyof T, true>` no compila si falta o sobra un campo del tipo.
    const same = <T extends object>(value: T, keys: Record<keyof T, true>) =>
      expect(Object.keys(value).sort()).toEqual(Object.keys(keys).sort());
    const { type, ...state } = STATE;
    expect(type).toBe("state");
    same<PanelState>(state, { at: true, paused: true, pause_unsaved: true, results: true, master_order: true, accounts: true, copies: true, symbols: true, notices: true });
    same<Account>(state.accounts[0], {
      account: true, name: true, role: true, up: true, down_since: true, recovered: true, balance: true,
      trade_problem: true, paused: true, lot: true, positions: true,
    });
    same<Position>(state.accounts[0].positions[0], {
      id: true, symbol: true, side: true, volume: true, price: true, current: true, sl: true, tp: true, profit: true, opened_at: true,
    });
    same<Copy>(state.copies[0], { master: true, account: true, status: true, position: true, reason: true });
    same<SymbolInfo>(state.symbols[0], {
      name: true, configured: true, max_deviation: true, digits: true, tick_size: true, tick_value: true, aliases: true, missing_in: true,
    });
    const operation: Operation = examples("to_panel").find((m) => Array.isArray(m.data)).data[0];
    same<Operation>(operation, { position: true, account: true, symbol: true, side: true, opened_at: true, kind: true, sides: true });
    for (const side of operation.sides) {
      same<OperationSide>(side, {
        account: true, position: true, status: true, volume: true, price: true, close_price: true, closed_at: true,
        profit: true, closed_by: true, delay_ms: true, reason: true,
      });
    }
  });

  test("junta las líneas partidas, también a mitad de una letra, y separa las que llegan juntas", async () => {
    const link = await ready();
    const { got } = tab(link);
    const text = "Compra de ORO €ñ 😀";
    const bytes = Buffer.from(`${JSON.stringify({ ...STATE, notices: [{ at: 1, text }] })}\n`);
    const cut = bytes.indexOf("😀") + 2;
    fake.panel().socket.write(bytes.subarray(0, cut));
    await pause(50);
    expect(link.state()?.notices[0].text).not.toBe(text);
    fake.panel().socket.write(bytes.subarray(cut));
    await until(() => expect(link.state()?.notices[0].text).toBe(text));
    const before = got.length;
    const two = [1, 2].map((at) => `${JSON.stringify({ ...STATE, at })}\n`).join("");
    fake.panel().socket.write(`{esto no es json\n${two}`);
    await until(() => expect(got.slice(before).map((m) => m.type === "state" && m.at)).toEqual([1, 2]));
  });
});

describe("conexión", () => {
  test("un mensaje que no se puede atender no estropea los siguientes ni la conexión", async () => {
    const link = await ready();
    const { got } = tab(link, "GOLD");
    const broken = [{ type: "candles", symbol: "GOLD", reset: true }, { type: "candles", symbol: "GOLD", reset: true, candles: [null] }, null, 7, []];
    const lines = [...broken, candles("GOLD", true, [candle(1)])].map((m) => `${JSON.stringify(m)}\n`);
    fake.panel().socket.write(lines.join(""));
    await until(() => expect(got.at(-1)).toEqual(candles("GOLD", true, [candle(1)])));
    expect([link.connected(), fake.panels.length]).toEqual([true, 1]);
  });

  test("reconecta cada segundo y avisa de la desconexión", async () => {
    const link = await ready();
    const { got, statuses } = tab(link, "GOLD");
    await until(() => expect(fake.panel().charts()).toEqual([["GOLD"]]));
    fake.panel().send(candles("GOLD", true, [candle(1)]));
    await until(() => expect(got.at(-1)?.type).toBe("candles"));
    await fake.stop();
    await until(() => expect(statuses()).toEqual(["up", "down"]));
    expect([link.connected(), link.state()]).toEqual([false, null]);
    const late = tab(link, "GOLD");
    expect(late.got).toEqual([{ type: "connection", status: "down", reason: null }]); // ni estado ni velas viejas

    await fake.listen();
    await until(() => expect(link.connected()).toBe(true));
    expect(statuses()).toEqual(["up", "down", "up"]);
    expect(got.at(-1)?.type).toBe("state");
    await until(() => expect(fake.panel().charts()).toEqual([["GOLD"]])); // vuelve a pedir lo que se mira
    expect(fake.panels).toHaveLength(2);
  });

  test("si le rechazan, dice por qué, sigue intentándolo cada segundo y entra cuando puede", async () => {
    fake.refusal = "la clave local no coincide";
    const link = open();
    const { statuses, got } = tab(link);
    await until(() => expect(fake.arrivals).toHaveLength(3));
    for (const i of [1, 2]) {
      const wait = fake.arrivals[i] - fake.arrivals[i - 1];
      expect(wait).toBeGreaterThan(900);
      expect(wait).toBeLessThan(1500);
    }
    await until(() => expect(statuses()).toEqual(["connecting", "refused"])); // sin repetirlo ni pasar por `down`
    expect(got.at(-1)).toMatchObject({ reason: fake.refusal });
    await expect(link.request({ action: "chart", symbols: [] })).rejects.toThrow(/no admite.*clave local/);

    await fake.stop();
    await until(() => expect(statuses().at(-1)).toBe("down")); // ya no es la clave: no está en marcha
    fake.refusal = null;
    await fake.listen();
    await until(() => expect(link.connected()).toBe(true));
  });

  test("un programa que acepta y no dice nada cuenta como desconectado", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fake.greets = false;
    const link = open();
    const { statuses } = tab(link);
    await vi.waitUntil(() => fake.panels[0]?.received.length);
    vi.advanceTimersByTime(4999);
    expect(statuses()).toEqual(["connecting"]);
    vi.advanceTimersByTime(1);
    await vi.waitUntil(() => statuses().at(-1) === "down");
  });

  test("conectado, pero 6 s sin ningún estado: cuenta como caído, dice por qué y vuelve a conectar", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fake.beats = false;
    const link = open();
    const { got, statuses } = tab(link, "GOLD");
    await soon(() => link.connected());
    vi.advanceTimersByTime(5999);
    fake.panel().send({ ...STATE, at: 1 });
    await soon(() => link.state()?.at === 1);
    vi.advanceTimersByTime(5999); // el plazo empieza con cada estado
    expect(link.connected()).toBe(true);
    fake.panel().send(candles("GOLD", true, [candle(1)])); // otra cosa no lo alarga
    await soon(() => got.at(-1)?.type === "candles");
    vi.advanceTimersByTime(1);
    await soon(() => !link.connected());
    const frozen = { type: "connection", status: "down", reason: "El coordinador no responde" };
    expect([got.at(-1), link.state()]).toEqual([frozen, null]);

    // Congelado del todo: acepta la conexión y no saluda. El motivo sigue siendo ese.
    fake.greets = false;
    vi.advanceTimersByTime(1000);
    await soon(() => fake.panels[1]?.received.length);
    vi.advanceTimersByTime(5000);
    fake.greets = true;
    await soon(() => (vi.advanceTimersByTime(10), link.connected()));
    expect(got.filter((m) => m.type === "connection" && m.status === "down")).toEqual([frozen]);
    expect(statuses()).toEqual(["connecting", "up", "down", "up"]);

    // Y si después se cierra de verdad, ya no es que no responda.
    await fake.stop();
    await soon(() => !link.connected());
    expect(got.at(-1)).toMatchObject({ status: "down", reason: null });
  });
});

describe("gráficas", () => {
  test("dos pestañas con símbolos distintos piden los dos, y al cerrar una queda el otro", async () => {
    const link = await ready();
    const gold = tab(link, "GOLD");
    const euro = tab(link, "EURUSD");
    const again = tab(link, "GOLD"); // repetido: no hay nada nuevo que pedir
    const charts = () => fake.panel().charts();
    await until(() => expect(charts()).toEqual([["GOLD"], ["GOLD", "EURUSD"]]));

    fake.panel().send(candles("GOLD", true, [candle(1)]));
    fake.panel().send(candles("EURUSD", true, [candle(2)]));
    await until(() => expect(euro.candles()).toHaveLength(1));
    expect(gold.candles()).toEqual([candles("GOLD", true, [candle(1)])]);
    expect(euro.candles()).toEqual([candles("EURUSD", true, [candle(2)])]);

    gold.leave();
    gold.leave(); // dos veces no quita a otro
    await pause(30);
    expect(charts()).toHaveLength(2); // queda otra pestaña con GOLD
    again.leave();
    await until(() => expect(charts().slice(2)).toEqual([["EURUSD"]]));
    euro.leave();
    await until(() => expect(charts().slice(3)).toEqual([[]]));
  });

  test("quien llega después recibe las velas ya juntadas, y tras cerrarse todas, ninguna vieja", async () => {
    const link = await ready();
    const first = tab(link, "GOLD");
    const all = Array.from({ length: 120 }, (_, i) => candle(i));
    fake.panel().send(candles("GOLD", true, all));
    fake.panel().send(candles("GOLD", false, [candle(119, 7), candle(120, 8)]));
    await until(() => expect(first.candles()).toHaveLength(2));
    const late = tab(link, "GOLD");
    expect(late.got.map((m) => m.type)).toEqual(["connection", "state", "candles"]);
    expect(late.candles()).toEqual([candles("GOLD", true, [...all.slice(1, 119), candle(119, 7), candle(120, 8)])]);

    first.leave();
    late.leave();
    const back = tab(link, "GOLD");
    expect(back.candles()).toEqual([]);
    fake.panel().send(candles("GOLD", false, [candle(121)])); // sobra de la lista anterior
    fake.panel().send(candles("GOLD", true, [candle(122)]));
    await until(() => expect(back.candles()).toEqual([candles("GOLD", true, [candle(122)])]));
  });

  test("un noveno símbolo recibe lo demás y un aviso, y sus velas cuando se libera un sitio", async () => {
    const link = await ready();
    const tabs = Array.from({ length: 8 }, (_, i) => tab(link, `S${i}`));
    const ninth = tab(link, "S8");
    expect(ninth.got.map((m) => m.type)).toEqual(["connection", "state", "no_chart"]);
    expect(tab(link, "S0").got.map((m) => m.type)).not.toContain("no_chart"); // repetido sí cabe
    const names = tabs.map((_, i) => `S${i}`);
    await until(() => expect(fake.panel().charts().at(-1)).toEqual(names));
    tabs[3].leave();
    await until(() => expect(fake.panel().charts().at(-1)?.toSorted()).toEqual([...names, "S8"].filter((n) => n !== "S3")));
    expect(Math.max(...fake.panel().charts().map((c) => c.length))).toBe(8);
    fake.panel().send(candles("S8", true, [candle(1)]));
    await until(() => expect(ninth.candles()).toHaveLength(1));
  });

  test("la acción chart se suma a lo que miran las pestañas y se olvida con la última", async () => {
    const link = await ready();
    const gold = tab(link, "GOLD");
    expect((await link.request({ action: "chart", symbols: ["EURUSD"] })).ok).toBe(true);
    expect(fake.panel().charts().at(-1)).toEqual(["GOLD", "EURUSD"]);
    const many = Array.from({ length: 8 }, (_, i) => `S${i}`);
    await expect(link.request({ action: "chart", symbols: many })).rejects.toMatchObject({ status: 400 });
    gold.leave();
    await until(() => expect(fake.panel().charts().at(-1)).toEqual([]));
  });

  test("solo vale como símbolo lo que admite el coordinador", () => {
    for (const good of ["GOLD", "XAUUSD.a", "ñ", "a".repeat(31), "😀".repeat(31)]) expect(validSymbol(good), good).toBe(true);
    for (const bad of ["", "a".repeat(32), "GO\nLD", "\u0085", "\ud800"]) expect(validSymbol(bad), bad).toBe(false);
  });
});

describe("peticiones", () => {
  test("la acción no puede cambiar ni el tipo ni el identificador", async () => {
    const link = await ready();
    const action = { action: "close", position: "1", id: "otro", type: "panel" } as Action;
    expect(await link.request(action)).toMatchObject({ id: "a1", ok: true });
    expect(fake.panel().received[1]).toEqual({ type: "request", id: "a1", action: "close", position: "1" });
  });

  test("otro proceso del panel no repite los identificadores: el coordinador los rechazaría", async () => {
    const sent = [];
    for (let i = 0; i < 2; i++) {
      const link = new Link({ port: fake.port, key: KEY, readOnly: false });
      links.push(link);
      await link.settled();
      sent.push((await link.request({ action: "close", position: "1" })).id, (await link.request({ action: "close", position: "1" })).id);
    }
    expect(new Set(sent).size).toBe(4);
    expect(Math.max(...sent.map((id) => id.length))).toBeLessThanOrEqual(100);
  });

  test("si se corta con algo aceptado y sin confirmar, la pestaña lo sabe una vez", async () => {
    const link = await ready();
    const { got } = tab(link);
    const outcomes = () => got.filter((m) => m.type === "outcome");
    const ask = (action: Action) => link.request(action);
    await ask({ action: "move", position: "1", sl: 1 });
    fake.panel().send({ type: "outcome", id: "a1", ok: true, error: null });
    await until(() => expect(outcomes()).toHaveLength(1));
    await ask({ action: "close", position: "1" });
    await ask({ action: "close_copy", position: "1", account: "2" }); // de estas no llega ninguno
    fake.answer = ({ id }) => ({ type: "reply", id, ok: false, error: "no", data: null });
    await ask({ action: "close", position: "1" });
    await fake.stop();
    const error = "Se ha cortado la conexión con el coordinador y no se ha podido confirmar. Mira la cuenta antes de repetir.";
    await until(() => expect(outcomes().slice(1)).toEqual([{ type: "outcome", id: "a2", ok: false, error, unknown: true }]));
    await fake.listen();
    await until(() => expect(link.connected()).toBe(true));
    await fake.stop();
    await until(() => expect(link.connected()).toBe(false));
    expect(outcomes()).toHaveLength(2);
    expect(fake.panels[1].received).toHaveLength(1); // y no se repite sola
  });

  test("si el coordinador no sabe cómo acabó, la pestaña lo recibe marcado; un rechazo, no", async () => {
    const link = await ready();
    const { got } = tab(link);
    const send = (id: string, ok: boolean, error: string | null) => fake.panel().send({ type: "outcome", id, ok, error });
    send("1", false, "No se ha podido confirmar. Mira el SL que muestra la cuenta antes de repetir.");
    send("2", false, "El bróker lo rechazó.");
    send("3", true, null);
    await until(() => expect(got.filter((m) => m.type === "outcome").map((m) => [m.id, m.unknown])).toEqual([["1", true], ["2", undefined], ["3", undefined]]));
  });

  test("una petición sin respuesta en 5 s falla y no se repite", async () => {
    const link = await ready();
    fake.answer = () => null;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let failure: Error | undefined;
    link.request({ action: "close", position: "1" }).catch((e) => (failure = e));
    await vi.advanceTimersByTimeAsync(4999);
    expect(failure).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(failure).toMatchObject({ status: 504, id: "a1" });
    vi.useRealTimers();

    const { got } = tab(link);
    fake.panel().send({ type: "reply", id: "a1", ok: true, error: null, data: null }); // tarde: se ignora
    const outcome = { type: "outcome", id: "a1", ok: true, error: null };
    fake.panel().send(outcome); // y con el id del 504 la pestaña sabe de qué petición es
    await until(() => expect(got).toContainEqual(outcome));
    await fake.stop();
    await fake.listen();
    await until(() => expect(fake.panels).toHaveLength(2));
    await until(() => expect(link.connected()).toBe(true));
    const closes = fake.panels.flatMap((p) => p.received).filter((m) => m.action === "close");
    expect(closes).toHaveLength(1);
  });

  test("sin coordinador, la acción se rechaza en el acto", async () => {
    await fake.stop();
    const link = open();
    await link.settled();
    const started = performance.now();
    await expect(link.request({ action: "close", position: "1" })).rejects.toMatchObject({ status: 503 });
    expect(performance.now() - started).toBeLessThan(50);
    await fake.listen();
    await until(() => expect(link.connected()).toBe(true));
    await pause(30);
    expect(fake.panel().received).toHaveLength(1); // no se guardó para después
  });

  test("si se corta a medias falla ya, sin decir que no se hizo", async () => {
    const link = await ready();
    fake.answer = (_, panel) => (panel.socket.destroy(), null);
    await expect(link.request({ action: "close", position: "1" })).rejects.toMatchObject({ status: 504, id: "a1" });
  });

  test("empareja por id: un historial de varios MiB puede llegar después de otra respuesta", async () => {
    const link = await ready();
    const data = Array.from({ length: 60_000 }, (_, i) => ({ position: `${i}`, symbol: "ORO €ñ" }));
    const waiting: string[] = [];
    fake.answer = ({ id, action }) =>
      action === "history" ? (waiting.push(id), null) : { type: "reply", id, ok: false, error: "no", data: null };
    const history = link.request({ action: "history", from: 1, to: 2 });
    expect(await link.request({ action: "close", position: "1" })).toMatchObject({ ok: false, error: "no" });
    fake.panel().send({ type: "reply", id: waiting[0], ok: true, error: null, data });
    expect((await history).data).toEqual(data);
  });

  test("lo que no cabe en una línea del coordinador no se manda", async () => {
    const link = await ready();
    await expect(link.request({ action: "close", position: "1".repeat(17_000) })).rejects.toMatchObject({ status: 400 });
    expect(link.connected()).toBe(true);
  });

  test("la conexión de solo lectura no manda nada que no sea history", async () => {
    const link = await ready(true);
    tab(link, "GOLD");
    for (const action of [{ action: "close", position: "1" }, { action: "chart", symbols: [] }] as Action[]) {
      await expect(link.request(action)).rejects.toThrow("solo puede consultar");
    }
    expect((await link.request({ action: "history", from: 1, to: 2 })).ok).toBe(true);
    expect(fake.panel(true).received.map((m) => m.action ?? m.read_only)).toEqual([true, "history"]);
  });
});

test("la clave no sale al imprimir la conexión", async () => {
  const link = await ready();
  expect(inspect(link, { depth: 9, showHidden: true }) + JSON.stringify(link)).not.toContain(KEY);
});
