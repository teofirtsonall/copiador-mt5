import { get } from "node:http";
import type { Page } from "@playwright/test";

import { expect, photo, server, test } from "./e2e";
import { BUY, candles, position, priced, scene, SELL } from "./scenes";

const account = (page: Page, name: string) => page.getByRole("region", { name: "Cuentas" }).getByRole("button", { name });
const trade = (page: Page, name: string) => page.getByRole("row", { name });
const shown = (page: Page) => page.getByRole("region", { name: "Operación mostrada" });
const side = (page: Page) => page.getByRole("region", { name: "Cuenta elegida" });
const alert = (page: Page) => page.locator("p[role=alert]");

async function open(page: Page, bars = 70): Promise<void> {
  await page.goto("/");
  await expect(page.locator(".chart rect")).toHaveCount(bars);
}

/** Ni la página ni lo que haya en `boxes` necesitan desplazarse. */
async function fits(page: Page, boxes = ".list, .cb, .rt, .two .box:first-child"): Promise<void> {
  const over = await page.evaluate((boxes) => [document.documentElement, ...document.querySelectorAll(boxes)]
    .filter((e) => e.scrollHeight > e.clientHeight || e.scrollWidth > e.clientWidth).map((e) => e.className || e.tagName), boxes);
  expect(over).toEqual([]);
}

test("cabe sin desplazamiento", async ({ page, office }) => {
  const state = scene();
  // Con resultados largos y las 120 velas de verdad.
  state.accounts[0].balance = 1234567.89;
  priced(state, 3649.5).accounts.forEach((a) => a.positions.forEach((p) => (p.profit *= 1000)));
  const first = candles(3649.5);
  const earlier = first.slice(0, 50).map(([at, ...c]) => [at - 50 * 60_000, ...c] as (typeof first)[0]);
  office.show(state, [...earlier, ...first]);
  await open(page, 120);
  await photo(page, "cifras-largas-120-velas");
  await fits(page);
  await expect(page.getByRole("link")).toHaveText(["Operar", "Historial", "Ajustes"]);
  // Solo ver: nada que parezca un mando apagado.
  await expect(page.locator("input, select, [role=switch], button:disabled")).toHaveCount(0);
});

test("ganancia", async ({ page }) => {
  await open(page);
  await expect(page.locator(".sum")).toHaveText("Resultado abierto+30,60 USD");
  await expect(account(page, "Maestra")).toHaveText("MMaestra+14,16Aquí operas túSaldo 1.022,10");
  await expect(account(page, "Seguidora 2")).toContainText("+5,48Copia: lote × 0,50");
  await expect(shown(page).locator(".ch")).toHaveText("GOLDPrecio3.649,50Entrada3.644,02Si salta el SL−52,55 USDSi llega al TP+79,90 USD");
  await expect(page.locator(".pl.sl")).toHaveText("SL−52,55 USD3.633,51");
  await expect(page.locator(".mk")).toHaveText(["Compra copiada", "Venta sin copiar"]);
  await expect(page.locator(".tm")).toHaveText(["10:00", "10:15", "10:30", "10:45", "11:00"]);
  await expect(trade(page, "Compra GOLD")).toContainText("0,022 de 2 abiertas+10,96");
  await expect(trade(page, "Venta GOLD")).toContainText("0,02No copiada+3,20");
  await expect(page.locator(".feed p")).toHaveCount(3);
  await expect(page.locator(".feed p").first()).toHaveText("10:51La venta de GOLD no se copió: las seguidoras no estaban libres.");
  await expect(side(page)).toContainText("Take Profit3.660,00Stop Loss3.633,51");
  await expect(page.getByText("Copia en marcha")).toBeVisible();
  await expect(alert(page)).toHaveCount(0);
  expect(await page.evaluate(() => [...document.fonts].some((f) => f.status === "loaded" && /onest/i.test(f.family)))).toBe(true);
  await fits(page);
  await photo(page, "ganancia");
  await account(page, "Seguidora 1").click();
  await expect(side(page)).toHaveText(/Seguidora 1.*El mismo que la maestra.*se abrirán 0,10\..*EstadoIgual que la maestra/);
  await photo(page, "ganancia-seguidora1");
  await account(page, "Seguidora 2").click();
  await expect(side(page)).toHaveText(/Factor0,50.*se abrirán 0,05\./);
  await photo(page, "ganancia-seguidora2");
});

