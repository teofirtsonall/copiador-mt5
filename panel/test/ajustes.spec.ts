import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";

import { expect, photo, test } from "./e2e";
import { EDITED } from "./fake-settings";
import { scene } from "./scenes";

const box = (page: Page, name: string) => page.getByRole("region", { name });
const account = (page: Page, name: string) => box(page, "Conexiones").getByRole("row", { name });
const symbol = (page: Page, name: string) => box(page, "Símbolos que se copian").getByRole("row", { name });
const deviation = (page: Page, name: string) => symbol(page, name).getByRole("textbox", { name: "Diferencia máxima" });
const alias = (page: Page, name: string, account: string) => symbol(page, name).getByRole("textbox", { name: `Nombre en ${account}` });
const save = (page: Page, name: string) => symbol(page, name).getByRole("button", { name: "Guardar" });
const note = (page: Page, name: string) => symbol(page, name).locator(".msg");
const adding = (page: Page) => page.getByRole("form", { name: "Añadir un símbolo" });
const NAME = "Nombre en la maestra";
const SAVED = "Guardado. Vale para las siguientes operaciones; las abiertas no cambian.";
const WRONG = "La diferencia máxima debe ser un número mayor que 0 y como mucho 1.000.000.";
const alert = (page: Page) => page.locator("p[role=alert]");

async function open(page: Page): Promise<void> {
  await page.goto("/ajustes");
  await expect(account(page, "Maestra")).toBeVisible();
}

/** Nada se sale de su sitio. Hacia abajo solo puede desplazarse la pantalla entera, si hay muchas cuentas. */
async function fits(page: Page, down = false): Promise<void> {
  const over = await page.evaluate((down) => [document.documentElement, ...document.querySelectorAll(".cols, .box")]
    .filter((e) => (e.scrollHeight > e.clientHeight && !(down && e.matches(".cols"))) || e.scrollWidth > e.clientWidth).map((e) => e.className || e.tagName), down);
  expect(over).toEqual([]);
}

test("cabe, y nada parece un mando apagado", async ({ page }) => {
  await open(page);
  await fits(page);
  await expect(page.getByRole("link")).toHaveText(["Operar", "Historial", "Asistente", "Ajustes"]);
  await expect(page.getByRole("link", { name: "Ajustes" })).toHaveAttribute("aria-current", "page");
  await expect(page.locator("main :disabled, main [aria-disabled=true]")).toHaveCount(0);
  await expect(box(page, "Símbolos que se copian")).toContainText("Los cambios valen para las siguientes operaciones, sin reiniciar nada; las abiertas no cambian.");
  await photo(page, "ajustes");
});

test("muestra número, estado y saldo", async ({ page, office }) => {
  await open(page);
  await expect(box(page, "Conexiones").getByRole("row")).toHaveText([
    "CuentaNúmeroSeñalSaldo, USD", "Maestra1001Conectada1.022,10", "Seguidora 12001Conectada1.018,40", "Seguidora 22002Conectada1.009,75",
  ]);
  const state = scene();
  // Sin recuperar su historial sigue conectada.
  Object.assign(state.accounts[1], { recovered: false, trade_problem: "el trading algorítmico está desactivado" });
  Object.assign(state.accounts[2], { up: false, down_since: new Date(2026, 11, 24, 10, 58).getTime() });
  office.show(state);
  await expect(account(page, "Seguidora 1")).toHaveText("Seguidora 12001ConectadaNo puede operar: el trading algorítmico está desactivado.1.018,40");
  await expect(account(page, "Seguidora 2")).toHaveText("Seguidora 22002Sin conexión desde las 10:581.009,75");
  await expect(account(page, "Seguidora 2").locator("td").last()).toHaveClass(/old/);
  await fits(page);
  await photo(page, "ajustes-seguidora-desconectada");
  // La maestra no necesita permiso para que se copie; y de una cuenta que aún no ha hablado no se inventa nada.
  Object.assign(state.accounts[0], { trade_problem: "falta la autorización" });
  Object.assign(state.accounts[2], { down_since: null, balance: null });
  office.show(state);
  await expect(account(page, "Seguidora 2")).toHaveText("Seguidora 22002Sin conexión–");
  await expect(account(page, "Maestra")).toHaveText("Maestra1001Conectada1.022,10");
});

