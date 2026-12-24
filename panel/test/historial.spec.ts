import type { Page } from "@playwright/test";

import type { Operation } from "@/lib/types";

import { expect, photo, test } from "./e2e";
import { account, foreign, HISTORY, OPEN, operation, side } from "./history";
import { BUY, position, scene, SELL } from "./scenes";

const at = (day: number, hours = 10, minutes = 0) => new Date(2026, 11, day, hours, minutes).getTime();
const accounts = (page: Page) => page.getByRole("region", { name: "Cuentas" });
const summary = (page: Page, name: string) => accounts(page).getByRole("button", { name });
const chart = (page: Page) => page.getByRole("region", { name: "Resultado por día" });
const period = (page: Page, name: string) => chart(page).getByRole("button", { name, exact: true });
const bar = (page: Page, name: string) => chart(page).getByRole("button", { name: new RegExp(`^${name}:`) });
const table = (page: Page) => page.getByRole("region", { name: "Operaciones" });
const row = (page: Page, name: string) => table(page).getByRole("row", { name });
const detail = (page: Page) => page.getByRole("region", { name: "Operación elegida" });
const alert = (page: Page) => page.locator("p[role=alert]");
const total = (page: Page) => page.locator(".sum b");

async function open(page: Page): Promise<void> {
  await page.goto("/historial");
  await expect(table(page).getByRole("row").nth(1)).toBeVisible();
}

/** Ni la página ni sus cajas necesitan desplazarse, salvo la tabla hacia abajo. */
async function fits(page: Page): Promise<void> {
  const over = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll(".list, .bx, .rt, .tb")]
    .filter((e) => (e.scrollHeight > e.clientHeight && !e.matches(".tb")) || e.scrollWidth > e.clientWidth).map((e) => e.className || e.tagName));
  expect(over).toEqual([]);
}

/** Céntimos de un texto como «−1.234,50». */
const cents = (text: string) => Number(text.replace("−", "-").replace(/[^\d-]/g, ""));

test("5 días cuadran: total, cuentas, barras y tabla", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("link", { name: "Historial" })).toHaveAttribute("aria-current", "page");
  await expect(page.locator(".sum")).toHaveText("Últimos 5 días+91,85 USD");
  await expect(accounts(page).getByRole("button")).toHaveText([
    "Todas las cuentas10 operaciones", "Maestra+32,9010 operaciones", "Seguidora 1+39,308 de 10 copiadas", "Seguidora 2+19,658 de 10 copiadas",
  ]);
  await expect(page.locator(".dy em")).toHaveText(["Vie 18", "Lun 21", "Mar 22", "Mié 23", "Hoy"]);
  await expect(page.locator(".bars .g")).toHaveText(["−10", "0", "10", "20"]);
  await expect(table(page).locator("tbody tr")).toHaveText([
    "Hoy, 10:51Venta de GOLDNo copiadaAbierta––",
    "Hoy, 10:42Compra de GOLDAbiertaAbiertaAbiertaAbierta",
    "Hoy, 09:05Compra de GOLDEn 2 de 2+9,20+9,20+4,60",
    "Mié 23, 09:47Compra de GOLDEn 2 de 2+15,10+15,10+7,55",
    "Mar 22, 15:20Compra de GOLDNo copiada−6,40––",
    "Mar 22, 14:55Compra de GOLDEn 2 de 2+11,20+11,20+5,60",
    "Lun 21, 16:20Venta de GOLDEn 2 de 2+1,80+1,80+0,90",
    "Lun 21, 10:04Compra de GOLDEn 2 de 2−10,40−10,40−5,20",
    "Vie 18, 13:12Venta de GOLDEn 2 de 2+4,20+4,20+2,10",
    "Vie 18, 09:31Compra de GOLDEn 2 de 2+8,20+8,20+4,10",
  ]);
  const sums = await table(page).locator("tbody td.r").allInnerTexts();
  const labels = await page.locator(".dy").evaluateAll((all) => all.map((e) => e.getAttribute("aria-label")!));
  const bars = labels.flatMap((l) => l.match(/[+−][\d.]+,\d\d/g) ?? []);
  const add = (texts: string[]) => texts.filter((t) => /\d/.test(t)).reduce((n, t) => n + cents(t), 0);
  expect([add(sums), add(bars)]).toEqual([9185, 9185]);
  // Como en el boceto, se abre con la última cerrada.
  await expect(detail(page)).toHaveText(
    "Compra de GOLDHoy, de 09:05 a 09:41CuentaLotesResultadoMaestra0,02+9,20Seguidora 10,02+9,20Seguidora 20,01+4,60Entrada3.638,10Salida3.642,70" +
    "Cómo se copió09:05Se abre en la maestra+0,33 sAbierta en Seguidora 1+0,36 sAbierta en Seguidora 209:41La cierras en la maestra y se cierran las dos copias",
  );
  await fits(page);
  await photo(page, "5-dias");
});

