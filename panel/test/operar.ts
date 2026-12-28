import { expect, type Page } from "@playwright/test";

/** Lo que se busca en la pantalla Operar. */
export const account = (page: Page, name: string) => page.getByRole("region", { name: "Cuentas" }).getByRole("button", { name });
export const trade = (page: Page, name: string) => page.getByRole("row", { name });
export const shown = (page: Page) => page.getByRole("region", { name: "Operación mostrada" });
export const side = (page: Page) => page.getByRole("region", { name: "Cuenta elegida" });
export const alert = (page: Page) => page.locator("p[role=alert]");

export async function open(page: Page, bars = 70): Promise<void> {
  await page.goto("/");
  await expect(page.locator(".chart rect")).toHaveCount(bars);
}

/** Ni la página ni lo que haya en `boxes` necesitan desplazarse. */
export async function fits(page: Page, boxes = ".list, .cb, .rt, .two .box:first-child"): Promise<void> {
  const over = await page.evaluate((boxes) => [document.documentElement, ...document.querySelectorAll(boxes)]
    .filter((e) => e.scrollHeight > e.clientHeight || e.scrollWidth > e.clientWidth).map((e) => e.className || e.tagName), boxes);
  expect(over).toEqual([]);
}