test("un símbolo que falta en una cuenta lo dice", async ({ page, office }) => {
  const state = scene();
  const [gold] = state.symbols;
  await open(page);
  await expect(symbol(page, "GOLD")).toHaveText("GOLD");
  await expect(deviation(page, "GOLD")).toHaveValue("0,50");
  state.symbols = [
    { ...gold, name: "EURUSD", max_deviation: 0.00025, digits: null, aliases: { "2001": "EURUSD.a", "2002": "EURUSD.b" }, missing_in: ["2002"] },
    { ...gold, missing_in: ["2001", "2002"] },
    { ...gold, name: "US500", max_deviation: 1234.5, missing_in: ["1001"] },
    { ...gold, name: "XAGUSD", configured: false, max_deviation: null }, // abierto a mano: no se copia
  ];
  office.show(state);
  await expect(box(page, "Símbolos que se copian").locator("tbody tr")).toHaveCount(3);
  await expect(deviation(page, "EURUSD")).toHaveValue("0,00025");
  await expect(symbol(page, "EURUSD")).toContainText("Falta EURUSD.b en Seguidora 2: ahí no se copia.");
  await expect(alias(page, "EURUSD", "Seguidora 1")).toHaveValue("EURUSD.a");
  await expect(alias(page, "EURUSD", "Seguidora 2")).toHaveValue("EURUSD.b");
  await expect(symbol(page, "GOLD")).toContainText("Falta en Seguidora 1 y Seguidora 2: ahí no se copia.");
  // En la maestra manda el nombre de la lista: no hay otro que escribir.
  await expect(symbol(page, "US500")).toHaveText("US500Falta en Maestra: no se copia.");
  await expect(deviation(page, "US500")).toHaveValue("1.234,50");
  await expect(symbol(page, "GOLD").locator(".wa")).toHaveCount(1);
  await fits(page, true);
  await photo(page, "ajustes-simbolo-que-falta");
});

test("reglas fijas", async ({ page }) => {
  await open(page);
  const rules = box(page, "Reglas fijas");
  await expect(rules.locator("dt")).toHaveText(["Una operación por seguidora", "El SL y el TP se mueven en la maestra", "Cuentas reales, solo con doble permiso"]);
  await expect(rules).toContainText("Mientras una seguidora tenga algo abierto, lo que abras en la maestra no se copia en ella, ni entonces ni después.");
  await expect(rules).toContainText("Cada una se autoriza en config.toml y en su MT5. Sin los dos, no se conecta.");
  // Lo que dice la pantalla es lo que hace el copiador.
  expect(readFileSync("../core/src/link.rs", "utf8")).toContain("const DOWN_MS: u64 = 3_000;");
  await expect(box(page, "Conexiones")).toContainText("Si una cuenta pasa 3 segundos sin dar señal, o pierde la conexión con su bróker, se considera desconectada.");
});

test("10 seguidoras y nombres largos: se desplaza sin romperse", async ({ page, office }) => {
  const state = scene();
  for (let i = 3; i <= 10; i++) state.accounts.push({ ...state.accounts[1], account: `20${String(i).padStart(2, "0")}`, name: `Seguidora ${i}` });
  state.accounts[1].name = "La cuenta del bróker nuevo que estoy probando este mes";
  state.accounts[3].balance = 123456789.12;
  Object.assign(state.accounts[4], { trade_problem: "falta la autorización en los parámetros del EA" });
  state.symbols[0].missing_in = state.accounts.slice(1).map((a) => a.account);
  office.show(state);
  await open(page);
  await fits(page, true);
  await photo(page, "ajustes-10-seguidoras");
  await expect(symbol(page, "GOLD")).not.toBeInViewport();
  await page.locator(".cols").hover();
  await page.mouse.wheel(0, 2000);
  await expect(symbol(page, "GOLD")).toBeInViewport({ ratio: 1 });
  await photo(page, "ajustes-10-seguidoras-abajo", false);
});