test("filtra un día", async ({ page }) => {
  await open(page);
  await bar(page, "Mar 22").click();
  await expect(page.locator(".sum")).toHaveText("Mar 22+21,60 USD");
  await expect(table(page).locator("tbody tr")).toHaveCount(2);
  await expect(summary(page, "Seguidora 1")).toHaveText("Seguidora 1+11,201 de 2 copiadas");
  await expect(bar(page, "Mar 22")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".dy")).toHaveCount(5);
  await photo(page, "un-dia");
  await page.mouse.move(640, 5);
  await expect(page.locator(".tip")).toHaveCount(0); // al apartar el ratón se va
  await bar(page, "Mar 22").click();
  await expect(total(page)).toHaveText("+91,85 USD");
  // Al cambiar de periodo se quita.
  await bar(page, "Vie 18").click();
  await period(page, "30 días").click();
  await expect(page.locator(".sum")).toContainText("Últimos 30 días");
});

test("30 días", async ({ page }) => {
  await open(page);
  await period(page, "30 días").click();
  await expect(page.locator(".sum")).toHaveText("Últimos 30 días+320,95 USD");
  await expect(accounts(page).getByRole("button")).toHaveText([
    "Todas las cuentas42 operaciones", "Maestra+131,5042 operaciones", "Seguidora 1+126,3039 de 42 copiadas", "Seguidora 2+63,1539 de 42 copiadas",
  ]);
  await expect(page.locator(".dy")).toHaveCount(22);
  await expect(page.locator(".dy em")).toHaveText(["Jue 26", "Mié 2", "Mar 8", "Lun 14", "Vie 18", "Hoy"]);
  await fits(page);
  await photo(page, "30-dias");
  await page.locator(".dy").nth(5).hover();
  await expect(page.locator(".tip")).toHaveText("Mié 2Maestra−9,80Seguidora 1−9,80Seguidora 2−4,90");
  await photo(page, "30-dias-detalle-barra", false);
});

test("hoy", async ({ page }) => {
  await open(page);
  await period(page, "Hoy").click();
  await expect(page.locator(".sum")).toHaveText("Hoy+23,00 USD");
  await expect(table(page).locator("tbody tr")).toHaveCount(3);
  await expect(page.locator(".dy")).toHaveCount(1);
  await photo(page, "hoy");
});

test("solo una cuenta", async ({ page }) => {
  await open(page);
  await expect(page.locator(".dy i")).toHaveCount(15);
  await summary(page, "Seguidora 1").click();
  await expect(page.locator(".sum")).toHaveText("Últimos 5 días, Seguidora 1+39,30 USD");
  await expect(page.locator(".dy i")).toHaveCount(5);
  await expect(page.locator(".dy i").first()).toHaveCSS("background-color", "rgb(217, 130, 43)");
  await photo(page, "una-cuenta");
  await summary(page, "Todas las cuentas").click();
  await expect(total(page)).toHaveText("+91,85 USD");
});

test("detalle al pasar por una barra, y lo mismo con el teclado", async ({ page }) => {
  await open(page);
  const text = "Lun 21Maestra−8,60Seguidora 1−8,60Seguidora 2−4,30";
  await expect(page.locator(".tip")).toHaveCount(0);
  await bar(page, "Lun 21").hover();
  await expect(page.locator(".tip")).toHaveText(text);
  await photo(page, "detalle-barra", false);
  // La pérdida cuelga del cero: no se distingue solo por el color.
  const [zero, loss, gain] = await Promise.all([page.locator(".g.z"), bar(page, "Lun 21").locator("i").first(), bar(page, "Mié 23").locator("i").first()].map((l) => l.boundingBox()));
  expect(loss!.y).toBeGreaterThanOrEqual(zero!.y);
  expect(gain!.y + gain!.height).toBeLessThanOrEqual(zero!.y + 1);
  await page.mouse.move(640, 5);
  await expect(page.locator(".tip")).toHaveCount(0);
  await period(page, "30 días").focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(bar(page, "Lun 21")).toBeFocused();
  await expect(page.locator(".tip")).toHaveText(text);
  await expect(bar(page, "Lun 21")).toHaveAttribute("aria-label", "Lun 21: Maestra −8,60, Seguidora 1 −8,60, Seguidora 2 −4,30");
  await page.keyboard.press("Enter");
  await expect(page.locator(".sum")).toContainText("Lun 21");
});

