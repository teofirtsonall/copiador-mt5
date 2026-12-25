import type { Page } from "@playwright/test";

import type { PanelState } from "@/lib/types";

import { expect, photo, test } from "./e2e";
import { BUSY, UNCONFIRMED } from "./fake-orders";
import { account, fits, open, shown, side, trade } from "./operar";
import { BUY, candles, position, priced, scene, SELL } from "./scenes";

const field = (page: Page, name: "Stop Loss" | "Take Profit") => side(page).getByRole("textbox", { name });
const line = (page: Page, name: "Stop Loss" | "Take Profit") => page.getByRole("slider", { name });
const go = (page: Page) => page.locator(".go");
const message = (page: Page) => side(page).locator(".msg");
const closeAll = (page: Page) => side(page).locator(".cl");
const HINT = "Arrastra las líneas en la gráfica o escribe el precio.";
const UNTOUCHED = "Mueve el SL o el TP";
/** Más que el doble clic. */
const pause = (page: Page) => page.waitForTimeout(600);

/** El precio a esa altura de la gráfica, según las líneas que se ven. */
async function grab(page: Page, name: "Stop Loss" | "Take Profit") {
  const box = (await line(page, name).boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  return { x, y };
}

test("arrastrar, escribir, flechas (10 puntos; Mayús, 100), Intro y Esc", async ({ page, office }) => {
  await open(page);
  await expect(go(page)).toHaveText(UNTOUCHED);
  await expect(go(page)).toBeDisabled();
  await expect(message(page)).toHaveText(HINT);
  await fits(page);
  await photo(page, "mover-normal");
  // Arrastrar: la línea va con el puntero y el campo dice el precio.
  const from = await grab(page, "Stop Loss");
  await page.mouse.move(from.x, from.y - 30, { steps: 5 });
  await page.mouse.up();
  const dragged = await field(page, "Stop Loss").inputValue();
  expect(Number(dragged.replace(".", "").replace(",", "."))).toBeGreaterThan(3634);
  await expect(page.locator(".pl.sl.chg > b")).toHaveText(dragged);
  await expect(go(page)).toHaveText("Mover en 3 cuentas");
  await expect(message(page)).toHaveText("Sin aplicar todavía. Descartar");
  await fits(page);
  await photo(page, "mover-cambiado");
  // Con el teclado, en la línea y en el campo.
  await field(page, "Stop Loss").fill("3640");
  await field(page, "Stop Loss").press("ArrowUp");
  await expect(field(page, "Stop Loss")).toHaveValue("3.640,10");
  await field(page, "Stop Loss").press("Shift+ArrowDown");
  await expect(field(page, "Stop Loss")).toHaveValue("3.639,10");
  await line(page, "Take Profit").focus();
  await page.keyboard.press("ArrowDown");
  await expect(field(page, "Take Profit")).toHaveValue("3.659,90");
  await expect(line(page, "Take Profit")).toHaveAttribute("aria-valuetext", "3.659,90");
  await side(page).getByRole("button", { name: "Subir TP" }).click();
  await expect(field(page, "Take Profit")).toHaveValue("3.660,00");
  // Esc descarta todo.
  await field(page, "Stop Loss").press("Escape");
  await expect(field(page, "Stop Loss")).toHaveValue("3.633,51");
  await expect(message(page)).toHaveText(HINT);
  expect(office.orders.asked).toEqual([]);
  // Intro envía, y solo lo que cambia. Pulsado, el teclado lo repite: no envía otra vez.
  await field(page, "Stop Loss").fill("3640");
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await expect.poll(() => office.orders.asked.length).toBe(1);
  expect(office.orders.asked[0]).toEqual({ type: "request", id: expect.any(String), action: "move", position: BUY.id, sl: 3640 });
  await expect(field(page, "Stop Loss")).toBeFocused();
  await expect(field(page, "Stop Loss")).toHaveValue("3.640,00");
});

test("arrastrar: con velas nuevas, fuera de la gráfica, con Esc y sin apenas moverse", async ({ page, office }) => {
  await open(page);
  const value = async () => Number(await line(page, "Stop Loss").getAttribute("aria-valuenow"));
  const at = async () => (await page.locator(".pl.sl").boundingBox())!.y;
  let from = await grab(page, "Stop Loss");
  await page.mouse.move(from.x, from.y - 2);
  await expect(message(page)).toHaveText(HINT); // un clic no es arrastrar
  await page.mouse.move(from.x, from.y - 40);
  const [price, y] = [await value(), await at()];
  // Una vela mucho más alta cambiaría la escala: a medio arrastrar, no.
  const state = priced(scene(), 3655);
  office.show(state, [...candles(3655), [state.at + 60_000, 3655, 3690, 3655, 3655]]);
  await expect(page.locator(".chart rect")).toHaveCount(71);
  expect([await value(), await at()]).toEqual([price, y]);
  await page.mouse.move(from.x, from.y - 41);
  expect(Math.abs((await value()) - price)).toBeLessThan(0.5);
  // Fuera de la gráfica se queda en su borde, y soltar no envía.
  await page.mouse.move(from.x, 715);
  await page.mouse.up();
  await expect(go(page)).toHaveText("Mover en 3 cuentas");
  // Esc devuelve la línea a donde estaba al cogerla, no al principio.
  await field(page, "Stop Loss").fill("3640");
  await field(page, "Stop Loss").press("Tab");
  from = await grab(page, "Stop Loss");
  await page.mouse.move(from.x, from.y - 25);
  await expect(field(page, "Stop Loss")).not.toHaveValue("3.640,00");
  await page.keyboard.press("Escape");
  await expect(field(page, "Stop Loss")).toHaveValue("3.640,00");
  await page.mouse.move(from.x, from.y - 60);
  await page.mouse.up();
  await expect(field(page, "Stop Loss")).toHaveValue("3.640,00");
  // No se deja cruzar el precio.
  from = await grab(page, "Stop Loss");
  await page.mouse.move(from.x, 100, { steps: 4 });
  await page.mouse.up();
  await expect(field(page, "Stop Loss")).toHaveValue("3.654,90");
  await pause(page);
  expect(office.orders.asked).toEqual([]);
});

test("un SL lejano, pegado al borde, se coge desde el borde", async ({ page, office }) => {
  const state = scene();
  state.accounts[0].positions[0] = position({ sl: 3400 });
  office.show(state);
  await open(page);
  const from = await grab(page, "Stop Loss");
  await page.mouse.move(from.x, from.y - 40);
  await page.mouse.up();
  expect(Number(await line(page, "Stop Loss").getAttribute("aria-valuenow"))).toBeGreaterThan(3630);
});

test("SL a la entrada; Asegurar la mitad: entrada 3644,02 y precio 3651,10 → 3647,56", async ({ page, office }) => {
  office.show(priced(scene(), 3651.1), candles(3651.1));
  await open(page);
  await side(page).getByRole("button", { name: "SL a la entrada" }).click();
  await expect(field(page, "Stop Loss")).toHaveValue("3.644,02");
  await expect(shown(page).locator(".ch")).toContainText("Si salta el SL0,00 USD");
  await side(page).getByRole("button", { name: "Asegurar la mitad" }).click();
  await expect(field(page, "Stop Loss")).toHaveValue("3.647,56");
  // 0,05 lotes entre las tres: 3,54 × 0,05 × 100.
  await expect(page.locator(".pl.sl")).toHaveText("SL+17,70 USD3.647,56");
  expect(office.orders.asked).toEqual([]);
});

test("vaciar el SL cambia el botón a «Quitar el SL en 3 cuentas»", async ({ page, office }) => {
  await open(page);
  await field(page, "Stop Loss").fill("");
  await expect(go(page)).toHaveText("Quitar el SL en 3 cuentas");
  await expect(page.locator(".pl.sl")).toHaveCount(0);
  await expect(shown(page).locator(".ch")).toContainText("Si salta el SLSin SL");
  await photo(page, "mover-quitar-sl");
  await go(page).click();
  await expect.poll(() => office.orders.asked.map(({ sl, tp }) => [sl, tp])).toEqual([[0, undefined]]);
});

test("el lado equivocado no se envía y lo explica", async ({ page, office }) => {
  await open(page);
  const wrong = "En una compra, el SL debe quedar por debajo del precio.";
  const cases = [
    ["3655", wrong],
    ["hola", "El SL no es un precio. Escríbelo así: 3.649,50."],
    ["3,644", "El SL está a más del 20 % del precio actual, 3.649,50. Revísalo."],
    ["0", "Para quitar el SL, deja el campo vacío."],
  ];
  for (const [text, why] of cases) {
    await field(page, "Stop Loss").fill(text);
    await go(page).click();
    await expect(message(page), text).toHaveText(`${why} Descartar`);
    await expect(field(page, "Stop Loss")).toHaveAttribute("aria-invalid", "true");
    await field(page, "Stop Loss").press("Enter");
  }
  await expect(go(page)).toHaveText("Mover en 3 cuentas"); // un cero no es quitarlo
  await photo(page, "mover-error");
  // Era bueno, y el precio lo cruza antes de enviarlo.
  await field(page, "Stop Loss").fill("3648");
  await field(page, "Stop Loss").press("Tab");
  await expect(message(page)).toHaveText("Sin aplicar todavía. Descartar");
  office.show(priced(scene(), 3647), candles(3647));
  await expect(message(page)).toHaveText(`${wrong} Descartar`);
  await go(page).click();
  await pause(page);
  expect(office.orders.asked).toEqual([]);
});

test("lo escrito se ajusta y se enseña antes de enviarlo, y se envía justo eso", async ({ page, office }) => {
  await open(page);
  await field(page, "Stop Loss").fill("3640,123");
  await go(page).click();
  await expect(field(page, "Stop Loss")).toHaveValue("3.640,12");
  await expect(message(page)).toHaveText("Ajustado a 3.640,12, el precio posible más cercano. Repite para mover. Descartar");
  expect(office.orders.asked).toEqual([]);
  await go(page).click();
  await expect.poll(() => office.orders.asked.map((m) => m.sl)).toEqual([3640.12]);
  await expect(field(page, "Stop Loss")).toHaveValue("3.640,12");
});

test("«3.644» son 3644", async ({ page, office }) => {
  await open(page);
  await field(page, "Stop Loss").fill("3.644");
  await field(page, "Stop Loss").press("Enter");
  await expect.poll(() => office.orders.asked.map((m) => m.sl)).toEqual([3644]);
});

test("progreso: 1 de 3, 2 de 3, 3 de 3, según las fotos; el outcome por sí solo no dice aplicado", async ({ page, office: { orders, fake } }) => {
  await open(page);
  await field(page, "Stop Loss").fill("3640");
  await go(page).click();
  await expect(go(page)).toHaveText("Moviendo…");
  await expect(go(page)).toBeDisabled();
  await expect(message(page)).toHaveText("Aplicado en 0 de 3 cuentas…");
  await photo(page, "mover-ocupado");
  orders.outcome();
  await pause(page);
  await expect(message(page)).toHaveText("Aplicado en 0 de 3 cuentas…");
  orders.master();
  await expect(message(page)).toHaveText("Aplicado en 1 de 3 cuentas…");
  await expect(account(page, "Seguidora 1")).toContainText("Cambiando…");
  orders.copy("2001");
  await expect(message(page)).toHaveText("Aplicado en 2 de 3 cuentas…");
  await expect(go(page)).toHaveText("Moviendo…");
  await photo(page, "mover-2-de-3");
  orders.copy("2002");
  await expect(message(page)).toHaveText("Aplicado en 3 de 3 cuentas.");
  await expect(go(page)).toHaveText(UNTOUCHED);
  await expect(field(page, "Stop Loss")).toHaveValue("3.640,00");
  await photo(page, "mover-aplicado");
  // Si después se mueve en MT5, ya no se dice que está aplicado.
  const state = structuredClone(fake.state);
  state.accounts[0].positions[0].sl = 3641;
  fake.push(state);
  await expect(field(page, "Stop Loss")).toHaveValue("3.641,00");
  await expect(message(page)).toHaveText(HINT);
  expect(orders.asked).toHaveLength(1);
});

test("una operación sin copias: «Mover en la maestra»", async ({ page, office: { orders } }) => {
  await open(page);
  await trade(page, "Venta GOLD").click();
  await expect(field(page, "Stop Loss")).toHaveValue("");
  await expect(field(page, "Stop Loss")).toHaveAttribute("placeholder", "Sin SL");
  await field(page, "Stop Loss").press("ArrowUp"); // en una venta, por encima del precio
  await expect(field(page, "Stop Loss")).toHaveValue("3.650,50");
  await expect(go(page)).toHaveText("Mover en la maestra");
  await expect(closeAll(page)).toHaveText("Cerrar en la maestra");
  await photo(page, "mover-sin-copias");
  await go(page).click();
  await expect(message(page)).toHaveText("Moviendo en la maestra…");
  expect(orders.asked[0]).toMatchObject({ position: SELL.id, sl: 3650.5 });
  orders.outcome();
  orders.master();
  await expect(message(page)).toHaveText("Aplicado en la maestra.");
});

test("si la operación se cierra mientras se arrastra, el borrador desaparece y no se envía nada", async ({ page, office }) => {
  await open(page);
  const from = await grab(page, "Stop Loss");
  await page.mouse.move(from.x, from.y - 30);
  await expect(go(page)).toHaveText("Mover en 3 cuentas");
  const closed = scene();
  closed.accounts.forEach((a) => a.positions.shift());
  closed.copies = closed.copies.slice(2);
  const other = position({ ...SELL, sl: 3660 });
  closed.accounts[0].positions = [other];
  office.show(closed);
  await expect(shown(page).locator(".ch")).toContainText("Entrada3.651,10");
  await page.mouse.move(from.x, from.y - 50, { steps: 3 });
  await page.mouse.up();
  await expect(go(page)).toHaveText(UNTOUCHED);
  await expect(field(page, "Stop Loss")).toHaveValue("3.660,00");
  // Y si vuelve a verse, no vuelve el borrador.
  office.show(scene());
  await expect(shown(page).locator(".ch")).toContainText("Entrada3.644,02");
  await expect(go(page)).toHaveText(UNTOUCHED);
  await pause(page);
  expect(office.orders.asked).toEqual([]);
});

test("cambiar de operación, de cuenta o de pantalla descarta el borrador y el segundo clic", async ({ page, office }) => {
  await open(page);
  const leaves: (() => Promise<void>)[] = [
    async () => { await trade(page, "Venta GOLD").click(); await trade(page, "Compra GOLD").click(); },
    async () => { await account(page, "Seguidora 1").click(); await account(page, "Maestra").click(); },
    async () => { await page.getByRole("link", { name: "Ajustes" }).click(); await page.getByRole("link", { name: "Operar" }).click(); },
  ];
  for (const leave of leaves) {
    await field(page, "Stop Loss").fill("3640");
    await closeAll(page).click();
    await expect(closeAll(page)).toHaveText("Pulsa otra vez para cerrar");
    await leave();
    await expect(go(page)).toHaveText(UNTOUCHED);
    await expect(field(page, "Stop Loss")).toHaveValue("3.633,51");
    await expect(closeAll(page)).toHaveText("Cerrar en 3 cuentas");
    await pause(page);
  }
  expect(office.orders.asked).toEqual([]);
});

test("si el SL cambia en MT5 y el campo no se ha tocado, sigue al nuevo; si se ha tocado, se conserva y lo avisa", async ({ page, office }) => {
  await open(page);
  await field(page, "Stop Loss").fill("3640");
  const state = scene();
  state.accounts[0].positions[0] = position({ sl: 3641, tp: 3670 });
  office.show(state);
  await expect(field(page, "Take Profit")).toHaveValue("3.670,00");
  await expect(message(page)).toHaveText("El SL ha cambiado en la cuenta: ahora es 3.641,00. Tu cambio sigue sin aplicar. Descartar");
  await expect(field(page, "Stop Loss")).toHaveValue("3640");
  await photo(page, "mover-cambiado-en-mt5");
  await message(page).getByRole("button", { name: "Descartar" }).click();
  await expect(field(page, "Stop Loss")).toHaveValue("3.641,00");
});

test("con una seguidora elegida las líneas no se arrastran, ni con teclado", async ({ page, office }) => {
  await open(page);
  await account(page, "Seguidora 1").click();
  await expect(page.getByRole("slider")).toHaveCount(0);
  await expect(page.locator(".hd[tabindex]")).toHaveCount(0);
  const box = (await page.locator(".pl.sl .hd").boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(box.x + 20, box.y - 40);
  await page.mouse.up();
  await expect(page.locator(".pl.sl > b")).toHaveText("3.633,51");
  await fits(page);
  await photo(page, "mover-seguidora-elegida");
  expect(office.orders.asked).toEqual([]);
});

test("doble clic en Mover envía una sola petición", async ({ page, office: { orders } }) => {
  await open(page);
  await field(page, "Stop Loss").fill("3640");
  await go(page).dblclick();
  await expect(message(page)).toHaveText("Aplicado en 0 de 3 cuentas…");
  await pause(page);
  expect(orders.asked).toHaveLength(1);
  // Tampoco si la primera se rechaza antes del segundo clic, ni se reintenta sola. El borrador se queda.
  orders.outcome(UNCONFIRMED);
  await expect(message(page)).toHaveText(`${UNCONFIRMED} Descartar`);
  orders.refusal = BUSY;
  await go(page).click();
  await expect(message(page)).toHaveText(`${BUSY} Descartar`);
  await expect(message(page)).not.toHaveClass(/bad/);
  await go(page).click();
  await expect(field(page, "Stop Loss")).toHaveValue("3.640,00");
  await pause(page);
  expect(orders.asked).toHaveLength(2);
});

test("el outcome antes que la respuesta, y sin respuesta: 504 con el mismo id", async ({ page, office: { orders, fake }, local }) => {
  test.setTimeout(45_000);
  local.expected = /504/;
  await open(page);
  orders.replies = false;
  await field(page, "Stop Loss").fill("3640");
  await go(page).click();
  await expect.poll(() => orders.asked.length).toBe(1);
  orders.outcome("El bróker lo rechazó: está demasiado cerca del precio.");
  await expect(go(page)).toHaveText("Moviendo…"); // aún no se sabe que es el suyo
  orders.late();
  await expect(message(page)).toHaveText("El bróker lo rechazó: está demasiado cerca del precio. Descartar");
  await expect(go(page)).toHaveText("Mover en 3 cuentas");
  await photo(page, "mover-rechazado");
  // Ahora no contesta nunca.
  await pause(page);
  await go(page).click();
  await expect(message(page)).toHaveText("El coordinador no ha respondido. No se sabe si lo ha hecho.", { timeout: 8000 });
  fake.push({ master_order: null }); // el coordinador deja de esperar a la maestra
  await expect(go(page)).toBeEnabled();
  orders.outcome();
  orders.master();
  await expect(message(page)).toHaveText("Aplicado en 1 de 3 cuentas…");
  expect(orders.asked).toHaveLength(2);
});

test("seguidora desconectada: mueve 2 y la otra dice «Se moverá al volver»", async ({ page, office }) => {
  const state = scene();
  Object.assign(state.accounts[2], { up: false, down_since: state.at - 180_000 });
  office.show(state);
  office.orders.pace = 100;
  await open(page);
  await field(page, "Stop Loss").fill("3640");
  await expect(go(page)).toHaveText("Mover en 2 cuentas");
  await go(page).click();
  await expect(message(page)).toHaveText("Aplicado en 2 de 2 cuentas. Seguidora 2 se moverá al volver.");
  await fits(page);
  await photo(page, "mover-seguidora-desconectada");
  await account(page, "Seguidora 2").click();
  await expect(side(page)).toContainText("EstadoSe moverá al volver");
  await expect(side(page).locator(".cl")).toHaveCount(0);
});

test("sin permiso en la maestra: explica cómo activarlo y no hay botones", async ({ page, office }) => {
  const state = scene();
  state.accounts[0].trade_problem = "falta la autorización «Maestra: autorizo mover y cerrar desde el panel» en los parámetros del EA";
  office.show(state);
  await open(page);
  await expect(side(page)).toContainText("pulsa F7");
  await expect(side(page)).toContainText("«Maestra: autorizo mover y cerrar desde el panel» (InpManage) y ponlo en «true»");
  await expect(side(page).getByRole("button")).toHaveCount(0);
  await expect(page.locator("input, [role=slider]")).toHaveCount(0);
  await expect(trade(page, "Venta GOLD").getByRole("button")).toHaveCount(1);
  await fits(page);
  await photo(page, "mover-sin-permiso");
  // Las copias no dependen de ese permiso.
  await account(page, "Seguidora 1").click();
  await expect(side(page).getByRole("button", { name: "Cerrar esta copia" })).toBeEnabled();
  // Con otro problema, el motivo va junto a los botones, bloqueados.
  state.accounts[0].trade_problem = "el trading algorítmico está desactivado";
  office.show(state);
  await account(page, "Maestra").click();
  await expect(side(page)).toContainText("Ahora no se puede mover ni cerrar desde aquí: el trading algorítmico está desactivado. Actívalo en el MT5 de la maestra");
  await expect(closeAll(page)).toBeDisabled();
  await photo(page, "mover-sin-trading-algoritmico");
});

test("sin coordinador: todo bloqueado", async ({ page, office }) => {
  await open(page);
  await field(page, "Stop Loss").fill("3640");
  await office.fake.stop();
  await expect(go(page)).toBeDisabled();
  await expect(closeAll(page)).toBeDisabled();
  await expect(field(page, "Stop Loss")).toHaveAttribute("readonly");
  await go(page).click({ force: true });
  for (let i = 0; i < 2; i++) { await closeAll(page).click({ force: true }); await pause(page); }
  await field(page, "Stop Loss").press("Enter");
  await line(page, "Stop Loss").press("ArrowUp");
  await expect(field(page, "Stop Loss")).toHaveValue(/^3\.?640/);
  await fits(page);
  await photo(page, "mover-sin-coordinador");
  await account(page, "Seguidora 1").click();
  await expect(side(page).getByRole("button", { name: "Cerrar esta copia" })).toBeDisabled();
  await office.fake.listen();
  await expect(side(page).getByRole("button", { name: "Cerrar esta copia" })).toBeEnabled();
  expect(office.orders.asked).toEqual([]);
});

test("si se corta a medias, dice que no se sabe y libera el botón", async ({ page, office: { orders, fake } }) => {
  await open(page);
  await field(page, "Stop Loss").fill("3640");
  await Promise.all([page.waitForResponse(/api.action/), go(page).click()]); // aceptado: el corte llega después
  await fake.stop();
  fake.state = { ...fake.state, master_order: null };
  await fake.listen();
  await expect(message(page)).toContainText("Se ha cortado la conexión con el coordinador y no se ha podido confirmar. Mira la cuenta antes de repetir.");
  await expect(go(page)).toBeEnabled();
  // Sí se hizo: al verse en la cuenta, se cuenta.
  orders.master();
  await expect(message(page)).toHaveText("Aplicado en 1 de 3 cuentas…");
  expect(orders.asked).toHaveLength(1);
});

test("«Espera a que termine…» desaparece solo cuando ya se puede", async ({ page, office: { orders } }) => {
  await open(page);
  orders.refusal = BUSY;
  await field(page, "Stop Loss").fill("3640");
  await go(page).click();
  await expect(message(page)).toHaveText(`${BUSY} Descartar`);
  await expect(message(page)).toHaveText("Sin aplicar todavía. Descartar", { timeout: 6000 });
  await expect(go(page)).toBeEnabled();
  expect(orders.asked).toHaveLength(1);
});

test("dos pestañas: la otra queda ocupada durante el cambio", async ({ page, office: { orders } }) => {
  const other = await page.context().newPage();
  await open(page);
  await open(other);
  await field(other, "Take Profit").fill("3670");
  await field(page, "Stop Loss").fill("3640");
  await go(page).click();
  await expect(go(other)).toHaveText("Moviendo…");
  await expect(go(other)).toBeDisabled();
  await expect(closeAll(other)).toBeDisabled();
  await expect(message(other)).toHaveText("Hay otro cambio en marcha en la maestra.");
  await go(other).click({ force: true });
  orders.outcome();
  orders.master();
  // La otra se libera con su borrador, y no cuenta un progreso que no es suyo.
  await expect(go(other)).toHaveText("Mover en 3 cuentas");
  await expect(message(other)).toHaveText("Sin aplicar todavía. Descartar");
  await expect(field(other, "Stop Loss")).toHaveValue("3.640,00");
  expect(orders.asked).toHaveLength(1);
  await other.close();
});

test("si falta el valor del tick no se inventa el resultado de las líneas", async ({ page, office }) => {
  const state: PanelState = scene();
  state.symbols[0].tick_value = null;
  office.show(state);
  await open(page);
  await expect(page.locator(".pl.sl")).toHaveText("SL–3.633,51");
  await field(page, "Stop Loss").fill("3640");
  await expect(page.locator(".pl.sl")).toHaveText("SL–3.640,00");
  await expect(shown(page).locator(".ch")).toContainText("Si salta el SL–");
});

for (const [what, change] of [["la maestra se desconecta", { up: false }], ["se quita el permiso", { trade_problem: "falta la autorización «Maestra: autorizo mover y cerrar desde el panel» en los parámetros del EA" }]] as const) {
  test(`si ${what} mientras se arrastra, la línea se suelta y la gráfica también`, async ({ page, office }) => {
    await open(page);
    const from = await grab(page, "Stop Loss");
    await page.mouse.move(from.x, from.y - 30);
    await expect(go(page)).toHaveText("Mover en 3 cuentas");
    const entry = async () => (await page.locator(".pl.ent").boundingBox())!.y;
    const before = await entry();
    const state = scene();
    Object.assign(state.accounts[0], change);
    office.show(state, [...candles(3649.5), [state.at + 60_000, 3649, 3690, 3649, 3649.5]]);
    await expect(page.locator(".chart rect")).toHaveCount(71);
    await expect(page.getByRole("slider")).toHaveCount(0);
    expect.soft(Math.abs((await entry()) - before)).toBeGreaterThan(20); // la escala ya no está quieta
    await page.mouse.up();
    office.show(scene());
    await expect(line(page, "Stop Loss")).toBeVisible();
    const kept = await field(page, "Stop Loss").inputValue();
    const box = (await line(page, "Stop Loss").boundingBox())!;
    await page.mouse.move(box.x + 20, box.y + 10);
    await page.mouse.move(box.x + 20, box.y - 40, { steps: 4 });
    await expect(page.locator(".hd.held")).toHaveCount(0);
    await expect(field(page, "Stop Loss")).toHaveValue(kept);
    expect(office.orders.asked).toEqual([]);
  });
}

test("si el SL cambia en la cuenta tras un rechazo, se dicen las dos cosas", async ({ page, office: { orders, fake } }) => {
  await open(page);
  await field(page, "Stop Loss").fill("3640");
  await go(page).click();
  await expect.poll(() => orders.asked.length).toBe(1);
  orders.outcome("El bróker lo rechazó.");
  await expect(message(page)).toHaveText("El bróker lo rechazó. Descartar");
  const state = structuredClone(fake.state);
  state.accounts[0].positions[0].sl = 3641;
  fake.push(state);
  await expect(message(page)).toHaveText("El bróker lo rechazó. El SL ha cambiado en la cuenta: ahora es 3.641,00. Tu cambio sigue sin aplicar. Descartar");
  await fits(page);
});

test("si el SL cambia en la cuenta tras ajustar lo escrito, se dicen las dos cosas", async ({ page, office }) => {
  await open(page);
  await field(page, "Stop Loss").fill("3640,123");
  await go(page).click();
  const adjusted = "Ajustado a 3.640,12, el precio posible más cercano. Repite para mover.";
  await expect(message(page)).toHaveText(`${adjusted} Descartar`);
  const state = scene();
  state.accounts[0].positions[0].sl = 3641;
  office.show(state);
  await expect(message(page)).toHaveText(`${adjusted} El SL ha cambiado en la cuenta: ahora es 3.641,00. Tu cambio sigue sin aplicar. Descartar`);
  await fits(page);
});

test("el rechazo de una operación no se queda junto a otra", async ({ page, office: { orders, fake } }) => {
  await open(page);
  await field(page, "Stop Loss").fill("3640");
  await go(page).click();
  await expect.poll(() => orders.asked.length).toBe(1);
  orders.outcome("El bróker lo rechazó.");
  await expect(message(page)).toHaveText("El bróker lo rechazó. Descartar");
  const state = structuredClone(fake.state);
  state.accounts.forEach((a) => (a.positions = a.positions.filter((p) => p.id === SELL.id)));
  state.copies = state.copies.slice(2);
  fake.push(state);
  await expect(shown(page).locator(".ch")).toContainText("Entrada3.651,10");
  await expect(message(page)).toHaveText(HINT);
});

test("«SL a la entrada» en pérdida lo explica, se puede descartar y desaparece si el precio vuelve", async ({ page, office }) => {
  office.show(priced(scene(), 3640), candles(3640));
  await open(page);
  const why = "En una compra, el SL debe quedar por debajo del precio. Descartar";
  const entry = side(page).getByRole("button", { name: "SL a la entrada" });
  await entry.click();
  await expect(message(page)).toHaveText(why);
  await message(page).getByRole("button").click();
  await expect(message(page)).toHaveText(HINT);
  await entry.click();
  await expect(message(page)).toHaveText(why);
  office.show(priced(scene(), 3649.5), candles(3649.5));
  await expect(message(page)).toHaveText(HINT);
  await expect(field(page, "Stop Loss")).toHaveValue("3.633,51");
});

test("al tocar una operación se queda elegida, aunque se abra otra que iría antes", async ({ page, office }) => {
  const alone = scene();
  alone.accounts.forEach((a) => (a.positions = a.positions.filter((p) => p.id === SELL.id)));
  alone.copies = alone.copies.slice(2);
  office.show(alone);
  await open(page);
  await field(page, "Stop Loss").fill("3660");
  office.show(scene());
  await expect(trade(page, "Compra GOLD")).toBeVisible();
  await expect(shown(page).locator(".ch")).toContainText("Entrada3.651,10");
  await expect(field(page, "Stop Loss")).toHaveValue("3660");
  await expect(go(page)).toHaveText("Mover en la maestra");
});