test("pérdida", async ({ page, office }) => {
  office.show(priced(scene(), 3639.4), candles(3639.4));
  await open(page);
  await expect(page.locator(".sum b")).toHaveText("+0,30 USD");
  await expect(account(page, "Maestra")).toContainText("+14,16");
  await expect(account(page, "Seguidora 1")).toContainText("−9,24");
  await expect(trade(page, "Compra GOLD")).toContainText("−9,24");
  await expect(trade(page, "Venta GOLD")).toContainText("+23,40");
  await photo(page, "perdida");
});

test("sin operación", async ({ page, office }) => {
  const state = scene();
  state.accounts.forEach((a) => (a.positions = []));
  state.copies = [];
  state.notices.unshift({ at: state.at - 120_000, text: "Compra de GOLD cerrada en todas las cuentas." });
  office.show(state);
  await open(page);
  await expect(page.locator(".sum")).toHaveText("Resultado abierto0,00 USD");
  await expect(shown(page).locator(".ch")).toHaveText("GOLDPrecio3.649,50Entrada–Si salta el SL–Si llega al TP–");
  await expect(page.locator(".pl")).toHaveCount(1);
  await expect(page.getByText("No hay ninguna abierta.")).toBeVisible();
  await expect(side(page)).toContainText("La próxima que abras en la maestra aparecerá aquí.");
  await fits(page);
  await photo(page, "sin-operacion");
  await account(page, "Seguidora 1").click();
  await expect(side(page)).toContainText("Stop Loss–Take Profit–EstadoLibre");
  await photo(page, "sin-operacion-seguidora1");
});

test("seguidora desconectada: 2 de 3", async ({ page, office }) => {
  const state = scene();
  Object.assign(state.accounts[2], { up: false, down_since: state.at - 180_000 });
  state.notices.unshift({ at: state.at - 180_000, text: "Seguidora 2 no responde." });
  office.show(state);
  await open(page);
  await expect(page.locator(".sum")).toHaveText("Resultado abierto, 2 de 3 cuentas+25,12 USD");
  await expect(account(page, "Seguidora 2")).toHaveText("2Seguidora 2–Sin conexiónSaldo 1.009,75");
  await expect(shown(page)).toContainText("Si salta el SL−42,04 USD");
  await expect(side(page)).toContainText("Seguidora 2 no está conectada. Recibirá los cambios cuando vuelva.");
  await fits(page);
  await photo(page, "seguidora-desconectada");
  await account(page, "Seguidora 2").click();
  await expect(side(page)).toHaveText(/Sin conexión desde las 10:58\..*Volverá a copiar cuando se conecte\..*Stop Loss3\.633,51.*EstadoSin conexión/);
  await photo(page, "seguidora-desconectada-elegida");
});

test("maestra desconectada", async ({ page, office }) => {
  const state = scene();
  Object.assign(state.accounts[0], { up: false, down_since: state.at - 180_000 });
  state.notices.unshift({ at: state.at - 180_000, text: "Maestra no responde." });
  office.show(state);
  await open(page);
  await expect(page.locator(".sum")).toHaveText("Resultado abierto, 2 de 3 cuentas+16,44 USD");
  await expect(account(page, "Maestra")).toContainText("–Sin conexión");
  await expect(shown(page)).toContainText("Si salta el SL−31,53 USD");
  await expect(trade(page, "Compra GOLD")).toContainText("2 de 2 abiertas–");
  await expect(side(page)).toContainText("La maestra no está conectada desde las 10:58.");
  await expect(side(page)).toContainText("Las copias siguen abiertas, con su SL y su TP puestos en el bróker.");
  await fits(page);
  // Nada suyo parece de ahora, ni se dice que las copias la siguen.
  for (const old of [".pl.sl", ".pl.tp", ".ch div:nth-of-type(3) b", ".ch div:nth-of-type(4) b"]) {
    await expect(shown(page).locator(old), old).toHaveCSS("opacity", "0.6");
  }
  await expect(page.getByText("las copias siguen a la maestra")).toHaveCount(0);
  await photo(page, "maestra-desconectada");
  await account(page, "Seguidora 1").click();
  await expect(side(page)).toContainText("Stop Loss3.633,51Take Profit3.660,00EstadoIgual que la maestra");
  await photo(page, "maestra-desconectada-seguidora1");
});