test("motivo por cuenta", async ({ page, office }) => {
  const some = operation({ position: "1", opened_at: at(24, 8), closed_at: at(24, 8, 30), profits: [4, 4, 2] });
  some.sides[2] = { ...OPEN[0].sides[2], reason: "BelowMinimum" };
  const none = operation({ position: "2", opened_at: at(24, 7), closed_at: at(24, 7, 30), profits: [4], copied: "SlaveNotFree" });
  none.sides[2].reason = "Broker";
  office.history = [...OPEN, some, none];
  await open(page);
  // El mismo en las dos: una sola frase.
  await row(page, "Hoy, 10:51").click();
  await expect(detail(page)).toContainText("Por qué no se copióNo había sitio: ya tenía otra operación abierta");
  await expect(detail(page)).toContainText("Seguidora 1–No copiadaSeguidora 2–No copiada");
  await photo(page, "abierta-sin-copiar");
  await row(page, "Hoy, 07:00").getByRole("button").focus();
  await page.keyboard.press("Enter");
  await expect(detail(page)).toHaveText(/Por qué no se copióSeguidora 1No había sitio:.*a la vez\.Seguidora 2La rechazó el bróker\./);
  await expect(detail(page)).toContainText("07:30La cierras en la maestra");
  await photo(page, "motivo-por-cuenta");
  await row(page, "Hoy, 08:00").click();
  await expect(row(page, "Hoy, 08:00").getByText("En 1 de 2")).toHaveClass("wa");
  await expect(detail(page)).toHaveText(/Cómo se copió.*Abierta en Seguidora 1.*y se cierra la copia.*Por qué no se copióSeguidora 2Con ese lotaje salía menos del mínimo/);
  await photo(page, "copiada-en-una");
});

test("tiempos de copia, y quién cerró en cada cuenta", async ({ page, office }) => {
  const op = operation({ position: "1", opened_at: at(23, 9), closed_at: at(23, 9, 30), profits: [-10, -10, 2], delays: [298, 1204] });
  Object.assign(op.sides[0], { closed_by: "sl" });
  Object.assign(op.sides[1], { closed_by: "sl", closed_at: at(23, 9, 31) });
  Object.assign(op.sides[2], { closed_by: "user", closed_at: at(24, 8, 5), delay_ms: null });
  office.history = [op];
  office.show({ ...scene(), copies: [], accounts: scene().accounts.map((a) => ({ ...a, positions: [] })) });
  await open(page);
  // Cerrada en dos días: sale en los dos, cada uno con lo suyo.
  await expect(table(page).locator("tbody tr")).toHaveText([
    "Mié 23, 09:00Compra de GOLDEn 2 de 2Mié 23Mié 23+2,00", "Mié 23, 09:00Compra de GOLDEn 2 de 2−10,00−10,00Hoy",
  ]);
  await expect(summary(page, "Todas las cuentas")).toContainText("1 operación");
  await expect(total(page)).toHaveText("−18,00 USD");
  await expect(detail(page)).toHaveText(
    /Mié 23, de 09:00 a 09:30.*09:00Se abre en la maestra\+0,30 sAbierta en Seguidora 1–Abierta en Seguidora 209:30Salta el SL en la maestra09:31Salta el SL en Seguidora 1Hoy, 08:05Cierras la copia de Seguidora 2/,
  );
  await photo(page, "cerrada-en-dos-dias");
});

test("abierta a mano", async ({ page, office }) => {
  office.history = [...OPEN, foreign({ position: "9", opened_at: at(24, 8), closed_at: at(24, 8, 45), profit: 5 }), ...HISTORY];
  const state = scene();
  state.accounts[2].positions.push(position({ id: "10", side: "sell", opened_at: at(24, 10, 55), profit: -3 }));
  office.show(state);
  await open(page);
  await expect(row(page, "Hoy, 08:00")).toHaveText("Hoy, 08:00Venta de GOLDAbierta a mano–+5,00–");
  await expect(row(page, "Hoy, 10:55")).toHaveText("Hoy, 10:55Venta de GOLDAbierta a mano––Abierta");
  await expect(summary(page, "Seguidora 1")).toHaveText("Seguidora 1+44,308 de 10 copiadas, 1 a mano");
  await expect(summary(page, "Maestra")).toContainText("10 operaciones");
  await row(page, "Hoy, 08:00").click();
  await expect(detail(page)).toHaveText(
    "Venta de GOLDHoy, de 08:00 a 08:45CuentaLotesResultadoSeguidora 10,05+5,00Entrada3.630,00Salida3.631,00" +
    "Abierta a manoNo la abrió el copiador, y no la toca.08:00Se abre en Seguidora 108:45La cierras en Seguidora 1",
  );
  await fits(page);
  await photo(page, "abierta-a-mano");
});

test("el copiador estaba apagado", async ({ page, office }) => {
  office.history = [operation({ position: "1", opened_at: at(23), closed_at: at(23, 11), profits: [7], copied: "Off" })];
  await open(page);
  await row(page, "Mié 23, 10:00").click();
  await expect(row(page, "Mié 23, 10:00")).toContainText("No copiada+7,00––");
  await expect(detail(page)).toContainText("Por qué no se copióEl copiador estaba apagado.");
  await photo(page, "copiador-apagado");
});

