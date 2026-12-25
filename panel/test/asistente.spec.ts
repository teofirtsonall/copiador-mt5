import type { Page, Route } from "@playwright/test";

import { CHAT_ERRORS, type ChatError, COORDINATOR_DOWN } from "@/assistant/errors";

import { expect, photo, test } from "./e2e";
import { HISTORY } from "./history";
import { scene, SELL } from "./scenes";

// Las respuestas están grabadas: ninguna prueba llama a Thesys.

type Query = { name: string; output: object };
type Event = { type: string } & Record<string, unknown>;
type Sent = { messages: { role: string; parts: { type: string; text?: string; state?: string }[] }[] };

/** El Gateway pone cada respuesta entre estas dos líneas, y la manda a trozos. */
const marked = (text: string) => (text.startsWith("root") ? ["]]>openui:con", "tent?thesys=true\n", text, "\n]]>openui:end\n"] : [text]);

let calls = 0;
/** Lo que manda la ruta: las consultas, con lo que contestan, y después el texto. */
function reply(text: string, queries: Query[] = []): Event[] {
  const steps = queries.flatMap(({ name, output }) => {
    const toolCallId = `c${++calls}`;
    return [{ type: "start-step" }, { type: "reasoning-start", id: "r" }, { type: "reasoning-delta", id: "r", delta: "Pienso" }, { type: "reasoning-end", id: "r" },
      { type: "tool-input-available", toolCallId, toolName: name, input: {} }, { type: "tool-output-available", toolCallId, output }, { type: "finish-step" }];
  });
  return [{ type: "start" }, ...steps, { type: "start-step" }, { type: "text-start", id: "0" }, ...marked(text).map((delta) => ({ type: "text-delta", id: "0", delta })), { type: "text-end", id: "0" }, { type: "finish-step" }, { type: "finish" }];
}
const send = (route: Route, events: Event[]) =>
  route.fulfill({ contentType: "text/event-stream", body: `${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")}data: [DONE]\n\n` });

/** Contesta por orden; un código de error, como lo dice la ruta. `null`: se queda esperando hasta soltarlo. */
async function record(page: Page, answers: (Event[] | ChatError | null)[], ready = true): Promise<{ sent: Sent[]; held: Route[] }> {
  const [sent, held]: [Sent[], Route[]] = [[], []];
  await page.route("**/api/chat", async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { ready, file: "D:\\copiador\\panel\\.env" } });
    sent.push(route.request().postDataJSON());
    const answer = answers[sent.length - 1];
    if (typeof answer === "string") return route.fulfill({ status: 503, json: { error: { code: answer, message: CHAT_ERRORS[answer] } } });
    if (answer) return send(route, answer);
    held.push(route);
  });
  return { sent, held };
}

const box = (page: Page) => page.getByRole("textbox", { name: "Pregunta" });
const log = (page: Page) => page.getByRole("log");
const last = (page: Page) => page.locator(".an").last();
async function ask(page: Page, text: string): Promise<void> {
  await box(page).fill(text);
  await box(page).press("Enter");
}

/** Lo único que se desplaza es la conversación, y solo hacia abajo. */
async function fits(page: Page): Promise<void> {
  const over = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll(".list, .chat, .log, .an, .an *")]
    .filter((e) => (e.scrollHeight > e.clientHeight + 1 && e.matches("html, .list, .chat")) || (e.scrollWidth > e.clientWidth + 1 && !e.matches("svg *, .sr, i, span, b"))).map((e) => e.className || e.tagName));
  expect(over).toEqual([]);
}

const ops = [
  { ref: "jkmnpq", abierta: "2026-12-24 10:51", simbolo: "GOLD", sentido: "venta", cuentas: [] },
  { ref: "bcdfgh", abierta: "2026-12-22 15:20", simbolo: "GOLD", sentido: "compra", cuentas: [] },
];
const MISSED = reply(`root = Answer([a, b])
a = Text("2 de 8. En las dos, las seguidoras ya tenían **otra operación abierta**. La del martes acabó en -6,40.")
b = Table([Column("Operación"), Column("Cuándo"), Column("Resultado en la maestra", "money")], [["Venta de GOLD", "2026-12-24 10:51", "Abierta"], ["Compra de GOLD", "2026-12-22 15:20", -6.4]], ["jkmnpq", "bcdfgh"])`,
  [{ name: "operaciones", output: { operaciones: ops } }]);