test("sin coordinador: aviso fijo y cifras atenuadas", async ({ page, office }) => {
  await open(page);
  await office.fake.stop();
  await expect(alert(page)).toContainText("Sin conexión con el coordinador. Las cifras son las últimas que llegaron.");
  await expect(page.locator(".sum b")).toHaveText("+30,60 USD");
  const faded = page.locator(".sum");
  await expect(faded).toHaveCSS("opacity", "0.45");
  await expect(page.getByText("Copia en marcha")).toHaveCount(0);
  await fits(page);
  await photo(page, "sin-coordinador");
  await page.reload();
  await expect(alert(page)).toHaveText("Sin conexión con el coordinador. Si está cerrado, ábrelo: el panel se conecta solo.");
  await photo(page, "sin-coordinador-desde-el-principio");
  await office.fake.listen();
  await expect(alert(page)).toHaveCount(0);
  await expect(faded).toHaveCSS("opacity", "1");
});

test("el coordinador no admite la clave: se dice qué hacer", async ({ page, office }) => {
  await office.fake.stop();
  office.fake.refusal = "la clave local no coincide";
  await office.fake.listen();
  await page.goto("/");
  await expect(alert(page)).toHaveText(
    "El coordinador no admite al panel: la clave local no coincide. Después de cambiar config.toml, reinicia el coordinador y el panel.",
  );
  await photo(page, "clave-no-coincide");
});

test("10 seguidoras: la lista se desplaza", async ({ page, office }) => {
  const state = scene();
  for (let i = 3; i <= 10; i++) state.accounts.push({ ...state.accounts[1], account: `20${i}`, name: `Seguidora ${i}`, positions: [] });
  office.show(state);
  await open(page);
  const list = page.locator(".list");
  expect(await list.evaluate((e) => e.scrollHeight > e.clientHeight)).toBe(true);
  await fits(page, ".cb, .rt");
  await expect(account(page, "Seguidora 10")).not.toBeInViewport();
  await photo(page, "10-seguidoras");
  await account(page, "Seguidora 10").click();
  await expect(side(page).getByRole("heading")).toHaveText("Seguidora 10");
  await expect(account(page, "Seguidora 10")).toBeInViewport();
});

test("símbolo sin configurar: se ve la gráfica y «–»", async ({ page, office }) => {
  const state = scene();
  const own = position({ symbol: "EURUSD", price: 1.08534, current: 1.08601, sl: 1.084, tp: 0, profit: 1.34 });
  state.accounts.forEach((a, i) => (a.positions = i ? [] : [own]));
  state.copies = state.copies.slice(0, 2).map((c) => ({ ...c, status: "not_copied", position: null, reason: "SymbolNotConfigured" }));
  state.symbols.push({ ...state.symbols[0], name: "EURUSD", configured: false, max_deviation: null, digits: null, tick_size: null, tick_value: null });
  const small = (n: number) => Number((1.08534 + (n - 3644.02) / 8000).toFixed(5));
  office.show(state, candles(3649.5).map(([at, o, h, l, c]) => [at, small(o), small(h), small(l), small(c)]));
  await open(page);
  await expect(shown(page).locator(".ch")).toHaveText("EURUSDPrecio1,08601Entrada1,08534Si salta el SL–Si llega al TPSin TP");
  await expect(page.locator(".pl.sl")).toHaveText("SL–1,08400");
  await expect(page.locator(".pl.tp")).toHaveCount(0);
  await expect(trade(page, "Compra EURUSD")).toContainText("No copiada+1,34");
  await photo(page, "simbolo-sin-configurar");
});

test("posición ajena", async ({ page, office }) => {
  const state = scene();
  state.accounts[1].positions = [position({ id: "800000001", side: "sell", volume: 0.05, profit: -12.5 })];
  Object.assign(state.copies[0], { status: "not_copied", position: null, reason: "SlaveNotFree" });
  office.show(state);
  await open(page);
  await expect(page.locator(".sum b")).toHaveText("+7,14 USD");
  await expect(account(page, "Seguidora 1")).toContainText("−12,50Posición ajena");
  await expect(trade(page, "Compra GOLD")).toContainText("1 de 2 abiertas");
  await account(page, "Seguidora 1").click();
  await expect(side(page)).toHaveText(/EstadoOcupada.*Posición ajena.*Venta GOLD, 0,05−12,50/);
  await fits(page);
  await photo(page, "posicion-ajena");
});