test("sin dato", async ({ page, office }) => {
  const op = operation({ position: "1", opened_at: at(23), closed_at: at(23, 11), profits: [7, 0, 3] });
  Object.assign(op.sides[1], { status: "no_data", close_price: null, closed_at: null, profit: null, closed_by: null });
  office.history = [op];
  await open(page);
  await expect(row(page, "Mié 23, 10:00")).toContainText("+7,00Sin dato+3,00");
  await row(page, "Mié 23, 10:00").click();
  await expect(page.locator(".sum")).toHaveText("Últimos 5 días+10,00 USDFalta 1 resultado");
  await expect(summary(page, "Seguidora 1")).toHaveText("Seguidora 1Sin dato2 de 3 copiadas");
  await expect(summary(page, "Seguidora 2")).toContainText("+3,00");
  await expect(bar(page, "Mié 23")).toHaveAttribute("aria-label", "Mié 23: Maestra +7,00, Seguidora 1 Sin dato, Seguidora 2 +3,00");
  await bar(page, "Mié 23").hover();
  await expect(page.locator(".tip")).toHaveText("Mié 23Maestra+7,00Seguidora 1Sin datoSeguidora 2+3,00");
  await expect(detail(page)).toContainText("Falta el resultado de Seguidora 1 en el historial de MT5. No suma.");
  await photo(page, "sin-dato", false);
  // De una cuenta caída o sin recuperar no se dice que MT5 no lo tenga, ni que se le vaya a pedir.
  const waiting = (change: object) => office.fake.stored({ accounts: scene().accounts.map((a, i) => (i === 1 ? { ...a, ...change } : a)) });
  waiting({ up: false });
  await expect(detail(page)).toContainText("Falta el resultado de Seguidora 1, que está desconectada.");
  await expect(detail(page)).not.toContainText("en el historial de MT5");
  await photo(page, "resultado-de-una-desconectada");
  waiting({ recovered: false });
  await expect(detail(page)).toContainText("Esperando el resultado de Seguidora 1.");
  await expect(detail(page)).not.toContainText("en el historial de MT5");
  waiting({});
  await expect(detail(page)).toContainText("en el historial de MT5. No suma.");
  await summary(page, "Seguidora 1").click();
  await expect(page.locator(".sum")).toHaveText("Últimos 5 días, Seguidora 1Sin dato");
  // Es de ayer: ya no va a llegar, y no se insiste.
  await page.waitForTimeout(2500);
  expect(office.asked.slice(0, 3)).toEqual([30, 90, 365]);
  const asked = office.asked.length;
  await page.waitForTimeout(2500);
  expect(office.asked).toHaveLength(asked);
  // Con otra que sí se sabe, la suma y lo que falta.
  office.history = [op, operation({ position: "2", opened_at: at(23, 8), closed_at: at(23, 9), profits: [1, 2, 1] })];
  office.fake.stored();
  await expect(summary(page, "Seguidora 1")).toHaveText("Seguidora 1+2,003 de 4 copiadasfalta 1");
  await expect(page.locator(".sum")).toHaveText("Últimos 5 días, Seguidora 1+2,00 USDFalta 1 resultado");
  await expect(bar(page, "Mié 23")).toHaveAttribute("aria-label", "Mié 23: Seguidora 1 +2,00, falta 1");
  await photo(page, "sin-dato-con-suma");
});

test("sin operaciones en el periodo", async ({ page, office }) => {
  office.show({ ...scene(), copies: [], accounts: scene().accounts.map((a) => ({ ...a, positions: [] })) });
  office.history = HISTORY.filter((o) => o.opened_at < at(24, 0));
  await open(page);
  await period(page, "Hoy").click();
  await expect(page.locator(".sum")).toHaveText("Hoy0,00 USD");
  await expect(table(page)).toHaveText("Hoy no hay operaciones.");
  await expect(page.locator(".dy")).toHaveCount(0);
  await expect(detail(page)).toHaveText("Aquí verás qué pasó en cada cuenta.");
  await photo(page, "sin-operaciones");
  // Ni con un año entero.
  office.history = [];
  await page.reload();
  await expect(table(page)).toHaveText("El copiador no tiene operaciones guardadas del último año.");
  expect(office.asked.slice(-3)).toEqual([30, 90, 365]);
});

test("5 días pide más atrás solo si hacen falta", async ({ page, office }) => {
  await open(page);
  expect(office.asked).toEqual([30]);
  office.asked.length = 0;
  office.history = [3, 5, 8, 9, 50, 60, 70].map((ago) => operation({ position: `${ago}`, opened_at: at(24 - ago), closed_at: at(24 - ago, 12), profits: [1, 1, 1] }));
  await page.reload();
  await expect(page.locator(".dy em")).toHaveText(["Mié 4 nov", "Mar 15", "Mié 16", "Sáb 19", "Lun 21", "Hoy"].slice(1));
  expect(office.asked).toEqual([30]); // hoy, con las abiertas, y cuatro más
  office.show({ ...scene(), copies: [], accounts: scene().accounts.map((a) => ({ ...a, positions: [] })) });
  await expect(page.locator(".dy em")).toHaveText(["Mié 4 nov", "Mar 15", "Mié 16", "Sáb 19", "Lun 21"]);
  expect(office.asked.at(-1)).toBe(90);
});