const WEEK = reply(`root = Answer([a, b, c])
a = Text("Las tres van en positivo, contando solo operaciones cerradas.")
b = Bars(["Maestra", "Seguidora 1", "Seguidora 2"], [20.5, 26.9, 13.45])
c = DayChart(["2026-12-21", "2026-12-22", "2026-12-24"], [Series("Maestra", [-8.6, 4.8, 9.2]), Series("Seguidora 1", [-8.6, 11.2, 9.2]), Series("Seguidora 2", [-4.3, 5.6, null])])`,
  [{ name: "resultados", output: {} }]);

test("cabe", async ({ page }) => {
  await record(page, [MISSED, WEEK]);
  await page.goto("/asistente");
  await expect(page.getByRole("navigation", { name: "Pantallas" }).getByRole("link")).toHaveText(["Operar", "Historial", "Asistente", "Ajustes"]);
  await expect(page.getByRole("link", { name: "Asistente" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByText("Copia en marcha")).toBeVisible();
  const questions = page.getByRole("region", { name: "Preguntas" });
  await expect(questions.getByRole("button")).toHaveText([
    "¿Qué operaciones no se copiaron esta semana y por qué?", "¿Cómo va cada cuenta esta semana?", "¿Cuánto tardan en abrirse las copias?", "Mueve el SL a la entrada",
  ]);
  await expect(questions).toContainText("Para responder, los datos que hagan falta se envían a Thesys, el servicio de inteligencia artificial.");
  await expect(questions).toContainText("Aquí no se guarda la conversación. Thesys puede registrar lo que preguntas: no escribas números de cuenta ni claves.");
  await fits(page);
  await photo(page, "asistente-vacio");
  await questions.getByRole("button").first().click();
  await expect(last(page).getByRole("table")).toBeVisible();
  await photo(page, "asistente-tabla");
  await questions.getByRole("button").nth(1).click();
  await expect(last(page)).toContainText("+26,90");
  await fits(page);
  // Se queda abajo, con la última respuesta a la vista.
  expect(await log(page).evaluate((e) => Math.round(e.scrollHeight - e.clientHeight - e.scrollTop))).toBeLessThan(3);
  await photo(page, "asistente-grafica");
  for (const text of ["Ask anything", "Behind the scenes", "New Chat", "OpenUI"]) expect(await page.content()).not.toContain(text);
});

test("muestra que espera, se puede parar y seguir preguntando", async ({ page }) => {
  const { sent, held } = await record(page, [null, WEEK]);
  await page.goto("/asistente");
  await ask(page, "Primera");
  await expect(last(page)).toHaveText("Consultando tu historial…");
  await expect(box(page)).toHaveValue("");
  await expect(page.getByRole("button", { name: "Preguntar" })).toHaveCount(0);
  await photo(page, "asistente-espera");
  // Mientras tanto no se manda otra, y lo escrito no se pierde.
  await ask(page, "Segunda");
  await expect(box(page)).toHaveValue("Segunda");
  await expect.poll(() => held.length).toBe(1);
  await page.getByRole("button", { name: "Parar" }).click();
  await expect(last(page)).toHaveText("Se ha quedado sin respuesta.");
  await expect(box(page)).toBeFocused();
  await box(page).press("Enter");
  await expect(last(page)).toContainText("Las tres van en positivo");
  expect(sent.map((s) => s.messages.length)).toEqual([1, 2]);
  await expect(page.locator(".me")).toHaveText(["Primera", "Segunda"]);
});

test("dibuja texto, tabla y gráfica con los colores del panel", async ({ page }) => {
  await record(page, [MISSED, WEEK]);
  await page.goto("/asistente");
  await ask(page, "¿Qué no se copió?");
  const table = last(page).getByRole("table");
  await expect(table.getByRole("row")).toHaveText(["OperaciónCuándoResultado en la maestra", "Venta de GOLDHoy, 10:51Abierta", "Compra de GOLDMar 22, 15:20−6,40"]);
  await expect(last(page).locator("p").first()).toHaveText("2 de 8. En las dos, las seguidoras ya tenían otra operación abierta. La del martes acabó en −6,40.");
  await expect(last(page).locator("strong")).toHaveText("otra operación abierta");
  await expect(table).toHaveCSS("background-color", "rgb(22, 22, 35)");
  await expect(table.getByText("−6,40")).toHaveCSS("color", "rgb(255, 106, 79)");
  expect(await page.evaluate(() => [...new Set([...document.querySelectorAll(".chat *")].map((e) => getComputedStyle(e).fontFamily.split(",")[0]))])).toEqual([
    await page.evaluate(() => getComputedStyle(document.body).fontFamily.split(",")[0]),
  ]);

  await ask(page, "¿Cómo va cada cuenta?");
  const bars = last(page).getByRole("group", { name: "Gráfica de barras" });
  await expect(bars).toHaveText("Maestra+20,50Seguidora 1+26,90Seguidora 2+13,45");
  const colors = ["rgb(107, 116, 255)", "rgb(217, 130, 43)", "rgb(176, 92, 200)"];
  const widths: number[] = [];
  for (const [i, color] of colors.entries()) {
    await expect(bars.locator("i").nth(i)).toHaveCSS("background-color", color);
    widths.push((await bars.locator("i").nth(i).boundingBox())!.width);
  }
  expect(widths[0] / widths[1]).toBeCloseTo(20.5 / 26.9, 1);
  const days = last(page).getByRole("group", { name: "Gráfica por días" });
  await expect(days.locator("em")).toHaveText(["Lun 21", "Mar 22", "Hoy"]);
  await expect(days.locator(".dy").first()).toHaveAttribute("aria-label", "Lun 21: Maestra −8,60, Seguidora 1 −8,60, Seguidora 2 −4,30");
  await expect(days.locator(".dy").last()).toHaveAttribute("aria-label", "Hoy: Maestra +9,20, Seguidora 1 +9,20, Seguidora 2 Sin dato");
  for (const [i, color] of colors.entries()) await expect(days.locator(".dy").first().locator("i").nth(i)).toHaveCSS("background-color", color);
  await days.locator(".dy").first().hover();
  await expect(days.locator(".tip")).toHaveText("Lun 21Maestra−8,60Seguidora 1−8,60Seguidora 2−4,30");
});

test("una pérdida cuelga del cero, y más series que colores van en una tabla", async ({ page }) => {
  await record(page, [reply(`root = Answer([a, b])
a = Bars(["Maestra", "Seguidora 1", "Otra cosa"], [-10, 20, null])
b = DayChart(["2026-12-21", "2026-12-22"], [Series("A", [1, -2]), Series("B", [1, 2]), Series("C", [1, 2]), Series("D", [1, 2])])`)]);
  await page.goto("/asistente");
  await ask(page, "¿Qué tal?");
  const bars = last(page).getByRole("group", { name: "Gráfica de barras" });
  await expect(bars).toHaveText("Maestra−10,00Seguidora 1+20,00Otra cosaSin dato");
  const [loss, gain] = [(await bars.locator("i").nth(0).boundingBox())!, (await bars.locator("i").nth(1).boundingBox())!];
  expect(Math.abs(loss.x + loss.width - gain.x)).toBeLessThan(1.5);
  await expect(last(page).getByRole("table").getByRole("row")).toHaveText(["DíaABCD", "Lun 21+1,00+1,00+1,00+1,00", "Mar 22−2,00+2,00+2,00+2,00"]);
});

test("una semana sin operaciones no es una respuesta incompleta", async ({ page }) => {
  await record(page, [reply('root = Answer([Text("Esta semana no hubo ninguna."), DayChart([], [])])'), reply("root = Answer([DayChart([], [])])")]);
  await page.goto("/asistente");
  await ask(page, "¿Día a día?");
  await expect(last(page).locator("p")).toHaveText(["Esta semana no hubo ninguna.", "No hay nada que dibujar en esos días."]);
  await ask(page, "¿Y sin texto?");
  await expect(last(page)).toHaveText("No hay nada que dibujar en esos días.");
  await photo(page, "asistente-sin-dias");
});

test("los precios escritos con un punto no se inventan", async ({ page }) => {
  await record(page, [reply(`root = Answer([Table([Column("Entrada", "price"), Column("Salida", "price")], [["1.085", "1.085"], [1.0851, null]]), Bars(["A", "B"], ["1.085", 1.1], "price")])`)]);
  await page.goto("/asistente");
  await ask(page, "¿A qué precio?");
  await expect(last(page).getByRole("row")).toHaveText(["EntradaSalida", "1,0851.085", "1,0851Sin dato"]);
  await expect(last(page).locator("b")).toHaveText(["1,085", "1,10"]);
  expect((await last(page).locator("i").first().boundingBox())!.width).toBeGreaterThan(100);
});

test("texto libre", async ({ page }) => {
  const { sent } = await record(page, [reply("Vas bien: -3,20 USD el 2026-12-22.\n\nNada más."), reply("root = Nada(")]);
  await page.goto("/asistente");
  await ask(page, "   ");
  await ask(page, "  ¿Cuánto llevo en \"GOLD\" <b>hoy</b>?  ");
  await expect(page.locator(".me")).toHaveText("¿Cuánto llevo en \"GOLD\" <b>hoy</b>?");
  expect(sent.map((s) => s.messages.at(-1)!.parts)).toEqual([[{ type: "text", text: "¿Cuánto llevo en \"GOLD\" <b>hoy</b>?" }]]);
  // El modelo no siempre contesta en su formato: lo que diga se lee igual.
  await expect(last(page).locator("p")).toHaveText(["Vas bien: −3,20 USD el 2026-12-22.", "Nada más."]);
  await ask(page, "Otra");
  await expect(last(page)).toHaveText("La respuesta ha llegado mal y no se puede enseñar. Prueba otra vez.");
});

const PARTIAL = "Esta respuesta está incompleta: puede faltar algo. Pregunta otra vez para verla entera.";
const BROKEN = "La respuesta ha llegado mal y no se puede enseñar. Prueba otra vez.";
const STATES = `root = Answer([a, b])
a = Text("La copia está en marcha.")
b = Table([Column("Cuenta"), Column("Conectada")], [["Maestra", true], ["Seguidora 1", false]])`;

test("lo que rodea al programa se lee, y el código no se ve", async ({ page }) => {
  const around = [
    `Aquí tienes:\n\`\`\`openui-lang\n${STATES}\n\`\`\`\nEspero que te sirva.`, `Aquí tienes los datos.\n]]>openui:content?thesys=true\n${STATES}\n]]>openui:end\n`, "Resultado = +20,50 USD esta semana.",
    'root = Text("Hola")',
  ];
  await record(page, around.map((text) => reply(text)));
  await page.goto("/asistente");
  await ask(page, "Una");
  await expect(last(page).getByRole("row")).toHaveText(["CuentaConectada", "MaestraSí", "Seguidora 1No"]);
  await expect(last(page).locator("p")).toHaveText(["Aquí tienes:", "La copia está en marcha.", "Espero que te sirva."]);
  await ask(page, "Dos");
  await expect(last(page).locator("p")).toHaveText(["Aquí tienes los datos.", "La copia está en marcha."]);
  await ask(page, "Tres");
  await expect(last(page)).toHaveText("Resultado = +20,50 USD esta semana.");
  await ask(page, "Cuatro");
  await expect(last(page)).toHaveText("Hola");
  await expect(log(page)).not.toContainText(/root|openui|```|incompleta/);
});

test("una respuesta a la que le falta algo lo dice, y no se cae", async ({ page }) => {
  const table = (rows: string) => `root = Answer([Text("Mira"), Table([Column("A"), Column("B", "money")], ${rows})])`;
  await record(page, [table('[["x", 1], null, [{a: 1}, "y"], ["z"]]'), STATES.slice(0, -20), 'root = Answer([Text("Mira"), b])', 'root = Answer([Bars(["x", "y"], ["20,5", {a: 1}])])'].map((text) => reply(text)));
  await page.goto("/asistente");
  await ask(page, "Una");
  await expect(last(page).getByRole("row")).toHaveText(["AB", "x+1,00", "", "y", "z"]);
  await expect(last(page).getByRole("alert")).toHaveText(PARTIAL);
  await photo(page, "asistente-incompleta");
  for (const text of ["Dos", "Tres", "Cuatro"]) {
    await ask(page, text);
    await expect(page.locator(".me").last()).toHaveText(text);
    await expect(last(page).getByRole("alert")).toHaveText(PARTIAL);
    await expect(last(page)).not.toContainText(BROKEN);
  }
  await expect(last(page).locator("b")).toHaveText(["+20,50", ""]);
  expect((await last(page).locator("i").first().boundingBox())!.width).toBeGreaterThan(100);
});

/** La página recibe la respuesta a trozos de verdad, no de una vez. Antes de cargar: OpenUI se guarda `fetch` al empezar. */
async function trickle(page: Page, text: string): Promise<void> {
  await page.addInitScript((text) => {
    const real = window.fetch;
    window.fetch = (input, init) => {
      if (init?.method !== "POST" || !String(input).endsWith("/api/chat")) return real(input, init);
      const events = [{ type: "start" }, { type: "start-step" }, { type: "text-start", id: "0" }, ...text.match(/[^]{1,2}/g)!.map((delta) => ({ type: "text-delta", id: "0", delta })), { type: "text-end", id: "0" }, { type: "finish-step" }, { type: "finish" }];
      const encoder = new TextEncoder();
      return Promise.resolve(new Response(new ReadableStream({
        async start(to) {
          for (const e of events) {
            to.enqueue(encoder.encode(`data: ${JSON.stringify(e)}\n\n`));
            await new Promise((resolve) => setTimeout(resolve, 4));
          }
          to.enqueue(encoder.encode("data: [DONE]\n\n"));
          to.close();
        },
      }), { headers: { "content-type": "text/event-stream" } }));
    };
  }, text);
}

test("mientras llega nunca se ve código", async ({ page }) => {
  await record(page, []);
  await trickle(page, `Aquí tienes:\n\`\`\`openui-lang\n${STATES}\n\`\`\`\n`);
  await page.goto("/asistente");
  await page.evaluate(() => {
    const seen = new Set<string>();
    Object.assign(window, { seen });
    new MutationObserver(() => seen.add(document.querySelector(".an")?.textContent ?? "")).observe(document.querySelector(".log")!, { childList: true, subtree: true, characterData: true });
  });
  await ask(page, "¿Cómo están?");
  await expect(page.getByRole("button", { name: "Preguntar" })).toBeVisible({ timeout: 15000 });
  await expect(last(page).getByRole("row")).toHaveCount(3);
  const seen = await page.evaluate(() => [...(window as unknown as { seen: Set<string> }).seen]);
  expect(seen.length).toBeGreaterThan(5);
  for (const text of seen) expect(text).not.toMatch(/root|Answer|Table|Column|openui|```|incompleta|llegado mal/);
});

test("la pieza de «solo consulto» no falla mientras llega", async ({ page }) => {
  await record(page, []);
  await trickle(page, 'root = Answer([a, b])\na = Text("Eso no lo hago yo.")\nb = ReadOnly("close")');
  await page.goto("/asistente");
  await ask(page, "Ciérrala");
  await expect(page.getByRole("button", { name: "Preguntar" })).toBeVisible({ timeout: 15000 });
  await expect(last(page)).toContainText("Yo solo consulto");
  await expect(last(page).getByRole("alert")).toHaveCount(0);
});

test("el foco no se pierde al pasar de «Preguntar» a «Parar» y al volver", async ({ page }) => {
  const { held } = await record(page, [null, null]);
  await page.goto("/asistente");
  await box(page).fill("Primera");
  await page.getByRole("button", { name: "Preguntar" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Parar" })).toBeFocused();
  await expect.poll(() => held.length).toBe(1);
  await send(held[0], WEEK);
  await expect(page.getByRole("button", { name: "Preguntar" })).toBeFocused();
  // Parar no manda lo que se haya escrito mientras.
  await ask(page, "Segunda");
  await box(page).fill("Tercera");
  await page.getByRole("button", { name: "Parar" }).click();
  await expect(last(page)).toHaveText("Se ha quedado sin respuesta.");
  await expect(box(page)).toHaveValue("Tercera");
  await expect(page.locator(".me")).toHaveText(["Primera", "Segunda"]);
});

test("un botón lleva a la operación en Historial", async ({ page }) => {
  await record(page, [MISSED]);
  await page.goto("/asistente");
  await ask(page, "¿Qué no se copió?");
  await expect(last(page).getByRole("link")).toHaveText(["Ver la de hoy en Historial", "Ver la del martes en Historial"]);
  // La posición la da el panel, no la respuesta.
  const { account, position } = HISTORY.find((o) => o.sides[1].reason === "SlaveNotFree")!;
  const places: Record<string, object> = { bcdfgh: { account, position }, jkmnpq: { account, position: SELL.id } };
  await page.route("**/api/operation?*", (route) => route.fulfill({ json: { ok: true, error: null, data: places[new URL(route.request().url()).searchParams.get("ref")!] } }));
  await last(page).getByRole("link", { name: "martes" }).click();
  await expect(page).toHaveURL(/\/historial\?ver=bcdfgh$/);
  await expect(page.getByRole("region", { name: "Operación elegida" })).toContainText("Mar 22, de 15:20");
  await expect(page.locator("tbody tr.on")).toContainText("Mar 22, 15:20");
  // La conversación sigue al volver: solo se borra al recargar.
  await page.getByRole("link", { name: "Asistente" }).click();
  await expect(last(page).getByRole("table")).toBeVisible();
  // Después se puede elegir otra.
  await last(page).getByRole("link", { name: "hoy" }).click();
  await expect(page.locator("tbody tr.on")).toContainText("Hoy, 10:51");
  await page.getByRole("row", { name: "Lun 21, 10:04" }).click();
  await expect(page.locator("tbody tr.on")).toContainText("Lun 21, 10:04");
});

test("la que no está en 5 días se busca en 30, y si no aparece se dice", async ({ page, local }) => {
  local.expected = /status of 404/;
  const old = HISTORY.at(-3)!;
  const data: Record<string, object> = { bbbbbb: { account: old.account, position: old.position }, cccccc: { account: "1001", position: "1" } };
  await page.route("**/api/operation?*", (route) => {
    const found = data[new URL(route.request().url()).searchParams.get("ref")!];
    return found ? route.fulfill({ json: { ok: true, error: null, data: found } }) : route.fallback();
  });
  await page.goto("/historial?ver=bbbbbb");
  await expect(page.getByRole("button", { name: "30 días", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("tbody tr.on")).toBeInViewport();
  await expect(page.locator("tbody tr.on")).toContainText(String(new Date(old.opened_at).getDate()));
  // Una que ya no está, y otra de antes de reiniciar el panel.
  for (const ref of ["cccccc", "zzzzzz"]) {
    await page.goto(`/historial?ver=${ref}`);
    await expect(page.locator(".hc .ban")).toHaveText("No se ha encontrado la operación que buscabas. Mira si está en la tabla.");
    await page.locator("tbody tr button").nth(1).click();
    await expect(page.locator(".hc .ban")).toHaveCount(0);
  }
});

test("elegir una cuenta mientras se busca la operación no estropea Historial", async ({ page }) => {
  let found = () => {};
  const waiting = new Promise<void>((resolve) => { found = resolve; });
  await page.route("**/api/operation?*", async (route) => {
    await waiting;
    await route.fulfill({ json: { ok: true, error: null, data: { account: "1001", position: "1" } } });
  });
  await page.goto("/historial?ver=bbbbbb");
  await page.getByRole("region", { name: "Cuentas" }).getByRole("button", { name: "Seguidora 1" }).click();
  found();
  await expect(page.locator(".hc .ban")).toHaveText("No se ha encontrado la operación que buscabas. Mira si está en la tabla.");
});

test("con la lista anticuada no se da por perdida la operación", async ({ page, office }) => {
  const recent = office.history.at(-1)!;
  office.history = office.history.slice(0, -1);
  let found = () => {};
  const waiting = new Promise<void>((resolve) => { found = resolve; });
  await page.route("**/api/operation?*", async (route) => {
    await waiting;
    await route.fulfill({ json: { ok: true, error: null, data: { account: recent.account, position: recent.position } } });
  });
  await page.goto("/historial?ver=bbbbbb");
  await expect(page.locator("tbody tr").nth(3)).toBeVisible();
  await office.fake.stop();
  await expect(page.locator(".notes")).toContainText("Sin conexión con el coordinador");
  found();
  await expect(page.getByRole("button", { name: "30 días", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.waitForTimeout(500);
  await expect(page.locator(".hc .ban")).toHaveCount(0);
});

test("con muchas, cada fila lleva a la suya", async ({ page }) => {
  const refs = ["bbbbbb", "cccccc", "dddddd", "ffffff"];
  const list = refs.map((ref, i) => ({ ref, abierta: `2026-12-2${i} 10:00`, simbolo: "GOLD", sentido: "compra" }));
  await record(page, [reply(`root = Answer([Table([Column("Operación")], [["A"], ["B"], ["C"], ["D"]], ["bbbbbb", "cccccc", "dddddd", "ffffff"])])`, [{ name: "operaciones", output: { operaciones: list } }])]);
  await page.goto("/asistente");
  await ask(page, "Todas");
  await expect(last(page).getByRole("link")).toHaveText(["Ver", "Ver", "Ver", "Ver"]);
  await expect(last(page).getByRole("link", { name: "Ver la del martes en Historial" })).toHaveAttribute("href", "/historial?ver=dddddd");
});

test("lo que pide actuar se manda a su pantalla, y ninguna cuenta recibe nada", async ({ page, office }) => {
  await record(page, [reply('root = Answer([ReadOnly("breakeven")])'), reply('root = Answer([ReadOnly("symbols")])'), reply('root = Answer([Text("Eso se hace en Operar.")])')]);
  await page.goto("/asistente");
  await page.getByRole("button", { name: "Mueve el SL a la entrada" }).click();
  await expect(last(page)).toHaveText("Yo solo consulto: no puedo mover, abrir ni cerrar nada. En Operar tienes el botón «SL a la entrada».Ir a Operar");
  await photo(page, "asistente-solo-consulta");
  await ask(page, "Añade EURUSD");
  await expect(last(page).getByRole("link", { name: "Ir a Ajustes" })).toHaveAttribute("href", "/ajustes");
  await ask(page, "Ciérrala");
  await last(page).getByRole("link", { name: "Ir a Operar" }).click();
  await expect(page.getByRole("heading", { name: "Maestra", exact: true })).toBeVisible();
  expect(office.orders.asked).toEqual([]);
});

test("sin clave explica cómo ponerla y lo demás funciona", async ({ page, request }) => {
  // La de verdad: las pruebas van sin clave.
  await page.goto("/asistente");
  await expect(log(page)).toContainText("Falta la clave de Thesys");
  await expect(log(page).getByRole("listitem")).toHaveCount(3);
  await expect(log(page)).toContainText(/panel\\\.env/);
  await expect(log(page)).toContainText("THESYS_API_KEY=");
  await expect(log(page)).toContainText("Panel.bat");
  await expect(box(page)).toBeDisabled();
  await expect(page.getByRole("button", { name: "Mueve el SL a la entrada" })).toBeDisabled();
  await fits(page);
  await photo(page, "asistente-sin-clave");
  const refused = await request.post("/api/chat", { headers: { origin: "http://127.0.0.1:7801" }, data: { messages: [] } });
  expect([refused.status(), (await refused.json()).error.code]).toEqual([503, "missing_key"]);
  await page.getByRole("link", { name: "Historial" }).click();
  await expect(page.locator(".sum b")).toHaveText("+91,85 USD");
  await page.getByRole("link", { name: "Operar" }).click();
  await expect(page.locator(".sum b")).toContainText("USD");
});

test("cupo agotado se explica", async ({ page }) => {
  // Se rechaza con la respuesta ya empezada.
  await record(page, [[{ type: "start" }, { type: "error", errorText: CHAT_ERRORS.quota }], WEEK]);
  await page.goto("/asistente");
  await ask(page, "¿Cómo voy?");
  await expect(last(page).getByRole("alert")).toHaveText(CHAT_ERRORS.quota);
  await photo(page, "asistente-cupo");
  await ask(page, "¿Y ahora?");
  await expect(last(page)).toContainText("Las tres van en positivo");
  await expect(log(page).getByRole("alert")).toHaveCount(0);
});

test("sin internet se explica", async ({ page }) => {
  await record(page, [[{ type: "start" }, { type: "error", errorText: CHAT_ERRORS.offline }]]);
  await page.goto("/asistente");
  await ask(page, "¿Cómo voy?");
  await expect(last(page).getByRole("alert")).toHaveText(CHAT_ERRORS.offline);
  await photo(page, "asistente-sin-internet");
});

test("una clave que no vale, una conversación sin sitio y un fallo cualquiera se explican", async ({ page, local }) => {
  local.expected = /status of 503|ERR_FAILED/;
  await record(page, ["bad_key", "too_long", WEEK]);
  await page.goto("/asistente");
  await ask(page, "Una");
  await expect(last(page).getByRole("alert")).toContainText(CHAT_ERRORS.bad_key);
  await expect(last(page).getByRole("listitem")).toHaveCount(3);
  await ask(page, "Dos");
  await expect(last(page).getByRole("alert")).toContainText(CHAT_ERRORS.too_long);
  await last(page).getByRole("button", { name: "Empezar otra conversación" }).click();
  await expect(page.locator(".me")).toHaveCount(0);
  await ask(page, "Tres");
  await expect(last(page)).toContainText("Las tres van en positivo");
  await page.route("**/api/chat", (route) => route.abort());
  await ask(page, "Cuatro");
  await expect(last(page).getByRole("alert")).toHaveText(CHAT_ERRORS.failed);
});

test("sin coordinador se explica", async ({ page, office }) => {
  await record(page, [reply('root = Answer([Text("Ahora no se puede saber.")])', [{ name: "resultados", output: { error: COORDINATOR_DOWN } }])]);
  await office.fake.stop();
  await page.goto("/asistente");
  await expect(page.locator(".notes")).toContainText("Sin conexión con el coordinador");
  await ask(page, "¿Cómo voy?");
  await expect(last(page).getByRole("alert")).toHaveText("No hay conexión con el coordinador del copiador, y sin él no se puede consultar nada. Cuando vuelva, pregunta otra vez.");
  await expect(last(page)).toContainText("Ahora no se puede saber.");
  await photo(page, "asistente-sin-coordinador");
});

test("al recargar empieza vacío", async ({ page, office }) => {
  const { sent } = await record(page, [WEEK, WEEK]);
  await page.goto("/asistente");
  await ask(page, "¿Cómo voy esta semana?");
  await expect(last(page)).toContainText("Las tres van en positivo");
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain("semana");
  await page.reload();
  await expect(box(page)).toBeEnabled();
  await expect(page.locator(".me")).toHaveCount(0);
  await ask(page, "¿Y hoy?");
  await expect.poll(() => sent.at(-1)?.messages.length).toBe(1);
  expect(office.orders.asked).toEqual([]);
});

test("la página reenvía solo texto y consultas, también tras una respuesta cortada", async ({ page }) => {
  const cut = reply("", [{ name: "resultados", output: {} }]);
  cut.splice(cut.findIndex((e) => e.type === "tool-output-available"));
  const { sent } = await record(page, [reply('root = Answer([Text("Vas bien")])', [{ name: "resultados", output: { total: 1 } }]), cut, WEEK]);
  await page.goto("/asistente");
  for (const [i, text] of ["Primera", "Segunda", "Tercera"].entries()) {
    await ask(page, text);
    await expect.poll(() => sent.at(-1)?.messages.at(-1)?.parts).toEqual([{ type: "text", text }]);
    await expect(page.getByRole("button", { name: "Preguntar" })).toBeVisible();
    await expect(last(page)).toContainText(["Vas bien", "sin respuesta", "positivo"][i]);
  }
  expect(sent[2].messages.flatMap((m) => m.parts.map((p) => [m.role, p.type, p.state].filter(Boolean).join(" ")))).toEqual([
    "user text", "assistant dynamic-tool output-available", "assistant text", "user text", "assistant dynamic-tool input-available", "user text",
  ]);
});

test("con otros nombres, cada cuenta conserva su color", async ({ page, office }) => {
  const state = scene();
  state.accounts[1].name = "Cuenta 2001"; // se manda como «Seguidora 1»
  state.accounts[2].name = "Prueba";
  office.show(state);
  await record(page, [reply('root = Answer([Bars(["Prueba", "Seguidora 1"], [1, 2])])')]);
  await page.goto("/asistente");
  await ask(page, "¿Cómo van?");
  await expect(last(page).locator("i").nth(0)).toHaveCSS("background-color", "rgb(176, 92, 200)");
  await expect(last(page).locator("i").nth(1)).toHaveCSS("background-color", "rgb(217, 130, 43)");
});

test("otra web no puede preguntar al asistente", async ({ request }) => {
  const ask = (headers: Record<string, string>) => request.post("/api/chat", { headers, data: { messages: [] } });
  expect((await ask({ origin: "http://127.0.0.1:7801" })).status()).toBe(503); // pasa, y falta la clave
  const others: Record<string, string>[] = [{}, { origin: "https://malo.example" }, { origin: "http://127.0.0.1:7801", "sec-fetch-site": "cross-site" }];
  for (const headers of others) {
    expect((await ask(headers)).status(), JSON.stringify(headers)).toBe(403);
  }
  for (const path of ["/api/chat", "/api/operation?ref=bcdfgh"]) expect((await request.get(path, { headers: { origin: "https://malo.example" } })).status(), path).toBe(403);
});