test("la operación mostrada: la pulsada, la de la seguidora elegida, y al volver se conserva", async ({ page }) => {
  await open(page);
  const head = shown(page).locator(".ch");
  await trade(page, "Venta GOLD").getByRole("button").focus();
  await page.keyboard.press("Enter");
  await expect(head).toContainText("Entrada3.651,10Si salta el SLSin SLSi llega al TPSin TP");
  await photo(page, "venta-elegida");
  await account(page, "Seguidora 1").click();
  await expect(head).toContainText("Entrada3.644,02");
  await account(page, "Maestra").click();
  await expect(head).toContainText("Entrada3.644,02");
  // Con una seguidora elegida, pulsar otra operación vuelve a la maestra: ella no la tiene.
  await account(page, "Seguidora 1").click();
  await trade(page, "Venta GOLD").click();
  await expect(head).toContainText("Entrada3.651,10");
  await expect(side(page).getByRole("heading")).toHaveText("Maestra");
});

test("un SL lejano se pega al borde con su precio, y todo cambia al llegar un estado nuevo", async ({ page, office }) => {
  const state = scene();
  state.accounts[0].positions = [position({ sl: 3400 }), SELL];
  office.show(state);
  await open(page);
  await expect(page.locator(".pl.sl > b")).toHaveText("3.400,00");
  const [line, plot] = await Promise.all([page.locator(".pl.sl").boundingBox(), page.locator(".chart .plot").first().boundingBox()]);
  expect(plot!.y + plot!.height - line!.y).toBeCloseTo(13, 0);
  await photo(page, "sl-lejano");
  // Recién abierta: su marca cabe junto al borde derecho.
  const fresh = scene();
  fresh.accounts[0].positions = [{ ...BUY, opened_at: fresh.at - 30_000 }];
  office.show(fresh);
  await expect(page.locator(".mk.mid")).toHaveText("Compra copiada");
  const [mark, now] = await Promise.all([page.locator(".mk").boundingBox(), page.locator(".pl.now > b").boundingBox()]);
  expect(mark!.x + mark!.width).toBeLessThanOrEqual(now!.x);
  await photo(page, "recien-abierta");
  const moved = scene();
  moved.accounts[0].positions = [{ ...BUY, sl: 3640 }, SELL];
  moved.copies[0].status = "changing";
  moved.copies[1].status = "sl_differs";
  office.show(moved);
  await expect(page.locator(".pl.sl > b")).toHaveText("3.640,00");
  await expect(account(page, "Seguidora 1")).toContainText("Cambiando…");
  await expect(account(page, "Seguidora 2")).toContainText("SL distinto");
  await photo(page, "copias-distintas");
});

/** GOLD y EURUSD abiertos en la maestra, sin copias. */
function twoSymbols() {
  const state = scene();
  const euro = position({ id: "500000003", symbol: "EURUSD", price: 1.1, current: 1.1012, sl: 0, tp: 0, opened_at: SELL.opened_at });
  state.accounts.forEach((a, i) => (a.positions = i ? [] : [BUY, euro]));
  state.copies = [];
  state.symbols.push({ ...state.symbols[0], name: "EURUSD", digits: 5, tick_size: 0.00001 });
  return state;
}

test("al cambiar de símbolo cambian las velas, con una sola conexión abierta por pestaña", async ({ page, office }) => {
  await page.addInitScript(() => {
    const Native = window.EventSource;
    const sources: EventSource[] = [];
    Object.assign(window, { sources });
    window.EventSource = class extends Native {
      constructor(url: string | URL) {
        super(url);
        sources.push(this);
      }
    };
  });
  const connections = () => page.evaluate(() => (window as unknown as { sources: EventSource[] }).sources
    .filter((s) => s.readyState !== EventSource.CLOSED).map((s) => new URL(s.url).search));
  const gold = candles(3649.5);
  office.show(twoSymbols(), { GOLD: gold });
  await open(page);
  expect(await connections()).toEqual(["?symbol=GOLD"]);
  await trade(page, "Compra EURUSD").click();
  // Las de EURUSD aún no han llegado: no se dibujan las de GOLD en su lugar.
  await expect(page.getByText("Esperando las velas…")).toBeVisible();
  await expect(page.locator(".chart rect")).toHaveCount(0);
  await photo(page, "esperando-velas");
  await expect.poll(connections).toEqual(["?symbol=EURUSD"]);
  await expect.poll(() => office.fake.panel().charts().at(-1)).toEqual(["EURUSD"]); // el servidor soltó la vieja
  office.show(twoSymbols(), { GOLD: gold, EURUSD: gold.slice(0, 40).map(([at], i) => [at, 1.1, 1.101 + i / 1e5, 1.099, 1.1005]) });
  await expect(page.locator(".chart rect")).toHaveCount(40);
  await expect(shown(page).locator(".ch h2")).toHaveText("EURUSD");
  expect(await connections()).toEqual(["?symbol=EURUSD"]); // con las velas ya dibujadas, sigue siendo la única
  // Al cerrarse todo, se queda el símbolo que se veía.
  const empty = twoSymbols();
  empty.accounts[0].positions = [];
  office.show(empty, { GOLD: gold, EURUSD: gold.slice(0, 40) });
  await expect(page.getByText("No hay ninguna abierta.")).toBeVisible();
  await expect(shown(page).locator(".ch h2")).toHaveText("EURUSD");
});

