import { get } from "node:http";
import type { Page } from "@playwright/test";

import { expect, photo, server, test } from "./e2e";
import { EDITED, unsaved } from "./fake-settings";
import { operation } from "./history";
import { account, alert, fits, open, shown, side, trade } from "./operar";
import { BUY, candles, position, priced, scene, SELL } from "./scenes";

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
  await expect(page.getByRole("link")).toHaveText(["Operar", "Historial", "Asistente", "Ajustes"]);
  // Nada que parezca un mando apagado.
  await expect(page.locator("main button:disabled, header :disabled, select:disabled")).toHaveCount(0);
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
  await expect(side(page).getByRole("textbox")).toHaveCount(2);
  await expect(side(page).getByRole("textbox", { name: "Take Profit" })).toHaveValue("3.660,00");
  await expect(side(page).getByRole("textbox", { name: "Stop Loss" })).toHaveValue("3.633,51");
  await expect(page.getByText("Copia en marcha")).toBeVisible();
  await expect(alert(page)).toHaveCount(0);
  expect(await page.evaluate(() => [...document.fonts].some((f) => f.status === "loaded" && /onest/i.test(f.family)))).toBe(true);
  await fits(page);
  await photo(page, "ganancia");
  await account(page, "Seguidora 1").click();
  await expect(side(page)).toHaveText(/Seguidora 1.*El mismo que la maestra.*se abrirán 0,10\..*EstadoIgual que la maestra/);
  await photo(page, "ganancia-seguidora1");
  await account(page, "Seguidora 2").click();
  await expect(side(page)).toHaveText(/Factor.*se abrirán 0,05\./);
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