test("al cerrarse una operación se vuelve a preguntar, y otra vez hasta tener su resultado", async ({ page, office }) => {
  await open(page);
  await expect(row(page, "Hoy, 10:42")).toContainText("Abierta");
  const waiting: Operation = structuredClone(OPEN[1]);
  waiting.sides.forEach((s) => (s.status = "no_data"));
  office.history = [OPEN[0], waiting, ...HISTORY];
  const state = scene();
  state.accounts.forEach((a, i) => (a.positions = i ? [] : [SELL]));
  state.copies = state.copies.slice(2);
  office.show(state);
  await expect(row(page, "Hoy, 10:42")).toContainText("Sin datoSin datoSin dato");
  await expect(total(page)).toHaveText("+91,85 USD");
  await row(page, "Hoy, 10:42").click();
  await expect(detail(page)).toContainText("Esperando el resultado de Maestra, Seguidora 1 y Seguidora 2.");
  await expect(detail(page)).not.toContainText("No suma");
  await photo(page, "esperando-resultado");
  office.history = [OPEN[0], operation({ position: BUY.id, opened_at: BUY.opened_at!, closed_at: at(24, 11), profits: [14.16, 14.16, 7.08] }), ...HISTORY];
  await expect(row(page, "Hoy, 10:42")).toContainText("+14,16+14,16+7,08");
  await expect(total(page)).toHaveText("+127,25 USD");
});

test("una abierta a mano y cerrada aparece en cuanto se guarda su resultado", async ({ page, office }) => {
  const state = scene();
  state.accounts[1].positions.push(position({ id: "9", side: "sell", opened_at: at(24, 10, 55) }));
  office.show(state);
  await open(page);
  await expect(row(page, "Hoy, 10:55")).toContainText("Abierta a mano");
  office.show(scene());
  await expect(row(page, "Hoy, 10:55")).toHaveCount(0);
  await expect.poll(() => office.asked.length).toBe(2); // el registro aún no sabe nada de ella
  await page.waitForTimeout(500);
  office.history = [...OPEN, foreign({ position: "9", opened_at: at(24, 10, 55), closed_at: at(24, 11, 1), profit: 5 }), ...HISTORY];
  office.fake.stored();
  await expect(row(page, "Hoy, 10:55")).toContainText("+5,00");
  await expect(total(page)).toHaveText("+96,85 USD");
});

test("mientras se recupera el historial no se dice que no haya operaciones", async ({ page, office }) => {
  const state = { ...scene(), copies: [] };
  state.accounts.forEach((a) => Object.assign(a, { positions: [], recovered: false }));
  state.accounts[2].up = false;
  office.show(state);
  office.history = [];
  await page.goto("/historial");
  const waiting = "Recuperando el historial de MT5… Falta conectar Seguidora 2: puede haber operaciones suyas.";
  await expect(table(page)).toHaveText(waiting);
  await expect(page.locator(".sum")).toHaveText("Últimos 5 días–");
  await expect(accounts(page)).not.toContainText("0 operaciones");
  await photo(page, "recuperando");
  for (const name of ["Hoy", "30 días"]) {
    await period(page, name).click();
    await expect(table(page)).toHaveText(waiting);
  }
  // Llega lo de las conectadas: se ve sin que cambie nada más, y se dice lo que aún falta.
  office.history = HISTORY;
  office.fake.stored({ accounts: state.accounts.map((a, i) => ({ ...a, recovered: i < 2 })) });
  await expect(total(page)).toHaveText("+320,95 USD");
  await expect(chart(page)).toContainText("Falta conectar Seguidora 2");
  await period(page, "Hoy").click();
  await expect(chart(page)).toContainText("Falta conectar Seguidora 2");
  await fits(page);
  await photo(page, "recuperado-en-parte");
  office.history = [];
  office.fake.stored();
  await expect(table(page)).toHaveText("Falta conectar Seguidora 2: puede haber operaciones suyas.");
  office.fake.stored({ accounts: state.accounts.map((a) => ({ ...a, up: true, recovered: true })) });
  await expect(table(page)).toHaveText("Hoy no hay operaciones.");
});

test("solo se dice que no hay hasta donde se ha mirado", async ({ page, office, local }) => {
  local.expected = /status of 400/;
  office.show({ ...scene(), copies: [], accounts: scene().accounts.map((a) => ({ ...a, positions: [] })) });
  office.history = [];
  const usual = office.fake.answer;
  office.fake.answer = (request, panel) =>
    request.action === "history" && request.to - request.from > 31 * 86_400_000
      ? { type: "reply", id: request.id, ok: false, error: "No se pudo leer el historial", data: null } : usual(request, panel);
  await page.goto("/historial");
  await expect(alert(page)).toContainText("No se ha podido consultar el historial");
  const known = "El copiador no tiene operaciones guardadas de los últimos 30 días. Más atrás no se ha podido mirar.";
  await expect(table(page)).toHaveText(known);
  await photo(page, "solo-30-dias");
  await office.fake.stop();
  await expect(alert(page)).toContainText("Sin conexión con el coordinador");
  await expect(table(page)).toHaveText(known);
});