test("si se para el propio panel se dice, y al arrancarlo la pestaña se recupera sola", async ({ page, local }) => {
  test.setTimeout(60_000);
  local.expected = /ERR_(CONNECTION_REFUSED|CONNECTION_RESET|INCOMPLETE_CHUNKED_ENCODING)/;
  await open(page);
  try {
    await server("stop");
    await expect(alert(page)).toHaveText("El panel no responde. Las cifras son las últimas que llegaron. Vuelve a abrir el panel.");
    await expect(page.locator(".sum")).toHaveCSS("opacity", "0.45");
    await photo(page, "panel-parado");
  } finally {
    await server("start");
  }
  await expect(alert(page)).toHaveCount(0, { timeout: 20_000 });
  await expect(page.locator(".sum")).toHaveCSS("opacity", "1");
  await expect(page.locator(".chart rect")).toHaveCount(70);
});

test("maestra caída con una copia sin SL: no se dice que está protegida, y el precio no parece de ahora", async ({ page, office }) => {
  const state = scene();
  Object.assign(state.accounts[0], { up: false, down_since: state.at - 86_400_000 });
  for (const a of state.accounts) a.positions[0].sl = 0;
  office.show(state);
  await open(page);
  await expect(side(page)).toContainText("La maestra no está conectada desde el 23 dic a las 11:01.");
  await expect(side(page)).toContainText("Las copias siguen abiertas sin SL, con su TP puesto en el bróker.");
  await expect(shown(page).locator(".ch b").first()).toHaveCSS("opacity", "0.6");
  await expect(page.locator(".pl.now")).toHaveCSS("opacity", "0.6");
  await photo(page, "maestra-desconectada-sin-sl");
  // Tampoco si no hay ninguna operación y el precio sale de la última vela.
  state.accounts.forEach((a) => (a.positions = []));
  state.copies = [];
  office.show(state);
  await expect(page.getByText("No hay ninguna abierta.")).toBeVisible();
  await expect(shown(page).locator(".ch b").first()).toHaveCSS("opacity", "0.6");
  await expect(page.locator(".pl.now")).toHaveCSS("opacity", "0.6");
});

test("en pausa, sin poder operar, cerrando y con varias ajenas", async ({ page, office }) => {
  const state = scene();
  state.paused = true;
  state.accounts[1].trade_problem = "el trading algorítmico está desactivado";
  state.accounts[2].positions.push(position({ id: "8" }), position({ id: "9" }));
  state.copies[1].status = "closing";
  office.show(state);
  await open(page);
  await expect(page.getByText("Copia en pausa")).toBeVisible();
  await expect(account(page, "Seguidora 1")).toContainText("No puede operar");
  await expect(account(page, "Seguidora 2")).toContainText("Cerrando…");
  await account(page, "Seguidora 1").click();
  await expect(side(page)).toContainText("No puede operar: el trading algorítmico está desactivado.");
  await expect(side(page)).toContainText("En pausa: no copia operaciones nuevas.");
  await photo(page, "pausa-y-sin-poder-operar");
  await account(page, "Seguidora 2").click();
  await expect(side(page)).toHaveText(/EstadoCerrando….*Posiciones ajenas.*No las abrió el copiador\. El panel solo las muestra\./);
  await photo(page, "cerrando-y-ajenas");
});

