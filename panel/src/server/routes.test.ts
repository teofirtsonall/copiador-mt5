import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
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

test("de un fallo inesperado queda la clase, nunca su texto", async () => {
  const slot = Object.getOwnPropertyDescriptor(globalThis, "copiadorLinks");
  Object.defineProperty(globalThis, "copiadorLinks", { configurable: true, get() { throw new RangeError(`${KEY} 12345678`); } });
  try {
    const tab = open();
    await tab.done;
    expect(tab.got).toEqual([{ type: "connection", status: "down", reason: "Fallo interno del panel" }]);
    const response = await ask("?from=1&to=2");
    expect([response.status, (await response.json()).error]).toEqual([500, "Fallo interno del panel"]);
  } finally {
    if (slot) Object.defineProperty(globalThis, "copiadorLinks", slot);
    else delete (globalThis as { copiadorLinks?: unknown }).copiadorLinks;
  }
  expect(printed.splice(0)).toEqual(["Fallo interno del panel: RangeError", "Fallo interno del panel: RangeError"]);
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

const GOOD = [
  { action: "move", position: "500000001", sl: 3640.5 },
  { action: "move", position: "500000001", sl: 0, tp: 3660 },
  { action: "close", position: "18446744073709551615" },
  { action: "close_copy", position: "500000001", account: "2001" },
  { action: "pause", account: null, paused: true },
  { action: "pause", account: "2001", paused: false },
  { action: "lot", account: "2001", mode: "same" },
  { action: "lot", account: "2001", mode: "proportional" },
  { action: "lot", account: "2001", mode: "multiplier", factor: 0.5 },
  { action: "symbol", name: "GOLD", max_deviation: 0.3, aliases: { "2002": "XAUUSD" } },
  { action: "symbol", name: "GOLD", max_deviation: 0.3, aliases: {} },
];

test("/api/action pasa tal cual cada acción del contrato y devuelve lo que diga el coordinador", async () => {
  for (const action of GOOD) {
    const response = await act(JSON.stringify(action));
    expect([response.status, await response.json()], JSON.stringify(action)).toEqual([200, expect.objectContaining({ ok: true, error: null })]);
    const { type, id, ...sent } = fake.panel().received.at(-1);
    expect([type, sent]).toEqual(["request", action]);
    expect(id).toBeTruthy();
  }
  for (const { type, id, ...action } of examples("from_panel").slice(1)) {
    expect((await act(JSON.stringify(action))).status, `${type} ${id}`).toBe(action.action === "history" ? 400 : 200);
  }
  fake.answer = ({ id }) => ({ type: "reply", id, ok: false, error: "Espera a que termine el cambio anterior.", data: null });
  expect(await (await act(JSON.stringify(GOOD[0]))).json()).toMatchObject({ ok: false, error: "Espera a que termine el cambio anterior." });
});

test("un 504 dice de qué petición era, por si su resultado llega después", async () => {
  fake.answer = (_, panel) => (panel.socket.destroy(), null);
  const response = await act(JSON.stringify({ action: "close", position: "1" }));
  const { id } = fake.panel().received.at(-1);
  expect(id).toBeTruthy();
  expect([response.status, await response.json()]).toEqual([504, { id, ok: false, data: null, error: expect.stringContaining("No se sabe si lo ha hecho") }]);
});

test("/api/action no pasa nada incompleto, de más o imposible", async () => {
  const bad = [
    ...GOOD.flatMap((good) => [{ ...good, extra: 1 }, { ...good, id: "x" }, { ...good, type: "panel" }]),
    // Sin un campo obligatorio.
    ...GOOD.flatMap((good) => Object.keys(good).filter((k) => !["sl", "tp"].includes(k)).map((k) => ({ ...good, [k]: undefined }))),
    { action: "move", position: "1" },
    ...[-1, "3640", null, true, 1e300].flatMap((v) => [{ action: "move", position: "1", sl: v }, { action: "move", position: "1", sl: 1, tp: v }]),
    ...["", "0", "01", "-1", "1.5", "1e3", " 1", "1 ", "18446744073709551616", "9".repeat(30), 5, null].map((position) => ({ action: "close", position })),
    { action: "close_copy", position: "1", account: "x" },
    { action: "close", position: "1", volume: 0.1 },
    { action: "pause", account: null, paused: "true" },
    { action: "pause", account: 2001, paused: true },
    { action: "lot", account: "2001", mode: "same", factor: 1 },
    { action: "lot", account: "2001", mode: "otro" },
    ...[0, -1, "2", 101].map((factor) => ({ action: "lot", account: "2001", mode: "multiplier", factor })),
    ...[0, -1, "2", 1e9].map((max_deviation) => ({ action: "symbol", name: "GOLD", max_deviation, aliases: {} })),
    { action: "symbol", name: "GO\nLD", max_deviation: 1, aliases: {} },
    { action: "symbol", name: "GOLD", max_deviation: 1, aliases: { dos: "X" } },
    { action: "symbol", name: "GOLD", max_deviation: 1, aliases: { "2001": "" } },
    { action: "symbol", name: "GOLD", max_deviation: 1, aliases: { "2001": 3 } },
  ];
  for (const body of bad) {
    const response = await act(JSON.stringify(body));
    expect([response.status, (await response.json()).error], JSON.stringify(body)).toEqual([400, "No se entiende la petición"]);
  }
  expect((await act('{"action":"move","position":"1","sl":1e999}')).status).toBe(400);
  expect(fake.panels).toHaveLength(0); // ni siquiera se ha conectado
});

test("/api/action admite chart, bien escrita y corta", async () => {
  const response = await act(JSON.stringify({ action: "chart", symbols: ["GOLD"] }));
  expect([response.status, await response.json()]).toEqual([200, expect.objectContaining({ ok: true, error: null })]);
  expect(fake.panel().charts()).toEqual([["GOLD"]]);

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

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" }).map((p) => p.replaceAll("\\", "/")).filter((p) => /\.tsx?$/.test(p));

/** Entre una palabra y lo que la sigue puede haber espacios, saltos, comentarios y un paréntesis. */
const GAP = String.raw`(?:\s|\(|/\*[\s\S]*?\*/|//[^\n]*\n)*`;
const QUOTE = "[\"'`]";

/** Lo que importa un archivo, sin los paquetes. */
function imports(text: string): string[] {
  return [...text.matchAll(new RegExp(`\\b(?:from|import|require)${GAP}${QUOTE}((?:\\.|@/)[^"'\`]*)${QUOTE}`, "g"))].map((m) => m[1]);
}

/** Lo que el código del asistente no puede contener: pedir a mano la conexión que da órdenes, o su ruta. */
const FORBIDDEN = new RegExp(`sharedLink\\b(?!${GAP}${QUOTE}read${QUOTE}\\s*\\)| *[,}])|new\\s+Link\\b|api/action|copiadorLinks|server/(?:link|command)|\\b(?:import|require)\\s*\\((?!${GAP}${QUOTE})`);

/** Y fuera de `server/`: conectarse por su cuenta o leer la clave. */
const OUTSIDE = new RegExp(`${QUOTE}(?:node:)?net${QUOTE}|server/config`);

/** Todo lo que acaba cargando ese archivo. Falla si no encuentra uno: podría ser justo el que importa. */
function reached(...starts: string[]): string[] {
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    if (!/\.tsx?$/.test(file)) return;
    for (const from of imports(readFileSync(join(SRC, file), "utf8"))) {
      const path = from.startsWith("@/") ? from.slice(2) : relative(SRC, resolve(SRC, dirname(file), from)).replaceAll("\\", "/");
      const found = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"].map((end) => path + end).find((p) => existsSync(join(SRC, p)) && /\.\w+$/.test(p));
      if (!found) throw new Error(`${file} importa ${from}, que no se encuentra`);
      visit(found);
    }
  };
  starts.forEach(visit);
  return [...seen].sort();
}

test("las comprobaciones del código ven cualquier forma de escribirlo", () => {
  const forms = [
    'import { send } from "@/server/command"', "import { send } from '@/server/command'", "import('@/server/command')", "import(`@/server/command`)",
    'import "@/server/command"', 'import(/* a */ "@/server/command")', 'import { send } from /* a */ "@/server/command"', 'require( // a\n "@/server/command")',
    'export * from\n"@/server/command"', 'import/**/"@/server/command"',
  ];
  for (const form of forms) expect([form, imports(form)]).toEqual([form, ["@/server/command"]]);
  expect(imports('import a from "zod"; import b from "@openuidev/react-ui"; import c from "./c"')).toEqual(["./c"]);
  const bad = [
    'sharedLink("command")', "sharedLink('command')", "sharedLink(`command`)", "sharedLink(kind)", 'sharedLink(/* "read" */ "command")', "sharedLink\n(kind)",
    "const f = sharedLink;", "new Link(x)", "new  Link(x)", 'fetch("/api/action")', "globalThis.copiadorLinks", 'globalThis["copiadorLinks"]', 'from "@/server/link"', "from '../../server/link'", "import(name)", "import (/* a */ name)", "require(name)",
  ];
  for (const text of bad) expect(text).toMatch(FORBIDDEN);
  for (const text of ['from "node:net"', "import('net')", 'from "@/server/config"', "from '../server/config'"]) expect(text).toMatch(OUTSIDE);
  for (const text of ['from "node:fs"', 'from "./network"', '"@/server/read"']) expect(text).not.toMatch(OUTSIDE);
  for (const text of ['sharedLink("read")', "sharedLink('read')", 'import { sharedLink } from "./link"', 'import("./link")', "import(/* a */ './link')"]) expect(text).not.toMatch(FORBIDDEN);
});

test("ningún archivo que use read.ts llega a command.ts", () => {
  expect(reached("server/read.ts")).toEqual(["lib/live.ts", "lib/types.ts", "server/config.ts", "server/error.ts", "server/link.ts", "server/read.ts"]);
});

test("ningún archivo alcanzable desde src/assistant, la página o api/chat importa command.ts", () => {
  const assistant = sources.filter((p) => /^(assistant|app\/api\/chat|app\/\(panel\)\/asistente)\//.test(p) && !p.includes(".test."));
  expect(assistant).toEqual(expect.arrayContaining(["app/(panel)/asistente/page.tsx", "app/api/chat/route.ts", "assistant/prompt.ts", "assistant/queries.ts"]));
  const code = reached(...assistant);
  expect(code).toEqual(expect.arrayContaining(["server/read.ts", "lib/history.ts", "components/asistente/library.tsx"])); // el recorrido llega hasta el final
  expect(code).not.toContain("server/command.ts");
  // Tampoco pidiéndosela a `link.ts`, donde él las guarda o por la ruta del panel.
  for (const file of code) {
    if (/\.tsx?$/.test(file) && file !== "server/link.ts") expect(readFileSync(join(SRC, file), "utf8"), file).not.toMatch(FORBIDDEN);
    if (!file.startsWith("server/")) expect(readFileSync(join(SRC, file), "utf8"), file).not.toMatch(OUTSIDE);
  }
  const uses = (found: (text: string) => boolean) => sources.filter((p) => !p.includes(".test.") && found(readFileSync(join(SRC, p), "utf8")));
  expect(uses((text) => imports(text).some((from) => /\/command(\.ts)?$/.test(from)))).toEqual(["app/api/action/route.ts", "app/api/live/route.ts"]);
  expect(uses((text) => new RegExp(`sharedLink${GAP}(?!${QUOTE}read${QUOTE})${QUOTE}`).test(text))).toEqual(["server/command.ts"]);
  expect(uses((text) => /new\s+Link\b/.test(text))).toEqual(["server/link.ts"]);
  expect(uses((text) => text.includes("copiadorLinks"))).toEqual(["server/link.ts"]);
});

test("la plantilla ya no guarda conversaciones", () => {
  expect(sources.filter((p) => /frontend-token|chat-history|use-persisted-model|lib\/(models|openui|tools)\b/.test(p))).toEqual([]);
  for (const file of sources.filter((p) => !p.includes(".test."))) {
    expect(readFileSync(join(SRC, file), "utf8"), file).not.toMatch(/useOpenuiCloudStorage|restStorage|storage=|frontend-token|@openuidev\/server|localStorage|sessionStorage|indexedDB/);
  }
  expect(readFileSync(join(SRC, "../package.json"), "utf8")).not.toMatch(/@openuidev\/(server|react-ui|intelligent-ui-library)"/);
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