test("con el coordinador cerrado toda la noche, lo de ayer no se llama hoy", async ({ page, office }) => {
  await page.clock.install();
  await open(page);
  await office.fake.stop();
  await expect(alert(page)).toHaveCount(1);
  await page.clock.fastForward("14:00:00");
  await expect(row(page, "Jue 24, 09:05")).toContainText("+9,20");
  await expect(page.locator(".dy em")).toHaveText(["Vie 18", "Lun 21", "Mar 22", "Mié 23", "Jue 24"]);
  await expect(detail(page)).toContainText("Jue 24, de 09:05 a 09:41");
  await expect(table(page)).not.toContainText("Hoy");
  await photo(page, "toda-la-noche");
  // De hoy no se sabe nada, ni que no haya.
  await period(page, "Hoy").click();
  await expect(total(page)).toHaveText("–");
  await expect(table(page)).toHaveText("El historial se verá cuando vuelva la conexión.");
});

test("varios cambios seguidos hacen una sola consulta", async ({ page, office }) => {
  await open(page);
  const state = scene();
  for (let n = 0; n < 5; n++) {
    state.accounts[1].positions.push(position({ id: `9${n}`, opened_at: at(24, 10, 58) }));
    office.show(structuredClone(state));
    await page.waitForTimeout(60);
  }
  await expect.poll(() => office.asked.length).toBeGreaterThan(1);
  await page.waitForTimeout(600);
  expect(office.asked).toEqual([30, 30]);
});

test("copias que cerraron antes del periodo, y una que no se sabe si sigue abierta", async ({ page, office }) => {
  const state = scene();
  state.accounts[0].positions[0].opened_at = new Date(2026, 9, 1, 10, 0).getTime();
  state.accounts[1].positions = [];
  Object.assign(state.copies[0], { status: "not_copied", reason: "ClosedInSlave" });
  state.accounts[2].positions = [];
  Object.assign(state.copies[1], { status: "unconfirmed" });
  office.show(state);
  office.history = HISTORY; // de esa no trae nada
  await open(page);
  await expect(row(page, "Jue 1 oct, 10:00")).toContainText("AbiertaCerrada antesSin confirmar");
  await expect(row(page, "Jue 1 oct, 10:00").locator("td").nth(2)).toHaveText("En 2 de 2"); // se copió: la duda es si sigue abierta
  await expect(row(page, "Jue 1 oct, 10:00").locator("td").nth(2)).toHaveClass("mu");
  await fits(page);
  await row(page, "Jue 1 oct, 10:00").click();
  await expect(detail(page)).toHaveText(/Seguidora 1–Cerrada antesSeguidora 2–Sin confirmar.*Abierta en Seguidora 1.*Abierta en Seguidora 2/);
  await expect(detail(page)).not.toContainText("Falta el resultado");
  // Y si el historial la da por abierta, igual.
  office.history = [OPEN[1], ...HISTORY];
  office.fake.stored();
  await expect(row(page, "Hoy, 10:42")).toContainText("AbiertaSin confirmar");
  // Una recién enviada, de la que solo sabe el historial.
  const sent = operation({ position: "7", opened_at: at(24, 11), closed_at: null });
  sent.sides[2].position = null;
  office.history = [sent, ...HISTORY];
  office.fake.stored();
  await row(page, "Hoy, 11:00").click();
  await expect(row(page, "Hoy, 11:00")).toHaveClass("on");
  await expect(row(page, "Hoy, 11:00").getByRole("button")).toHaveAttribute("aria-pressed", "true");
  await expect(row(page, "Hoy, 11:00").locator("td").last()).toHaveText("Sin confirmar");
  await expect(row(page, "Hoy, 11:00").locator("td").nth(2)).toHaveText("1 sin confirmar");
  await expect(detail(page)).toHaveText(/Seguidora 20,01Sin confirmar.*Sin confirmar en Seguidora 2/);
  await photo(page, "sin-confirmar");
  sent.sides[1].position = null;
  office.fake.stored();
  await expect(row(page, "Hoy, 11:00").locator("td").nth(2)).toHaveText("Sin confirmar");
  // Lo que falta por confirmar no tapa la que no se copió.
  Object.assign(sent.sides[1], { status: "not_copied", reason: "Broker" });
  office.fake.stored();
  await expect(row(page, "Hoy, 11:00").locator("td").nth(2)).toHaveText("En 0 de 2, 1 sin confirmar");
  await expect(row(page, "Hoy, 11:00").locator("td").nth(2)).toHaveClass("wa");
  await fits(page);
  await photo(page, "no-copiada-y-sin-confirmar");
});

