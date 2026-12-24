import { join } from "node:path";
import { test as base, expect, type Page } from "@playwright/test";

import type { Candle, PanelState } from "@/lib/types";

import { CONTROL, PORT } from "./e2e-config";
import { FakeCoordinator } from "./fake-coordinator";
import { candles as usual, scene } from "./scenes";

type Office = {
  fake: FakeCoordinator;
  /** Lo que verá la página, ya abierta o por abrir. Las velas, iguales para todos o por símbolo. */
  show: (state: PanelState, candles?: Candle[] | Record<string, Candle[]>) => void;
};
/** Errores de la consola que la prueba provoca. */
type Local = { expected?: RegExp };

export const test = base.extend<{ office: Office; local: Local }, { fake: FakeCoordinator }>({
  fake: [async ({}, use) => {
    const fake = new FakeCoordinator();
    fake.port = PORT;
    await fake.listen();
    await use(fake);
    await fake.stop();
  }, { scope: "worker" }],

  office: [async ({ fake }, use) => {
    let candles: Candle[] | Record<string, Candle[]> = [];
    const draw = (symbols: string[]) => {
      for (const symbol of symbols) {
        const own = Array.isArray(candles) ? candles : candles[symbol];
        if (own) fake.panel()?.send({ type: "candles", symbol, reset: true, candles: own });
      }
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
    const local: Local = {};
    page.on("request", (r) => {
      const { protocol, host } = new URL(r.url());
      if (protocol !== "data:" && host !== "127.0.0.1:7801") wrong.push(r.url());
    });
    page.on("pageerror", (e) => wrong.push(String(e)));
    page.on("console", (m) => { if (m.type() === "error" && !local.expected?.test(m.text())) wrong.push(m.text()); });
    await use(local);
    expect(wrong).toEqual([]);
  }, { auto: true }],
});

/** Para o arranca el panel de verdad, no el coordinador. */
export const server = (what: "stop" | "start") => fetch(`http://127.0.0.1:${CONTROL}/${what}`);

/** Con CAPTURAS, guarda ahí la pantalla para compararla con el boceto. */
export async function photo(page: Page, name: string): Promise<void> {
  if (!process.env.CAPTURAS) return;
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(640, 5);
  await page.screenshot({ path: join(process.env.CAPTURAS, `panel-${name}.png`) });
}

export { expect };