test("sin coordinador: aviso, y lo último atenuado", async ({ page, office }) => {
  await open(page);
  await office.fake.stop();
  await expect(alert(page)).toContainText("Sin conexión con el coordinador. Las cifras son las últimas que llegaron.");
  await expect(account(page, "Maestra")).toContainText("1.022,10");
  const table = box(page, "Conexiones");
  await expect(table).toHaveCSS("opacity", "0.45");
  await fits(page);
  await photo(page, "ajustes-sin-coordinador");
  await page.reload();
  await expect(alert(page)).toHaveText("Sin conexión con el coordinador. Si está cerrado, ábrelo: el panel se conecta solo.");
  await expect(page.locator("main")).toHaveText("");
  await photo(page, "ajustes-sin-coordinador-desde-el-principio");
  await office.fake.listen();
  await expect(table).toHaveCSS("opacity", "1");
  await expect(alert(page)).toHaveCount(0);
});

// --- Cambiar los símbolos ---

test("cambia la diferencia máxima", async ({ page, office: { settings, fake } }) => {
  const state = scene();
  Object.assign(state.symbols[0], { aliases: { "2002": "XAUUSD" } });
  fake.push(state);
  await open(page);
  await expect(save(page, "GOLD")).toHaveCount(0);
  await deviation(page, "GOLD").fill("0,3");
  await expect(note(page, "GOLD")).toHaveText("Sin guardar todavía. Descartar");
  await deviation(page, "GOLD").blur();
  await photo(page, "simbolo-sin-guardar");
  settings.quick = false;
  await save(page, "GOLD").dblclick();
  await expect(note(page, "GOLD")).toHaveText("Guardando…");
  await expect(deviation(page, "GOLD")).toHaveValue("0,50");
  await expect(deviation(page, "GOLD")).toHaveAttribute("readonly");
  await settings.finish();
  await expect(deviation(page, "GOLD")).toHaveValue("0,30");
  await expect(note(page, "GOLD")).toHaveText(SAVED);
  await fits(page);
  await photo(page, "simbolo-guardado");
  // Sus otros nombres viajan siempre: lo que no va, se borra.
  expect(settings.asked).toEqual([{ type: "request", id: expect.any(String), action: "symbol", name: "GOLD", max_deviation: 0.3, aliases: { "2002": "XAUUSD" } }]);
  // Lo que no vale se explica y vuelve al anterior. Un punto que puede ser de miles o decimal no se adivina.
  for (const [text, error] of [["0", WRONG], ["", WRONG], ["hola", WRONG], ["2000000", WRONG], ["1.500", "«1.500» puede leerse de dos formas. Escribe 1,50 o 1500."]]) {
    await deviation(page, "GOLD").fill(text);
    await deviation(page, "GOLD").press("Enter");
    await expect(note(page, "GOLD")).toHaveText(`${error} Vuelve a 0,30.`);
    await expect(deviation(page, "GOLD")).toHaveValue("0,30");
  }
  await photo(page, "simbolo-diferencia-no-valida");
  // Un cero delante no puede ser de miles.
  settings.quick = true;
  await deviation(page, "GOLD").fill("0.250");
  await deviation(page, "GOLD").press("Enter");
  await expect(deviation(page, "GOLD")).toHaveValue("0,25");
  expect(settings.asked).toHaveLength(2);
});

test("añadir un símbolo sin diferencia no se puede", async ({ page, office: { settings } }) => {
  await open(page);
  const [name, difference] = [adding(page).getByRole("textbox", { name: NAME }), adding(page).getByRole("textbox", { name: "Diferencia máxima" })];
  const add = adding(page).getByRole("button", { name: "Añadir" });
  await add.click();
  await expect(adding(page).locator(".msg")).toHaveText("Escribe el nombre del símbolo, como sale en el MT5 de la maestra.");
  await name.fill("EURUSD");
  await add.click();
  await expect(adding(page).locator(".msg")).toHaveText("Escribe también su diferencia máxima, en su propio precio: 0,50 sirve para el oro, pero en EURUSD sería no tener límite.");
  await expect(difference).toBeFocused();
  await photo(page, "simbolo-sin-diferencia");
  // Uno que ya está perdería sus otros nombres.
  await name.fill("GOLD");
  await difference.fill("0,4");
  await difference.press("Enter");
  await expect(adding(page).locator(".msg")).toHaveText("GOLD ya está en la lista. Cámbialo en su fila.");
  expect(settings.asked).toEqual([]);
  await name.fill("EURUSD");
  await difference.fill("0,00025");
  settings.quick = false;
  await add.dblclick();
  await expect(adding(page).locator(".msg")).toHaveText("Guardando…");
  await expect(symbol(page, "EURUSD")).toHaveCount(0);
  await settings.finish();
  await expect(deviation(page, "EURUSD")).toHaveValue("0,00025");
  await expect(name).toHaveValue("");
  await expect(adding(page).locator(".msg")).toHaveText("EURUSD añadido. Vale para las siguientes operaciones.");
  expect(settings.asked).toHaveLength(1);
  await fits(page);
  await photo(page, "simbolo-anadido");
});