test("una respuesta vieja nunca pisa a la nueva", async ({ page, office }) => {
  const late: (() => void)[] = [];
  const usual = office.fake.answer;
  office.fake.answer = (request, panel) => {
    if (request.action !== "history") return usual(request, panel);
    const reply = usual(request, panel)!;
    late.push(() => panel.send(reply));
    return null;
  };
  await page.goto("/historial");
  await expect(table(page)).toHaveText("Consultando el historial…");
  await expect(total(page)).toHaveText("–");
  await expect.poll(() => late.length).toBe(1);
  await photo(page, "consultando");
  // Cambia algo antes de que conteste: se pregunta otra vez, y la primera llega la última.
  office.history = [...OPEN, operation({ position: "1", opened_at: at(24, 8), closed_at: at(24, 9), profits: [1, 1, 1] })];
  const state = scene();
  state.accounts[1].positions.push(position({ id: "8", opened_at: at(24, 10, 58) }));
  office.show(state);
  await expect.poll(() => late.length).toBe(2);
  late[1]();
  await expect(total(page)).toHaveText("+3,00 USD");
  late[0]();
  await page.waitForTimeout(300);
  await expect(total(page)).toHaveText("+3,00 USD");
});

test("sin coordinador se conserva lo último, atenuado, y al volver se pregunta otra vez", async ({ page, office }) => {
  await open(page);
  await office.fake.stop();
  await expect(alert(page)).toHaveText("Sin conexión con el coordinador. Las cifras son las últimas que llegaron. Si está cerrado, ábrelo: el panel se conecta solo.");
  for (const box of [".sum", ".bx", ".tb", ".rt > *"]) await expect(page.locator(box).first(), box).toHaveCSS("opacity", "0.45");
  await expect(total(page)).toHaveText("+91,85 USD");
  await photo(page, "historial-sin-coordinador");
  office.history = [...OPEN, ...HISTORY.slice(1)];
  await office.fake.listen();
  await expect(alert(page)).toHaveCount(0);
  await expect(total(page)).toHaveText("+68,85 USD");
  await expect(page.locator(".bx")).toHaveCSS("opacity", "1");
  // Abierta sin coordinador: no parece que no haya operaciones.
  await office.fake.stop();
  await page.reload();
  await expect(alert(page)).toHaveCount(1);
  await expect(page.getByText("No hay operaciones")).toHaveCount(0);
});

test("si la consulta falla se dice, se conserva lo anterior y se reintenta", async ({ page, office, local }) => {
  local.expected = /status of 400/;
  const usual = office.fake.answer;
  let broken = true;
  office.fake.answer = (request, panel) =>
    broken && request.action === "history" ? { type: "reply", id: request.id, ok: false, error: "No se pudo leer el historial", data: null } : usual(request, panel);
  await page.goto("/historial");
  const failed = "No se ha podido consultar el historial: No se pudo leer el historial. Se vuelve a intentar cada 3 segundos.";
  await expect(alert(page)).toHaveText(failed);
  await expect(table(page)).toHaveText("Sin datos del historial.");
  await expect(total(page)).toHaveText("–");
  await photo(page, "consulta-fallida-sin-datos");
  broken = false;
  await expect(total(page)).toHaveText("+91,85 USD");
  await expect(alert(page)).toHaveCount(0);
  broken = true;
  const state = scene();
  state.accounts[1].positions.push(position({ id: "8", opened_at: at(24, 10, 58) }));
  office.show(state);
  await expect(alert(page)).toHaveText(`${failed} Lo que ves es lo último que llegó.`);
  await expect(total(page)).toHaveText("+91,85 USD");
  await expect(page.locator(".bx")).toHaveCSS("opacity", "0.45");
  await expect(alert(page)).toHaveCSS("opacity", "1");
  await photo(page, "consulta-fallida");
});

