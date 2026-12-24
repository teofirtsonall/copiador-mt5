import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";

import { expect, photo, test } from "./e2e";
import { scene } from "./scenes";

const box = (page: Page, name: string) => page.getByRole("region", { name });
const account = (page: Page, name: string) => box(page, "Conexiones").getByRole("row", { name });
const symbol = (page: Page, name: string) => box(page, "Símbolos que se copian").getByRole("row", { name });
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

test("cabe, y nada parece un mando", async ({ page }) => {
  await open(page);
  await fits(page);
  await expect(page.getByRole("link")).toHaveText(["Operar", "Historial", "Ajustes"]);
  await expect(page.getByRole("link", { name: "Ajustes" })).toHaveAttribute("aria-current", "page");
  await expect(page.locator("main").locator("button, input, select, [role=switch]")).toHaveCount(0);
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
  await expect(symbol(page, "GOLD")).toHaveText("GOLD0,50");
  state.symbols = [
    { ...gold, name: "EURUSD", max_deviation: 0.00025, digits: null, aliases: { "2001": "EURUSD.a", "2002": "EURUSD.b" }, missing_in: ["2002"] },
    { ...gold, missing_in: ["2001", "2002"] },
    { ...gold, name: "US500", max_deviation: 1234.5, missing_in: ["1001"] },
    { ...gold, name: "XAGUSD", configured: false, max_deviation: null }, // abierto a mano: no se copia
  ];
  office.show(state);
  await expect(box(page, "Símbolos que se copian").locator("tbody tr")).toHaveCount(3);
  await expect(symbol(page, "EURUSD")).toHaveText("EURUSD0,00025En Seguidora 1 es EURUSD.a.Falta EURUSD.b en Seguidora 2: ahí no se copia.");
  await expect(symbol(page, "GOLD")).toHaveText("GOLD0,50Falta en Seguidora 1 y Seguidora 2: ahí no se copia.");
  await expect(symbol(page, "US500")).toHaveText("US5001.234,50Falta en Maestra: no se copia.");
  await expect(symbol(page, "GOLD").locator(".wa")).toHaveCount(1);
  await fits(page);
  await photo(page, "ajustes-simbolo-que-falta");
});

test("reglas fijas", async ({ page }) => {
  await open(page);
  const rules = box(page, "Reglas fijas");
  await expect(rules.locator("dt")).toHaveText(["Una operación por seguidora", "El SL y el TP se mueven en la maestra", "Cuentas reales bloqueadas"]);
  await expect(rules).toContainText("Mientras una seguidora tenga algo abierto, lo que abras en la maestra no se copia en ella, ni entonces ni después.");
  await expect(rules).toContainText("Solo se conectan cuentas demo. Ningún ajuste lo cambia.");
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
