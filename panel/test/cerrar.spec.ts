import type { Page } from "@playwright/test";

import { expect, photo, test } from "./e2e";
import { account, fits, open, side, trade } from "./operar";
import { BUY, scene, SELL } from "./scenes";

const button = (page: Page) => side(page).locator(".cl");
const message = (page: Page) => side(page).locator(".tk > .msg").last();
const AGAIN = "Pulsa otra vez para cerrar";
/** Más que el doble clic. */
const pause = (page: Page) => page.waitForTimeout(600);

test("cerrar pide segundo clic, que caduca a los 4 s y no pasa a otro botón", async ({ page, office: { orders } }) => {
  await open(page);
  await button(page).click();
  await expect(button(page)).toHaveText(AGAIN);
  await fits(page);
  await photo(page, "cerrar-armado");
  await pause(page);
  // Otro botón empieza de cero: el de otra operación y el de una copia. Y al volver, el primero también.
  await trade(page, "Venta GOLD").click();
  await expect(button(page)).toHaveText("Cerrar en la maestra");
  await button(page).click();
  await expect(button(page)).toHaveText(AGAIN);
  await pause(page);
  await account(page, "Seguidora 1").click();
  await expect(button(page)).toHaveText("Cerrar esta copia");
  await account(page, "Maestra").click();
  await expect(button(page)).toHaveText("Cerrar en 3 cuentas");
  await button(page).click();
  await page.waitForTimeout(3500);
  await expect(button(page)).toHaveText(AGAIN);
  await expect(button(page)).toHaveText("Cerrar en 3 cuentas", { timeout: 1000 });
  // Caducado, el siguiente clic es otra vez el primero.
  await button(page).click();
  await expect(button(page)).toHaveText(AGAIN);
  expect(orders.asked).toEqual([]);
});

test("cerrar una que no se copió", async ({ page, office: { orders } }) => {
  await open(page);
  await trade(page, "Venta GOLD").click();
  await button(page).click();
  await pause(page);
  await button(page).click();
  await expect.poll(() => orders.asked).toMatchObject([{ action: "close", position: SELL.id }]);
  orders.outcome();
  orders.master();
  await expect(message(page)).toHaveText("Venta de GOLD: cerrada en la maestra.");
});

test("un doble clic, o Intro pulsado, no confirma", async ({ page, office: { orders } }) => {
  await open(page);
  await button(page).dblclick();
  await expect(button(page)).toHaveText(AGAIN);
  // Ni una ráfaga: cada clic vuelve a empezar la espera.
  for (let i = 0; i < 8; i++) { await button(page).click(); await page.waitForTimeout(120); }
  await expect(button(page)).toHaveText("Cerrar en 3 cuentas", { timeout: 6000 });
  await button(page).focus();
  await page.keyboard.down("Enter");
  await expect(button(page)).toHaveText(AGAIN);
  await pause(page);
  for (let i = 0; i < 5; i++) { await page.keyboard.down("Enter"); await page.waitForTimeout(150); }
  await expect(button(page)).toHaveText(AGAIN);
  expect(orders.asked).toEqual([]);
  // Soltar y volver a pulsar sí es otra vez.
  await page.keyboard.up("Enter");
  await page.keyboard.press("Enter");
  await expect.poll(() => orders.asked.length).toBe(1);
  await expect(button(page)).toBeFocused();
});

test("cerrar todo: se cuenta lo que enseña cada cuenta", async ({ page, office: { orders } }) => {
  await open(page);
  await button(page).click();
  await pause(page);
  await button(page).click();
  await expect(button(page)).toHaveText("Cerrando…");
  await expect(message(page)).toHaveText("Compra de GOLD: cerrada en 0 de 3 cuentas…");
  await photo(page, "cerrar-ocupado");
  await button(page).click({ force: true });
  orders.outcome();
  await pause(page);
  await expect(message(page)).toHaveText("Compra de GOLD: cerrada en 0 de 3 cuentas…");
  orders.master();
  // Ya se ve la otra operación, y se sigue diciendo cómo va esta.
  await expect(message(page)).toHaveText("Compra de GOLD: cerrada en 1 de 3 cuentas…");
  await expect(button(page)).toHaveText("Cerrar en la maestra");
  orders.copy("2001");
  await expect(message(page)).toHaveText("Compra de GOLD: cerrada en 2 de 3 cuentas…");
  orders.copy("2002");
  await expect(message(page)).toHaveText("Compra de GOLD: cerrada en 3 de 3 cuentas.");
  expect(orders.asked).toMatchObject([{ action: "close", position: BUY.id }]);
});

test("si la maestra no se pudo cerrar, se dice y no se cuenta nada", async ({ page, office: { orders } }) => {
  await open(page);
  await button(page).click();
  await pause(page);
  await button(page).click();
  await expect(button(page)).toHaveText("Cerrando…");
  orders.outcome("El bróker lo rechazó: el mercado está cerrado.");
  await expect(message(page)).toHaveText("El bróker lo rechazó: el mercado está cerrado.");
  await expect(button(page)).toHaveText("Cerrar en 3 cuentas");
  await photo(page, "cerrar-rechazado");
});

test("cerrar una copia: la maestra sigue abierta", async ({ page, office: { orders } }) => {
  await open(page);
  await account(page, "Seguidora 1").click();
  await button(page).click();
  await expect(button(page)).toHaveText(AGAIN);
  await photo(page, "cerrar-copia-armado");
  await pause(page);
  await button(page).click();
  await expect(button(page)).toHaveText("Cerrando…");
  await expect(side(page)).toContainText("EstadoCerrando…");
  expect(orders.asked).toMatchObject([{ action: "close_copy", position: BUY.id, account: "2001" }]);
  orders.copy("2001");
  await expect(message(page)).toHaveText("Copia cerrada en Seguidora 1. La maestra sigue abierta.");
  await expect(button(page)).toHaveCount(0);
  await photo(page, "cerrar-copia-cerrada");
});