test("10 seguidoras: dos barras por día, y cada cuenta en su detalle", async ({ page, office }) => {
  const names = Array.from({ length: 8 }, (_, i) => `${2003 + i}`);
  const state = scene();
  state.accounts.push(...names.map((name, i) => ({ ...state.accounts[1], account: name, name: `Seguidora ${i + 3}`, positions: [] })));
  office.show(state);
  office.history = [...OPEN, ...HISTORY].map((op) => ({
    ...op, sides: [...op.sides, ...names.map((name) => side({ ...op.sides[1], account: name, position: `${name}-${op.position}`, status: op.sides[1].status === "open" ? "no_data" : op.sides[1].status }))],
  }));
  await open(page);
  await expect(total(page)).toHaveText("+406,25 USD"); // 91,85 + 8 × 39,30
  await expect(page.locator(".dy i")).toHaveCount(10);
  await expect(table(page).locator("th")).toHaveText(["Abierta", "Operación", "Copia", "Maestra", "10 seguidoras"]);
  await expect(row(page, "Mié 23, 09:47")).toContainText("En 10 de 10+15,10+143,45");
  await expect(row(page, "Hoy, 10:42").locator("td").last()).toHaveText("2 abiertas, 8 sin dato");
  await bar(page, "Mié 23").hover();
  await expect(page.locator(".tip span")).toHaveCount(22);
  await photo(page, "historial-10-seguidoras", false);
  await expect(page.locator(".tip")).toBeInViewport({ ratio: 1 });
  await period(page, "30 días").click();
  await expect(page.locator(".dy i")).toHaveCount(44);
  await photo(page, "10-seguidoras-30-dias");
  await summary(page, "Seguidora 5").click();
  await expect(table(page).locator("th")).toHaveText(["Abierta", "Operación", "Copia", "Maestra", "Seguidora 5"]);
  await expect(row(page, "Mié 23, 09:47")).toContainText("+15,10+15,10");
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true);
  await photo(page, "10-seguidoras-una");
  // Tres sin copiar y dos sin confirmar.
  const mixed = structuredClone(office.history.find((op) => op.opened_at === at(23, 9, 47))!);
  Object.assign(mixed, { position: "mixta", opened_at: at(23, 9, 48) });
  mixed.sides.forEach((s, i) => Object.assign(s, { position: `mixta-${i}` }, i > 7 ? { status: "not_copied", position: null, profit: null, closed_at: null, reason: "Broker" }
    : i > 5 ? { status: "open", position: null, profit: null, closed_at: null } : {}));
  office.history = [mixed, ...office.history];
  office.fake.stored();
  await summary(page, "Todas las cuentas").click();
  await expect(row(page, "Mié 23, 09:48").first().locator("td").nth(2)).toHaveText("En 5 de 10, 2 sin confirmar");
  expect(await table(page).evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  await photo(page, "10-seguidoras-sin-confirmar");
  // Una cerró al día siguiente.
  office.history = office.history.map((op) => (op.opened_at === at(23, 9, 47)
    ? { ...op, sides: op.sides.map((s) => (s.account === "2005" ? { ...s, closed_at: at(24, 8) } : s)) } : op));
  office.fake.stored();
  await summary(page, "Todas las cuentas").click();
  await expect(row(page, "Mié 23, 09:47").first().locator("td").last()).toHaveText("+15,10, 9 en otro día");
  await expect(row(page, "Mié 23, 09:47").last().locator("td").last()).toHaveText("+128,35, 1 en otro día");
});

test("al pasar la medianoche, lo cerrado deja de ser de hoy y lo abierto sigue siéndolo", async ({ page, office }) => {
  office.show({ ...scene(), at: new Date(2026, 11, 24, 23, 59, 57).getTime() });
  await open(page);
  await period(page, "Hoy").click();
  await expect(total(page)).toHaveText("+23,00 USD");
  await expect(total(page)).toHaveText("0,00 USD"); // solo con latidos
  await expect(table(page).locator("tbody tr")).toHaveText([/^Jue 24, 10:51/, /^Jue 24, 10:42/]);
  expect(office.asked.length).toBeGreaterThanOrEqual(2);
});

test("de una abierta se va a Operar, con esa misma a la vista", async ({ page }) => {
  await open(page);
  await expect(detail(page).getByRole("link")).toHaveCount(0);
  await row(page, "Hoy, 10:42").click();
  await expect(detail(page)).toHaveText(/Hoy, abierta a las 10:42.*Entrada3\.644,02Cómo se copió.*\+0,38 sAbierta en Seguidora 2Ver en Operar$/);
  await photo(page, "abierta-copiada");
  await row(page, "Hoy, 10:51").click();
  await detail(page).getByRole("link", { name: "Ver en Operar" }).click();
  await expect(page.locator(".ch")).toContainText("Entrada3.651,10");
  await expect(page.getByRole("link", { name: "Operar", exact: true })).toHaveAttribute("aria-current", "page");
});

test("la no copiada de otro día, y cifras largas que caben", async ({ page, office }) => {
  await open(page);
  await row(page, "Mar 22, 15:20").click();
  await expect(detail(page)).toHaveText(/Mar 22, de 15:20 a 15:51.*Salida3\.629,90Por qué no se copió/);
  await photo(page, "no-copiada");
  const big = operation({ position: "1", opened_at: at(23), closed_at: at(23, 11), profits: [-123456.78, 123456.78, 98765.43] });
  const old = operation({ position: "2", opened_at: at(1), closed_at: at(1, 11), profits: [1, 1, 1] });
  Object.assign(old, { account: account.old, sides: old.sides.slice(1) });
  office.history = [big, old];
  await page.reload();
  await expect(total(page)).toHaveText("+98.767,43 USD");
  await expect(row(page, "Mar 1, 10:00")).toContainText("En 2 de 2–+1,00+1,00"); // de otra maestra
  await row(page, "Mar 1, 10:00").click();
  await expect(detail(page)).toContainText("Entrada3.600,00Salida3.601,00"); // los de la primera copia
  await row(page, "Mié 23, 10:00").click();
  await expect(row(page, "Mié 23, 10:00").locator("td span")).toHaveClass(["dn", "up", "up"]);
  await expect(detail(page).locator(".mini td span")).toHaveClass(["dn", "up", "up"]);
  await fits(page);
  await photo(page, "cifras-largas");
});
