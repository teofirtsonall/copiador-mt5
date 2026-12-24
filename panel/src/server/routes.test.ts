import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";

import { POST } from "@/app/api/action/route";
import { GET as history } from "@/app/api/history/route";
import { GET as live } from "@/app/api/live/route";
import type { LiveMessage } from "@/lib/types";

import { examples, FakeCoordinator, STATE } from "../../test/fake-coordinator";
import { type Link, sharedLink } from "./link";
import { getHistory, getState } from "./read";

const KEY = "clave-muy-secreta";
const dir = mkdtempSync(join(tmpdir(), "panel-rutas-"));
let fake: FakeCoordinator;
let printed: string[];

beforeEach(async () => {
  fake = await FakeCoordinator.start();
  configure(`clave_local = "${KEY}"\npuerto = ${fake.port}\n`);
  printed = [];
  for (const name of ["log", "warn", "error"] as const) {
    vi.spyOn(console, name).mockImplementation((...args) => void printed.push(args.map(String).join(" ")));
  }
});
afterEach(async () => {
  const slot = globalThis as { copiadorLinks?: Record<string, Link> };
  Object.values(slot.copiadorLinks ?? {}).forEach((l) => l.close());
  delete slot.copiadorLinks;
  await fake.stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  expect(printed).toEqual([]);
});

afterAll(() => rmSync(dir, { recursive: true }));

function configure(text: string): void {
  const path = join(dir, "config.toml");
  writeFileSync(path, text);
  vi.stubEnv("COPIADOR_CONFIG", path);
}

/** Abre `/api/live` como una pestaña y va leyendo sus mensajes. */
function open(query = "") {
  const gone = new AbortController();
  const response = live(new NextRequest(`http://127.0.0.1:7801/api/live${query}`, { signal: gone.signal }));
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  const got: LiveMessage[] = [];
  const done = (async () => {
    for (let text = ""; ; ) {
      const { value, done } = await reader.read();
      if (done) return;
      const events = (text + value).split("\n\n");
      text = events.pop()!;
      got.push(...events.map((e) => JSON.parse(e.replace(/^data: /, ""))));
    }
  })();
  return { response, got, gone, reader, done };
}

const act = (body: BodyInit) => POST(new Request("http://127.0.0.1:7801/api/action", { method: "POST", body }));
const ask = (query: string) => history(new NextRequest(`http://127.0.0.1:7801/api/history${query}`));
const until = (check: () => void) => vi.waitFor(check, { timeout: 4000, interval: 5 });

test("/api/live da el estado al llegar y las velas de su símbolo, y suelta la suscripción al irse", async () => {
  const first = open("?symbol=GOLD");
  expect(first.response.headers.get("content-type")).toContain("text/event-stream");
  await until(() => expect(first.got.map((m) => m.type)).toEqual(["connection", "connection", "state"]));
  await until(() => expect(fake.panel().charts()).toEqual([["GOLD"]]));
  const sent = examples("to_panel").find((m) => m.type === "candles");
  fake.panel().send(sent);
  await until(() => expect(first.got.at(-1)).toEqual(sent));

  const second = open("?symbol=GOLD");
  await until(() => expect(second.got).toEqual([{ type: "connection", status: "up", reason: null }, STATE, sent]));
  first.gone.abort();
  await first.done;
  expect(fake.panel().charts()).toHaveLength(1);
  await second.reader.cancel(); // la otra forma de irse
  second.gone.abort();
  await until(() => expect(fake.panel().charts()).toEqual([["GOLD"], []]));
  expect(fake.panels).toHaveLength(1); // una sola conexión para las dos
});

test("una pestaña que no lee se corta sin acumular más ni afectar a las demás", async () => {
  const stuck = live(new NextRequest("http://127.0.0.1:7801/api/live?symbol=GOLD"));
  const fine = open("?symbol=EURUSD");
  await until(() => expect(fake.panel()?.charts().at(-1)).toEqual(["GOLD", "EURUSD"]));
  const big = { ...STATE, notices: [{ at: 1, text: "x".repeat(300_000) }] };
  for (let i = 0; i < 6; i++) fake.panel().send(big);
  await until(() => expect(fake.panel().charts().at(-1)).toEqual(["EURUSD"]));
  await expect(stuck.body!.getReader().read()).rejects.toMatchObject({ name: "AbortError" });
  await until(() => expect(fine.got.filter((m) => m.type === "state")).toHaveLength(7));
  fine.gone.abort();
});

test("/api/live rechaza un símbolo imposible", () => {
  for (const symbol of ["", "a".repeat(32), "GO%0ALD"]) {
    expect(live(new NextRequest(`http://127.0.0.1:7801/api/live?symbol=${symbol}`)).status, symbol).toBe(400);
  }
});