test("las cerradas se ven en la gráfica, de la entrada al cierre", async ({ page, office }) => {
  const [minute, start] = [60_000, candles(3649.5)[0][0]];
  office.history.push(
    operation({ position: "600000001", opened_at: start + 14 * minute, closed_at: start + 36 * minute, profits: [-19.4, -19.4, -9.7], price: 3646.5, close_price: 3636.8 }),
    operation({ position: "600000002", opened_at: start - 10 * minute, closed_at: start + 10 * minute, profits: [9.2], price: 3639, close_price: 3643.6, copied: "SlaveNotFree" }),
  );
  await open(page);
  await expect(page.locator(".tr line")).toHaveCount(2);
  await expect(page.locator(".mk")).toHaveText(["Compra copiada", "Venta sin copiar", "Compra −19,40", "Compra +9,20"]);
  // Las dos abiertas, la entrada y el cierre de una, y solo el cierre de la que empezó antes de la gráfica.
  await expect(page.locator(".pt")).toHaveCount(5);
  const lost = page.getByTitle("Compra copiada: de 3.646,50 (10:06) a 3.636,80 (10:28), −19,40 USD");
  await expect(lost).toHaveCount(2);
  const [from, to] = await Promise.all([lost.first().boundingBox(), lost.last().boundingBox()]);
  expect([to!.x > from!.x, to!.y > from!.y]).toEqual([true, true]);
  // El punto de la abierta está en la línea de su entrada.
  const [dot, line] = await Promise.all([page.locator(".pt").first().boundingBox(), page.locator(".pl.ent").boundingBox()]);
  expect(dot!.y + dot!.height / 2).toBeCloseTo(line!.y, -0.5);
  await fits(page);
  await photo(page, "cerradas");
  // Se cierra una abierta: al llegar su resultado, sale su línea sin recargar.
  office.history[office.history.findIndex((o) => o.position === BUY.id)] = operation({
    position: BUY.id, opened_at: BUY.opened_at!, closed_at: scene().at, profits: [10.96, 10.96, 5.48], price: BUY.price, close_price: 3649.5,
  });
  const next = scene();
  next.accounts.forEach((a) => (a.positions = a.positions.filter((p) => p.id === SELL.id)));
  next.copies = next.copies.filter((c) => c.master === SELL.id);
  next.results = 1;
  office.show(next);
  await expect(page.locator(".tr line")).toHaveCount(3);
  await expect(page.locator(".mk", { hasText: "Compra +10,96" })).toBeVisible();
  await photo(page, "recien-cerrada");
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
  office.fake.answer = ({ id, action }) => ({ type: "reply", id, ok: true, error: null, data: action === "history" ? [] : null }); // aún sin velas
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

// --- Pausas y lotaje ---

const pauseAll = (page: Page) => page.locator(".top button");
const notes = (page: Page) => page.locator(".notes");
const toggle = (page: Page) => side(page).getByRole("switch");
const mode = (page: Page) => side(page).getByRole("combobox", { name: "Lotaje" });
const factor = (page: Page) => side(page).getByRole("textbox", { name: "Factor" });
const lotNote = (page: Page) => side(page).locator(".lot .msg");
const save = (page: Page) => side(page).getByRole("button", { name: "Guardar" });
const PAUSED = "En pausa: lo que abras en la maestra no se copia, tampoco al reanudar. Las copias abiertas la siguen igual, también al cerrar.";
const LOSES = "La que no esté guardada se perdería: para conservarla, antes de reiniciar guárdala o escribe pausada = true en config.toml,";
const LOST = "La que no esté guardada se perderá al abrir o reiniciar el coordinador: para conservarla, escribe antes pausada = true en config.toml, al principio.";
const RESUMED = "Copia reanudada: se copia lo que abras a partir de ahora. Lo abierto en pausa, o justo al reanudar, no.";
const INVALID = "El factor debe ser un número mayor que 0 y como mucho 100.";
/** Más que lo que dura ocupado un botón de pausa: el segundo clic de un doble clic. */
const calm = (page: Page) => page.waitForTimeout(900);

test("pausar todo y reanudar", async ({ page, office: { settings, fake } }) => {
  await open(page);
  await expect(pauseAll(page)).toHaveText("Pausar la copia");
  settings.quick = false;
  await pauseAll(page).click();
  // Vale en cuanto se ve en el estado, aunque aún se esté guardando.
  await expect(page.getByText("Copia en pausa")).toBeVisible();
  await expect(notes(page)).toHaveText(PAUSED);
  await expect(pauseAll(page)).toHaveText("Reanudar la copia");
  await expect(pauseAll(page)).toBeFocused();
  await settings.finish();
  await fits(page);
  await photo(page, "pausa-general");
  await account(page, "Seguidora 1").click();
  await expect(account(page, "Seguidora 1")).toContainText("En pausa");
  await expect(side(page)).toContainText("En pausa: no copia operaciones nuevas. Es la pausa general: la suya no está puesta.");
  await expect(toggle(page)).toHaveAttribute("aria-checked", "true");
  await fits(page);
  await photo(page, "pausa-general-seguidora");
  // Reanudar no vale hasta que está guardado: mientras, sigue en pausa y no se puede pulsar otra vez.
  await calm(page);
  await pauseAll(page).click();
  await expect(pauseAll(page)).toHaveText("Reanudando…");
  await expect(pauseAll(page)).toBeDisabled();
  await pauseAll(page).click({ force: true });
  await expect(page.getByText("Copia en pausa")).toBeVisible();
  await photo(page, "pausa-reanudando");
  await settings.finish();
  await expect(page.getByText("Copia en marcha")).toBeVisible();
  await expect(notes(page)).toHaveText(RESUMED);
  await expect(pauseAll(page)).toHaveText("Pausar la copia");
  await photo(page, "pausa-reanudada");
  const pause = { type: "request", id: expect.any(String), action: "pause", account: null };
  expect(settings.asked).toEqual([{ ...pause, paused: true }, { ...pause, paused: false }]);
  // Si otra pestaña la vuelve a poner, lo que se dijo ya no vale. Y al rato se quita solo.
  fake.push({ paused: true });
  await expect(notes(page)).toHaveText(PAUSED);
});

test("una pausa que no se puede guardar vale igual, y se dice", async ({ page, office: { settings } }) => {
  await open(page);
  const reason = "config.toml es de solo lectura.";
  settings.problem = reason;
  await pauseAll(page).click();
  await expect(page.getByText("Copia en pausa")).toBeVisible();
  await expect(notes(page)).toContainText(PAUSED);
  await expect(notes(page)).toContainText(unsaved("El copiado", "al principio", reason));
  await fits(page);
  await photo(page, "pausa-sin-guardar");
  // Ya leído, queda lo que sigue siendo verdad, también en las demás pantallas.
  await notes(page).getByRole("button", { name: "Entendido" }).click();
  await expect(notes(page)).not.toContainText("Motivo:");
  await expect(notes(page)).toContainText("Las pausas de ahora no son las de config.toml: al reiniciar cambiarían.");
  await page.getByRole("link", { name: "Ajustes" }).click();
  await expect(notes(page)).toContainText("al reiniciar cambiarían");
  await calm(page);
  // Pedirla otra vez la guarda, sin dejar de estar en pausa.
  settings.problem = null;
  await notes(page).getByRole("button", { name: "Guardar la pausa" }).click();
  await expect(notes(page)).toHaveText(`${PAUSED}La pausa está guardada en config.toml.`);
  expect(settings.asked.map((a) => a.paused)).toEqual([true, true]);
});

test("una pausa sin guardar se sigue diciendo si se corta o el coordinador no admite al panel", async ({ page, office: { settings, fake } }) => {
  await open(page);
  settings.problem = EDITED;
  await pauseAll(page).click();
  await expect(notes(page)).toContainText(unsaved("El copiado", "al principio", EDITED));
  await fake.stop();
  await expect(alert(page)).toContainText("Sin conexión con el coordinador.");
  await expect(notes(page)).toContainText(LOST);
  await expect(notes(page).getByRole("button")).toHaveCount(0);
  await fits(page);
  await photo(page, "pausa-sin-guardar-y-corte");
  fake.refusal = "la clave local no coincide";
  await fake.listen();
  await expect(alert(page)).toContainText("reinicia el coordinador y el panel.");
  await expect(notes(page)).toContainText(LOST);
});

test("la pausa de una cuenta que no se puede guardar se dice arriba, entera, y se puede guardar después", async ({ page, office: { settings } }) => {
  await open(page);
  await account(page, "Seguidora 2").click();
  settings.problem = "config.toml es de solo lectura.";
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
  await expect(notes(page)).toHaveText(`${unsaved("Seguidora 2", "debajo de su cuenta", settings.problem)} Entendido`);
  await fits(page);
  await photo(page, "pausa-una-cuenta-sin-guardar");
  await calm(page);
  settings.problem = null;
  await side(page).getByRole("button", { name: "Guardar su pausa" }).click();
  await expect(side(page)).toContainText("La pausa está guardada en config.toml.");
  await expect(notes(page)).toHaveText("");
  await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
});

test("reanudar una cuenta sin poder no esconde que la pausa general está sin guardar", async ({ page, office: { settings, fake } }) => {
  const state = scene();
  state.accounts[2].paused = true; // en config.toml
  fake.push(state);
  await open(page);
  await account(page, "Seguidora 2").click();
  settings.problem = EDITED;
  await pauseAll(page).click();
  await expect(notes(page)).toContainText(unsaved("El copiado", "al principio", EDITED));
  await notes(page).getByRole("button", { name: "Entendido" }).click();
  await expect(notes(page)).toContainText(LOSES);
  await toggle(page).click();
  // Se pide reiniciar: al lado tiene que verse lo que se perdería.
  await expect(notes(page)).toContainText(`${EDITED} Seguidora 2 sigue en pausa.`);
  await expect(notes(page)).toContainText(LOSES);
  await expect(notes(page).getByRole("button", { name: "Guardar la pausa" })).toBeEnabled();
  await fits(page);
  await photo(page, "pausa-general-sin-guardar-y-reanudar-rechazado");
  // Tampoco lo esconde la de la general, si hay otra que también puede estar sin guardar.
  await notes(page).getByRole("button", { name: "Guardar la pausa" }).click();
  await expect(notes(page)).toContainText(unsaved("El copiado", "al principio", EDITED));
  await expect(notes(page)).toContainText(LOSES);
  settings.problem = null;
  await notes(page).getByRole("button", { name: "Guardar la pausa" }).click();
  await expect(notes(page)).toContainText("La pausa está guardada en config.toml.");
  await expect(notes(page)).not.toContainText(LOSES);
});

test("con la general y la suya sin guardar, se guarda cada una", async ({ page, office: { settings, fake } }) => {
  await open(page);
  await account(page, "Seguidora 2").click();
  settings.problem = "config.toml es de solo lectura.";
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
  await pauseAll(page).click();
  await expect(page.getByText("Copia en pausa")).toBeVisible();
  await calm(page);
  settings.problem = null;
  // Un lotaje guardado no guarda ninguna pausa.
  await factor(page).fill("0,3");
  await factor(page).press("Enter");
  await expect(factor(page)).toHaveValue("0,30");
  expect(fake.state.pause_unsaved).toBe(true);
  await side(page).getByRole("button", { name: "Guardar su pausa" }).click();
  await expect(side(page)).toContainText("La pausa está guardada en config.toml.");
  expect(fake.state.pause_unsaved).toBe(true); // falta la general
  await expect(notes(page)).toContainText("no se ha guardado");
  await expect(notes(page)).toContainText(LOSES);
  await notes(page).getByRole("button", { name: "Entendido" }).click();
  await expect(notes(page)).toContainText(LOSES);
  await notes(page).getByRole("button", { name: "Guardar la pausa" }).click();
  await expect(notes(page)).toHaveText(`${PAUSED}La pausa está guardada en config.toml.`);
  expect(fake.state.pause_unsaved).toBe(false);
});

test("lo que se dice al reanudar no contradice lo que pasa después", async ({ page, office: { fake } }) => {
  const state = scene();
  Object.assign(state.accounts[2], { paused: true, up: false, down_since: state.at - 60_000 });
  fake.push(state);
  await open(page);
  await account(page, "Seguidora 2").click();
  await toggle(page).click();
  await expect(side(page).locator(".tk > .msg").first()).toHaveText("Su pausa se ha quitado.");
  await expect(side(page)).toContainText("Volverá a copiar cuando se conecte.");
  const up = structuredClone(fake.state.accounts);
  Object.assign(up[2], { up: true, down_since: null });
  fake.push({ accounts: up });
  await expect(side(page)).toContainText("Copia lo que abras a partir de ahora.");
  await pauseAll(page).click();
  await expect(side(page)).toContainText("Su pausa se ha quitado, pero está puesta la general: aún no copia.");
  await expect(side(page)).not.toContainText("Copia lo que abras");
});

test("al volver de un corte ya no pide reiniciar, y lo escrito sigue ahí", async ({ page, office: { fake, settings } }) => {
  const state = scene();
  state.paused = true;
  fake.push(state);
  settings.problem = EDITED;
  await open(page);
  await account(page, "Seguidora 2").click();
  await pauseAll(page).click();
  await expect(notes(page)).toContainText(EDITED);
  await factor(page).fill("0,3");
  await factor(page).press("Enter");
  await expect(lotNote(page)).toContainText(EDITED);
  await fake.stop();
  await expect(pauseAll(page)).toBeDisabled();
  await fake.listen();
  await expect(pauseAll(page)).toBeEnabled();
  await expect(notes(page)).toHaveText(PAUSED);
  await expect(lotNote(page)).toHaveText("Sin guardar todavía. Descartar");
  await expect(factor(page)).toHaveValue("0,3");
});

test("un doble clic en Pausar, o Intro pulsado, no la quita", async ({ page, office: { settings } }) => {
  await open(page);
  await pauseAll(page).dblclick();
  await expect(page.getByText("Copia en pausa")).toBeVisible();
  await calm(page);
  expect(settings.asked).toHaveLength(1);
  await pauseAll(page).focus();
  await page.keyboard.down("Enter");
  for (let i = 0; i < 12; i++) { await page.keyboard.down("Enter"); await page.waitForTimeout(100); }
  await expect(page.getByText("Copia en marcha")).toBeVisible();
  expect(settings.asked).toHaveLength(2);
});

test("un clic de más en Pausar no se come el siguiente", async ({ page, office: { settings } }) => {
  await open(page);
  // Los tres en la página, para que no dependan de lo que tarde la prueba.
  await pauseAll(page).evaluate(async (button: HTMLElement) => {
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    button.click();
    await wait(400);
    button.click();
    while (button.ariaDisabled !== "false") await wait(10);
    button.click();
  });
  await expect(page.getByText("Copia en marcha")).toBeVisible();
  expect(settings.asked).toHaveLength(2);
});

test("reanudar con config.toml cambiado: sigue en pausa y pide reiniciar", async ({ page, office }) => {
  office.show({ ...scene(), paused: true });
  office.settings.problem = EDITED;
  await open(page);
  await pauseAll(page).click();
  await expect(notes(page)).toContainText(`${EDITED} El copiado sigue en pausa.`);
  await expect(page.getByText("Copia en pausa")).toBeVisible();
  await expect(pauseAll(page)).toHaveText("Reanudar la copia");
  await fits(page);
  await photo(page, "pausa-reanudar-rechazado");
  // Deja de decirlo cuando ya no es verdad.
  office.fake.push({ paused: false });
  await expect(notes(page)).not.toContainText("sigue en pausa");
});

test("pausar una cuenta", async ({ page, office: { settings, fake } }) => {
  await open(page);
  await account(page, "Seguidora 2").click();
  await expect(toggle(page)).toHaveAccessibleName("Copiar en Seguidora 2");
  await expect(toggle(page)).toHaveAttribute("aria-checked", "true");
  settings.quick = false;
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
  await expect(side(page)).toContainText("En pausa: no copia operaciones nuevas. Su copia abierta sigue a la maestra, también al cerrar.");
  await expect(account(page, "Seguidora 2")).toContainText("En pausa");
  await expect(account(page, "Seguidora 1")).not.toContainText("En pausa");
  await expect(page.getByText("Copia en marcha, menos en Seguidora 2")).toBeVisible();
  await settings.finish();
  await fits(page);
  await photo(page, "pausa-una-cuenta");
  await calm(page);
  await toggle(page).press("Space");
  await expect(side(page).locator(".tk > .msg").first()).toHaveText("Reanudando…");
  await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
  await expect(toggle(page)).toBeDisabled();
  await settings.finish();
  await expect(toggle(page)).toHaveAttribute("aria-checked", "true");
  await expect(side(page)).toContainText("Copia lo que abras a partir de ahora. Lo abierto en pausa, o justo al reanudar, no.");
  const pause = { type: "request", id: expect.any(String), action: "pause", account: "2002" };
  expect(settings.asked).toEqual([{ ...pause, paused: true }, { ...pause, paused: false }]);
  // Con la general puesta, quitar la suya no la hace copiar.
  const state = structuredClone(fake.state);
  state.paused = state.accounts[2].paused = true;
  fake.push(state);
  await expect(side(page)).toContainText("Están puestas la pausa general y la suya.");
  await calm(page);
  await toggle(page).click();
  await settings.finish();
  await expect(side(page)).toContainText("Su pausa se ha quitado, pero está puesta la general: aún no copia.");
});

test("si no se sabe si se pausó, se dice, y manda lo que muestra el estado", async ({ page, office: { settings, fake }, local }) => {
  local.expected = /50[34]/;
  await open(page);
  fake.answer = () => null; // ni contesta ni lo hace
  await pauseAll(page).click();
  await expect(pauseAll(page)).toHaveText("Pausando…");
  await expect(notes(page)).toContainText("El coordinador no ha respondido. No se sabe si lo ha hecho.", { timeout: 8000 });
  await expect(page.getByText("Copia en marcha")).toBeVisible();
  await expect(pauseAll(page)).toHaveText("Pausar la copia");
  await expect(pauseAll(page)).toBeEnabled();
  await photo(page, "pausa-no-se-sabe");
  // Sí lo hizo: ya no hay duda.
  fake.push({ paused: true });
  await expect(notes(page)).toHaveText(PAUSED);
  expect(settings.asked).toEqual([]);
});

test("si no se sabe si se guardó el lotaje, no se dice que sigue sin guardar", async ({ page, office: { fake }, local }) => {
  local.expected = /50[34]/;
  await open(page);
  await account(page, "Seguidora 2").click();
  fake.answer = () => null;
  await factor(page).fill("0,3");
  await save(page).click();
  await expect(lotNote(page)).toHaveText("El coordinador no ha respondido. No se sabe si lo ha hecho. Ahora es × 0,50. Descartar", { timeout: 8000 });
  await expect(factor(page)).toHaveValue("0,3");
});

test("sin coordinador no se puede pausar ni cambiar el lotaje, y se ve", async ({ page, office: { settings, fake } }) => {
  await open(page);
  await account(page, "Seguidora 2").click();
  await factor(page).fill("0,3");
  await fake.stop();
  await expect(pauseAll(page)).toBeDisabled();
  await expect(toggle(page)).toBeDisabled();
  await expect(save(page)).toBeDisabled();
  await pauseAll(page).click({ force: true });
  await toggle(page).click({ force: true });
  await factor(page).press("Enter");
  await fits(page);
  await photo(page, "lotaje-sin-coordinador");
  await fake.listen();
  await expect(pauseAll(page)).toBeEnabled();
  await expect(factor(page)).toHaveValue("0,3");
  expect(settings.asked).toEqual([]);
});

test("lotaje con ejemplo: 0,10 × 0,50 → 0,05", async ({ page, office: { settings } }) => {
  await open(page);
  await account(page, "Seguidora 2").click();
  await expect(mode(page)).toHaveValue("multiplier");
  await expect(factor(page)).toHaveValue("0,50");
  await expect(side(page)).toContainText("Si abres 0,10 en la maestra, aquí se abrirán 0,05.");
  await expect(save(page)).toHaveCount(0);
  await fits(page);
  await photo(page, "lotaje");
  // Mientras se escribe se ve lo que pasaría, y no se envía nada: ni al salir del campo.
  await factor(page).fill("0,79");
  await expect(side(page)).toContainText("Con este lotaje, si abres 0,10 en la maestra, aquí se abrirán 0,07.");
  await expect(lotNote(page)).toHaveText("Sin guardar todavía. Descartar");
  await factor(page).blur();
  await fits(page);
  await photo(page, "lotaje-sin-guardar");
  expect(settings.asked).toEqual([]);
  // El valor nuevo se ve cuando llega en el estado.
  settings.quick = false;
  await save(page).dblclick();
  await expect(lotNote(page)).toHaveText("Guardando…");
  await expect(factor(page)).toHaveValue("0,50");
  await expect(factor(page)).toHaveAttribute("readonly");
  await expect(side(page)).toContainText("Si abres 0,10 en la maestra, aquí se abrirán 0,05.");
  await photo(page, "lotaje-guardando");
  await settings.finish();
  await expect(factor(page)).toHaveValue("0,79");
  await expect(lotNote(page)).toHaveText("Guardado. Vale para las siguientes operaciones; las abiertas no cambian.");
  await expect(account(page, "Seguidora 2")).toContainText("lote × 0,79");
  await photo(page, "lotaje-guardado");
  expect(settings.asked).toEqual([{ type: "request", id: expect.any(String), action: "lot", account: "2002", mode: "multiplier", factor: 0.79 }]);
  // Los otros dos modos, sin factor. Y de vuelta a un factor.
  settings.quick = true;
  await mode(page).selectOption("proportional");
  await expect(factor(page)).toHaveCount(0);
  await expect(side(page)).toContainText("Con este lotaje, si abres 0,10 en la maestra, aquí se abrirán 0,09.");
  await save(page).click();
  await expect(account(page, "Seguidora 2")).toContainText("proporcional al saldo");
  await mode(page).selectOption("same");
  await save(page).click();
  await expect(account(page, "Seguidora 2")).toContainText("mismo lote");
  await mode(page).selectOption("multiplier");
  await expect(factor(page)).toHaveValue("1,00");
  await factor(page).fill("0.125");
  await factor(page).press("Enter");
  await expect(factor(page)).toHaveValue("0,125"); // sin redondear a dos decimales
  expect(settings.asked.slice(1).map(({ mode, factor }) => [mode, factor])).toEqual([["proportional", undefined], ["same", undefined], ["multiplier", 0.125]]);
});

test("el ejemplo respeta el mínimo", async ({ page }) => {
  await open(page);
  await account(page, "Seguidora 2").click();
  // El copiador no sube al mínimo: no copia.
  await factor(page).fill("0,09");
  await expect(side(page)).toContainText("Con este lotaje, si abres 0,10 en la maestra, aquí no se copiará: saldrían menos de 0,01, el mínimo habitual.");
  await expect(side(page).locator(".lot .wa")).toHaveCount(1);
  await fits(page);
  await photo(page, "lotaje-bajo-el-minimo");
  await factor(page).fill("0,1");
  await expect(side(page)).toContainText("aquí se abrirán 0,01.");
});

test("un factor no válido se explica y vuelve al anterior", async ({ page, office: { settings } }) => {
  await open(page);
  await account(page, "Seguidora 2").click();
  for (const text of ["hola", "0", "", "-1", "100,5", "0,000000001"]) {
    await factor(page).fill(text);
    await factor(page).press("Enter");
    await expect(lotNote(page)).toHaveText(`${INVALID} Vuelve a 0,50.`);
    await expect(lotNote(page)).toHaveClass(/bad/);
    await expect(factor(page)).toHaveValue("0,50");
  }
  await fits(page);
  await photo(page, "lotaje-factor-no-valido");
  await factor(page).fill("0,3");
  await expect(lotNote(page)).toHaveText("Sin guardar todavía. Descartar");
  await factor(page).press("Escape");
  await expect(factor(page)).toHaveValue("0,50");
  await expect(lotNote(page)).toHaveText("");
  expect(settings.asked).toEqual([]);
});

test("si el lotaje cambia en otra pestaña mientras se edita, se avisa", async ({ page, office: { settings } }) => {
  const other = await page.context().newPage();
  for (const p of [page, other]) {
    await open(p);
    await account(p, "Seguidora 2").click();
  }
  await factor(page).fill("0,3");
  await factor(other).fill("2");
  await factor(other).press("Enter");
  await expect(factor(other)).toHaveValue("2,00");
  await expect(lotNote(page)).toHaveText("El lotaje ha cambiado mientras lo editabas: ahora es × 2,00. Lo tuyo sigue sin guardar. Descartar");
  await expect(factor(page)).toHaveValue("0,3");
  await fits(page);
  await photo(page, "lotaje-cambiado-en-otra-pestana");
  await lotNote(page).getByRole("button", { name: "Descartar" }).click();
  await expect(factor(page)).toHaveValue("2,00");
  expect(settings.asked).toHaveLength(1);
  await other.close();
});

test("si el archivo se cambió a mano, el lotaje no cambia y se dice", async ({ page, office: { settings } }) => {
  await open(page);
  await account(page, "Seguidora 2").click();
  settings.problem = EDITED;
  await factor(page).fill("0,3");
  await save(page).click();
  // Lo escrito no se pierde, y se ve cuál es el que vale.
  await expect(lotNote(page)).toHaveText(`${EDITED} No se ha cambiado nada. Ahora es × 0,50. Lo tuyo sigue sin guardar. Descartar`);
  await expect(factor(page)).toHaveValue("0,3");
  await expect(account(page, "Seguidora 2")).toContainText("lote × 0,50");
  await fits(page);
  await photo(page, "lotaje-archivo-cambiado");
  await lotNote(page).getByRole("button", { name: "Descartar" }).click();
  await expect(factor(page)).toHaveValue("0,50");
  await expect(lotNote(page)).toHaveText("");
  await factor(page).fill("0,3");
  await save(page).click();
  await expect(lotNote(page)).toContainText(EDITED);
  // Sigue ahí al volver de otra cuenta.
  await account(page, "Seguidora 1").click();
  await expect(lotNote(page)).toHaveText("");
  await account(page, "Seguidora 2").click();
  await expect(lotNote(page)).toHaveText(`${EDITED} No se ha cambiado nada.`);
});