test("conserva mayúsculas y minúsculas: XAUUSD.a", async ({ page, office: { settings } }) => {
  await open(page);
  await adding(page).getByRole("textbox", { name: NAME }).fill(" XAUUSD.a ");
  await adding(page).getByRole("textbox", { name: "Diferencia máxima" }).fill("0,5");
  await adding(page).getByRole("button", { name: "Añadir" }).click();
  await expect(symbol(page, "XAUUSD.a").locator("b")).toHaveText("XAUUSD.a");
  expect(settings.asked).toEqual([{ type: "request", id: expect.any(String), action: "symbol", name: "XAUUSD.a", max_deviation: 0.5, aliases: {} }]);
});

test("si falta en una cuenta, pide su nombre allí", async ({ page, office }) => {
  const { settings } = office;
  settings.has = (account, name) => account !== "2002" || name === "Gold.b";
  const state = scene();
  Object.assign(state.symbols[0], { aliases: { "2001": "XAUUSD" }, missing_in: ["2002"] });
  office.show(state);
  await open(page);
  await expect(symbol(page, "GOLD")).toContainText("Falta en Seguidora 2: ahí no se copia.");
  await expect(alias(page, "GOLD", "Seguidora 2")).toHaveValue("");
  await photo(page, "simbolo-pide-nombre");
  // Un nombre que tampoco existe se guarda, y sigue faltando.
  await alias(page, "GOLD", "Seguidora 2").fill("gold.b");
  await alias(page, "GOLD", "Seguidora 2").press("Enter");
  await expect(note(page, "GOLD")).toHaveText(SAVED);
  await expect(symbol(page, "GOLD")).toContainText("Comprobando si está en Seguidora 2…");
  await expect(symbol(page, "GOLD")).toContainText("Falta gold.b en Seguidora 2: ahí no se copia.", { timeout: 14_000 });
  await alias(page, "GOLD", "Seguidora 2").fill("Gold.b");
  await save(page, "GOLD").click();
  await expect(symbol(page, "GOLD").locator(".wa")).toHaveCount(0);
  await expect(alias(page, "GOLD", "Seguidora 2")).toHaveValue("Gold.b");
  // El de la otra cuenta no se pierde. Vaciarlo es llamarse igual.
  await alias(page, "GOLD", "Seguidora 1").fill("");
  await save(page, "GOLD").click();
  await expect(alias(page, "GOLD", "Seguidora 1")).toHaveCount(0);
  expect(settings.asked.map((a) => a.aliases)).toEqual([
    { "2001": "XAUUSD", "2002": "gold.b" }, { "2001": "XAUUSD", "2002": "Gold.b" }, { "2002": "Gold.b" },
  ]);
  expect(settings.asked.every((a) => a.max_deviation === 0.5)).toBe(true);
});

test("si no se sabe si se guardó, no se dice que sigue sin guardar", async ({ page, office: { fake }, local }) => {
  local.expected = /50[34]/;
  await open(page);
  fake.answer = () => null;
  await deviation(page, "GOLD").fill("0,3");
  await save(page, "GOLD").click();
  await expect(note(page, "GOLD")).toHaveText("El coordinador no ha respondido. No se sabe si lo ha hecho. Ahora la diferencia máxima es 0,50. Descartar", { timeout: 8000 });
  await expect(deviation(page, "GOLD")).toHaveValue("0,3");
});