test("maestra desconectada: no se mueve, pero cada copia se cierra", async ({ page, office }) => {
  const state = scene();
  Object.assign(state.accounts[0], { up: false, down_since: state.at - 180_000 });
  office.show(state);
  office.orders.pace = 100;
  await open(page);
  await expect(side(page)).toContainText("No se puede mover ni cerrar desde aquí hasta que vuelva.");
  await expect(side(page)).toContainText("Para cerrar una copia ahora, elige su cuenta a la izquierda.");
  await expect(side(page).getByRole("button")).toHaveCount(0);
  await expect(page.locator("input, [role=slider]")).toHaveCount(0);
  await expect(trade(page, "Venta GOLD").getByRole("button")).toHaveCount(1);
  await fits(page);
  await photo(page, "cerrar-maestra-desconectada");
  for (const name of ["Seguidora 1", "Seguidora 2"]) {
    await account(page, name).click();
    await button(page).click();
    await pause(page);
    await button(page).click();
    await expect(message(page)).toHaveText(`Copia cerrada en ${name}.`);
  }
  expect(office.orders.asked.map((m) => m.account)).toEqual(["2001", "2002"]);
});

test("mientras faltan copias por moverse se puede cerrar, y el cierre llega", async ({ page, office: { orders } }) => {
  await open(page);
  await side(page).getByRole("textbox", { name: "Stop Loss" }).fill("3640");
  await page.locator(".go").click();
  await expect.poll(() => orders.asked.length).toBe(1);
  orders.outcome();
  orders.master();
  await expect(message(page)).toHaveText("Aplicado en 1 de 3 cuentas…");
  // Mover la misma espera, y se ve; cerrarla, no.
  await expect(page.locator(".go")).toHaveText("Moviendo…");
  await expect(page.locator(".go")).toBeDisabled();
  await button(page).click();
  await expect(button(page)).toHaveText(AGAIN);
  await fits(page);
  await photo(page, "cerrar-armado-copias-pendientes");
  await pause(page);
  await button(page).click();
  await expect.poll(() => orders.asked.map((m) => m.action)).toEqual(["move", "close"]);
  await expect(button(page)).toHaveText("Cerrando…");
  await expect(message(page)).toHaveText("Compra de GOLD: cerrada en 0 de 3 cuentas…");
});

test("con las copias de una cerrándose, la otra se mueve y se cierra, y no dice «Moviendo…»", async ({ page, office: { orders } }) => {
  await open(page);
  const go = page.locator(".go");
  const sl = side(page).getByRole("textbox", { name: "Stop Loss" });
  await button(page).click();
  await pause(page);
  await button(page).click();
  await expect.poll(() => orders.asked.length).toBe(1);
  orders.outcome();
  orders.master();
  await expect(message(page)).toHaveText("Compra de GOLD: cerrada en 1 de 3 cuentas…");
  await expect.soft(go).toHaveText("Mueve el SL o el TP");
  // Lo que se prepara en esta se explica aunque la otra siga.
  await sl.fill("3640");
  await go.click();
  await expect.soft(message(page)).toHaveText("En una venta, el SL debe quedar por encima del precio. Descartar");
  await sl.fill("3660");
  await expect(go).toHaveText("Mover en la maestra");
  await go.click();
  await expect.poll(() => orders.asked).toMatchObject([{ action: "close", position: BUY.id }, { action: "move", position: SELL.id, sl: 3660 }]);
  orders.outcome();
  orders.master();
  await expect(message(page)).toHaveText("Aplicado en la maestra.");
  await button(page).click();
  await pause(page);
  await button(page).click();
  await expect.poll(() => orders.asked.map((m) => [m.action, m.position])).toEqual([["close", BUY.id], ["move", SELL.id], ["close", SELL.id]]);
});

test("un cierre confirmado justo después de Mover no se toma por un doble clic", async ({ page, office: { orders } }) => {
  await open(page);
  orders.refusal = "No se puede mover.";
  await side(page).getByRole("textbox", { name: "Stop Loss" }).fill("3640");
  // La página se entera tarde de los clics: para ella no pasa el tiempo entre uno y otro.
  await page.evaluate(() => { const now = Date.now(); Date.now = () => now; });
  await page.locator(".go").click();
  await expect(message(page)).toHaveText("No se puede mover. Descartar");
  orders.refusal = null;
  await button(page).click();
  await pause(page);
  await button(page).click();
  await expect.poll(() => orders.asked.map((m) => m.action)).toEqual(["move", "close"]);
});

test("cerrar se libera en cuanto la maestra contesta, sin esperar a verlo", async ({ page, office: { orders } }) => {
  await open(page);
  await side(page).getByRole("textbox", { name: "Stop Loss" }).fill("3640");
  await page.locator(".go").click();
  await expect(button(page)).toBeDisabled();
  await expect.poll(() => orders.asked.length).toBe(1);
  orders.outcome();
  await expect(button(page)).toBeEnabled();
  await expect(page.locator(".go")).toBeDisabled();
  await button(page).click();
  await pause(page);
  await button(page).click();
  await expect.poll(() => orders.asked.map((m) => m.action)).toEqual(["move", "close"]);
});
