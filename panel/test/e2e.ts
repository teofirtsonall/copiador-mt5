import { join } from "node:path";
import { test as base, expect, type Page } from "@playwright/test";

import type { Candle, PanelState } from "@/lib/types";

import { PORT } from "./e2e-config";
import { FakeCoordinator } from "./fake-coordinator";
import { candles as usual, scene } from "./scenes";

type Office = {
  fake: FakeCoordinator;
  /** Lo que verá la página, ya abierta o por abrir. */
  show: (state: PanelState, candles?: Candle[]) => void;
};

export const test = base.extend<{ office: Office; local: void }, { fake: FakeCoordinator }>({
  fake: [async ({}, use) => {
    const fake = new FakeCoordinator();
    fake.port = PORT;
    await fake.listen();
    await use(fake);
    await fake.stop();
  }, { scope: "worker" }],

  office: [async ({ fake }, use) => {
    let candles: Candle[] = [];
    const draw = (symbols: string[]) => {
      for (const symbol of symbols) fake.panel()?.send({ type: "candles", symbol, reset: true, candles });
    };
    fake.answer = ({ id, action, symbols }) => {
      if (action === "chart") draw(symbols);
      return { type: "reply", id, ok: true, error: null, data: null };
    };
    const show: Office["show"] = (state, next = usual(3649.5)) => {
      candles = next;
      fake.state = state;
      fake.panel()?.send({ ...state, type: "state" });
      draw(state.symbols.map((s) => s.name));
    };
    show(scene());
    await use({ fake, show });
    // Una prueba puede haberlo parado o hecho rechazar.
    await fake.stop();
    fake.panels.length = 0;
    fake.refusal = null;
    await fake.listen();
  }, { auto: true }],

  // Nada sale de este PC, y la página no da errores.
  local: [async ({ page }, use) => {
    const wrong: string[] = [];
    page.on("request", (r) => {
      const { protocol, host } = new URL(r.url());
      if (protocol !== "data:" && host !== "127.0.0.1:7801") wrong.push(r.url());
    });
    page.on("pageerror", (e) => wrong.push(String(e)));
    page.on("console", (m) => { if (m.type() === "error") wrong.push(m.text()); });
    await use();
    expect(wrong).toEqual([]);
  }, { auto: true }],
});

/** Con CAPTURAS, guarda ahí la pantalla para compararla con el boceto. */
export async function photo(page: Page, name: string): Promise<void> {
  if (!process.env.CAPTURAS) return;
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(640, 5);
  await page.screenshot({ path: join(process.env.CAPTURAS, `panel-${name}.png`) });
}

export { expect };