test("sin sitio para otra gráfica se dice, y llega cuando lo hay", async ({ page }) => {
  // Otras ocho pestañas, cada una con su símbolo.
  const others = await Promise.all(Array.from({ length: 8 }, (_, i) => new Promise<ReturnType<typeof get>>((resolve, reject) => {
    const tab = get(`http://127.0.0.1:7801/api/live?symbol=S${i}`, () => resolve(tab)).on("error", reject);
  })));
  others.forEach((tab) => tab.on("error", () => {}));
  try {
    await page.goto("/");
    await expect(page.getByText("Ya hay 8 símbolos con la gráfica abierta. Cierra otra pestaña")).toBeVisible();
    await photo(page, "sin-sitio-para-la-grafica");
  } finally {
    others.forEach((tab) => tab.destroy());
  }
  await expect(page.locator(".chart rect")).toHaveCount(70);
});

test("si se cierra la operación elegida, se pasa a la que toca", async ({ page, office }) => {
  await open(page);
  await trade(page, "Venta GOLD").click();
  await expect(shown(page).locator(".ch")).toContainText("Entrada3.651,10");
  const state = scene();
  state.accounts[0].positions = [BUY];
  state.copies = state.copies.slice(0, 2);
  office.show(state);
  await expect(shown(page).locator(".ch")).toContainText("Entrada3.644,02");
  await expect(page.locator("tbody tr")).toHaveCount(1);
});

/** Lo opaco que se ve algo, contando lo que lo contiene. */
const opacity = (page: Page, selector: string) => page.locator(selector).first().evaluate((e) => {
  let seen = 1;
  for (let at: Element | null = e; at; at = at.parentElement) seen *= Number(getComputedStyle(at).opacity);
  return Number(seen.toFixed(2));
});

test("tras reconectar, las velas de antes siguen atenuadas hasta que llegan las nuevas", async ({ page, office }) => {
  const state = scene();
  state.accounts.forEach((a) => (a.positions = [])); // sin operación, el precio sale de la última vela
  state.copies = [];
  office.show(state);
  await open(page);
  expect([await opacity(page, ".chart svg"), await opacity(page, ".pl.now")]).toEqual([1, 1]);
  await office.fake.stop();
  await expect(alert(page)).toHaveCount(1);
  office.fake.answer = ({ id }) => ({ type: "reply", id, ok: true, error: null, data: null }); // aún sin velas
  await office.fake.listen();
  await expect(alert(page)).toHaveCount(0);
  expect(await opacity(page, ".sum")).toBe(1);
  expect(await opacity(page, ".chart svg")).toBe(0.45);
  expect([await opacity(page, ".pl.now"), await opacity(page, ".ch div b")]).toEqual([0.6, 0.6]);
  await photo(page, "velas-de-antes");
  office.show(state, candles(3650));
  await expect(page.locator(".chart svg")).toHaveCSS("opacity", "1");
  expect(await opacity(page, ".pl.now")).toBe(1);
});

test("si nada cambia y pasa la medianoche, lo de ayer lleva su día", async ({ page, office }) => {
  const state = scene();
  state.at = new Date(2026, 11, 24, 23, 59, 57).getTime();
  Object.assign(state.accounts[2], { up: false, down_since: state.at - 60_000 });
  state.notices = [{ at: state.at - 60_000, text: "Seguidora 2 no responde." }];
  office.show(state);
  await open(page);
  await account(page, "Seguidora 2").click();
  await expect(side(page)).toContainText("Sin conexión desde las 23:58.");
  await expect(page.locator(".feed p")).toHaveText("23:58Seguidora 2 no responde.");
  // Solo llegan latidos.
  await expect(side(page)).toContainText("Sin conexión desde el 24 dic a las 23:58.");
  await expect(page.locator(".feed p")).toHaveText("24 dicSeguidora 2 no responde.");
});

test("con el coordinador cerrado toda la noche, los avisos de ayer llevan su día", async ({ page, office }) => {
  await page.clock.install();
  await open(page);
  await expect(page.locator(".feed p").first()).toContainText("10:51");
  await office.fake.stop();
  await expect(alert(page)).toHaveCount(1);
  await page.clock.fastForward("14:00:00");
  await expect(page.locator(".feed p").first()).toContainText("24 dic");
});

test("coordinador congelado: a los 6 s se dice y se atenúa", async ({ page, office }) => {
  await open(page);
  office.fake.beats = false;
  office.fake.greets = false;
  try {
    await expect(alert(page)).toHaveText("El coordinador no responde. Las cifras son las últimas que llegaron.", { timeout: 9_000 });
    expect(await opacity(page, ".sum")).toBe(0.45);
    await photo(page, "coordinador-congelado");
  } finally {
    office.fake.beats = office.fake.greets = true;
  }
  await expect(alert(page)).toHaveCount(0, { timeout: 10_000 });
});