test("si el archivo se cambió a mano, muestra el aviso", async ({ page, office: { settings } }) => {
  await open(page);
  settings.problem = EDITED;
  await deviation(page, "GOLD").fill("0,3");
  await save(page, "GOLD").click();
  // Lo escrito no se pierde, y se ve lo que vale.
  await expect(note(page, "GOLD")).toHaveText(`${EDITED} No se ha cambiado nada. Ahora la diferencia máxima es 0,50. Lo tuyo sigue sin guardar. Descartar`);
  await expect(deviation(page, "GOLD")).toHaveValue("0,3");
  await adding(page).getByRole("textbox", { name: NAME }).fill("EURUSD");
  await adding(page).getByRole("textbox", { name: "Diferencia máxima" }).fill("0,0002");
  await adding(page).getByRole("button", { name: "Añadir" }).click();
  await expect(adding(page).locator(".msg")).toHaveText(`${EDITED} No se ha cambiado nada.`);
  await expect(adding(page).getByRole("textbox", { name: NAME })).toHaveValue("EURUSD");
  await fits(page);
  await photo(page, "simbolo-archivo-cambiado");
  await note(page, "GOLD").getByRole("button", { name: "Descartar" }).click();
  await expect(deviation(page, "GOLD")).toHaveValue("0,50");
  await expect(note(page, "GOLD")).toHaveText("");
  // Una vez arreglado, basta con volver a guardar.
  await deviation(page, "GOLD").fill("0,3");
  await save(page, "GOLD").click();
  await expect(note(page, "GOLD")).toContainText(EDITED);
  settings.problem = null;
  await save(page, "GOLD").click();
  await expect(deviation(page, "GOLD")).toHaveValue("0,30");
  await expect(note(page, "GOLD")).toHaveText(SAVED);
});

test("con algo sin guardar, un clic en el resto de la fila no lo guarda", async ({ page, office: { settings, fake } }) => {
  const state = scene();
  state.symbols[0].aliases = { "2001": "XAUUSD" };
  fake.push(state);
  await open(page);
  await deviation(page, "GOLD").fill("0,3");
  // En ese punto, sin esperar a que el botón se aparte.
  for (const place of [symbol(page, "GOLD").locator("b"), alias(page, "GOLD", "Seguidora 1")]) await place.click({ force: true });
  await expect(alias(page, "GOLD", "Seguidora 1")).toBeFocused();
  await expect(note(page, "GOLD")).toHaveText("Sin guardar todavía. Descartar");
  await note(page, "GOLD").getByRole("button", { name: "Descartar" }).click();
  await expect(deviation(page, "GOLD")).toHaveValue("0,50");
  expect(settings.asked).toEqual([]);
});

test("si un símbolo cambia en otra pestaña mientras se edita, se avisa", async ({ page, office }) => {
  await open(page);
  await deviation(page, "GOLD").fill("0,3");
  const state = scene();
  Object.assign(state.symbols[0], { max_deviation: 0.4, aliases: { "2001": "XAUUSD" } });
  office.show(state);
  await expect(note(page, "GOLD")).toHaveText("Ha cambiado mientras lo editabas. Ahora la diferencia máxima es 0,40. Lo tuyo sigue sin guardar. Descartar");
  await photo(page, "simbolo-cambiado-en-otra-pestana");
  // Lo que no se ha tocado va como está ahora, no como estaba.
  await save(page, "GOLD").click();
  await expect(deviation(page, "GOLD")).toHaveValue("0,30");
  expect(office.settings.asked[0]).toMatchObject({ max_deviation: 0.3, aliases: { "2001": "XAUUSD" } });
});

test("sin coordinador no se cambia ningún símbolo", async ({ page, office: { settings, fake } }) => {
  await open(page);
  await deviation(page, "GOLD").fill("0,3");
  await fake.stop();
  await expect(save(page, "GOLD")).toBeDisabled();
  await expect(adding(page).getByRole("button", { name: "Añadir" })).toBeDisabled();
  await deviation(page, "GOLD").press("Enter");
  await save(page, "GOLD").click({ force: true });
  await adding(page).getByRole("button", { name: "Añadir" }).click({ force: true });
  await fake.listen();
  await expect(save(page, "GOLD")).toBeEnabled();
  expect(settings.asked).toEqual([]);
});