test("/api/history pide el periodo por la conexión de solo lectura y da las operaciones", async () => {
  const data = examples("to_panel").find((m) => Array.isArray(m.data)).data;
  fake.answer = ({ id }) => ({ type: "reply", id, ok: true, error: null, data });
  const response = await ask("?from=1797980400000&to=1798066800000");
  expect([response.status, await response.json()]).toEqual([200, { ok: true, error: null, data }]);
  expect(fake.panel(true).received[1]).toMatchObject({ action: "history", from: 1797980400000, to: 1798066800000 });
  expect(await getState()).toMatchObject({ at: STATE.at });
  expect(fake.panel(false)).toBeUndefined();

  fake.answer = ({ id }) => ({ type: "reply", id, ok: false, error: "Hay demasiadas consultas", data: null });
  const refused = await ask("?from=1&to=2");
  expect([refused.status, (await refused.json()).error]).toEqual([400, "Hay demasiadas consultas"]);
  await expect(getHistory(1, 2)).rejects.toThrow("Hay demasiadas consultas");
});

test("/api/history rechaza un periodo mal escrito sin preguntar", async () => {
  const year = 366 * 86_400_000;
  for (const query of ["", "?from=1", "?from=2&to=2", "?from=3&to=2", "?from=-1&to=2", "?from=1.5&to=2", "?from=1e3&to=2000", "?from= 1&to=2", `?from=0&to=${year + 1}`]) {
    expect((await ask(query)).status, query).toBe(400);
  }
  expect(fake.panels).toHaveLength(0);
});

test("/api/action solo admite chart, bien escrita y corta", async () => {
  const response = await act(JSON.stringify({ action: "chart", symbols: ["GOLD"] }));
  expect([response.status, await response.json()]).toEqual([200, expect.objectContaining({ ok: true, error: null })]);
  expect(fake.panel().charts()).toEqual([["GOLD"]]);

  for (const action of ["move", "close", "close_copy", "pause", "lot", "symbol"]) {
    const later = await act(JSON.stringify({ action, position: "1", account: "2", paused: true }));
    expect([later.status, (await later.json()).error], action).toEqual([400, "Aún no disponible"]);
  }
  const nine = Array.from({ length: 9 }, (_, i) => `S${i}`);
  const bad = [
    "", "null", "[]", "{", '{"action":"history","from":1,"to":2}', '{"action":"chart"}', '{"action":"chart","symbols":"GOLD"}',
    '{"action":"chart","symbols":[1]}', '{"action":"chart","symbols":["GO\\nLD"]}', '{"action":"chart","symbols":[],"id":"x"}',
    JSON.stringify({ action: "chart", symbols: nine }),
  ];
  for (const body of bad) expect((await act(body)).status, body).toBe(400);
  expect((await act(`{"action":"chart","symbols":[]${" ".repeat(9000)}}`)).status).toBe(413);
  expect(fake.panel().received).toHaveLength(2); // el saludo y la única buena
});

test("la clave no aparece en ninguna respuesta ni en los errores", async () => {
  const texts: string[] = [];
  const collect = async () => {
    const tab = open("?symbol=GOLD");
    texts.push(await (await ask("?from=1&to=2")).text());
    texts.push(await (await act('{"action":"chart","symbols":["GOLD"]}')).text());
    texts.push(await (await act(`{"action":"${KEY.slice(0, 5)}"}`)).text());
    await until(() => expect(tab.got.length).toBeGreaterThan(0));
    tab.gone.abort();
    await tab.done;
    texts.push(JSON.stringify(tab.got));
  };
  const restart = () => {
    const slot = globalThis as { copiadorLinks?: Record<string, Link> };
    Object.values(slot.copiadorLinks ?? {}).forEach((l) => l.close());
    delete slot.copiadorLinks;
  };
  await collect();
  restart();
  fake.refusal = "la clave local no coincide";
  await collect();
  restart();
  await fake.stop();
  await collect();
  restart();
  configure(`clave_local = "${KEY}\npuerto = 1`);
  await collect();
  expect(texts).toHaveLength(16);
  expect(texts.join()).toContain("la clave local no coincide");
  expect(texts.join()).toContain("error de escritura");
  expect([...texts, ...printed].join()).not.toContain(KEY);
});

test("ningún archivo que use read.ts llega a command.ts", () => {
  const src = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const seen = new Set<string>();
  const visit = (path: string) => {
    if (seen.has(path)) return;
    seen.add(path);
    for (const [, from] of readFileSync(path, "utf8").matchAll(/(?:from|import)\s*\(?\s*"([.@][^"]*)"/g)) {
      visit(`${from.startsWith("@/") ? join(src, from.slice(2)) : resolve(dirname(path), from)}.ts`);
    }
  };
  visit(join(src, "server", "read.ts"));
  expect([...seen].map((p) => p.slice(src.length + 1).replaceAll("\\", "/")).sort()).toEqual([
    "lib/types.ts", "server/config.ts", "server/error.ts", "server/link.ts", "server/read.ts",
  ]);
});

test("/api/history espera un momento si su conexión aún no ha vuelto", async () => {
  expect((await ask("?from=1&to=2")).status).toBe(200);
  await fake.stop();
  await until(() => expect(sharedLink("read").connected()).toBe(false));
  await fake.listen();
  expect((await ask("?from=1&to=2")).status).toBe(200);
  await fake.stop();
  await until(() => expect(sharedLink("read").connected()).toBe(false));
  const started = performance.now();
  expect((await ask("?from=1&to=2")).status).toBe(503);
  expect(performance.now() - started).toBeLessThan(2500);
});
