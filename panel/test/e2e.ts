import { join } from "node:path";
import { test as base, expect, type Page } from "@playwright/test";

import type { Candle, Operation, PanelState } from "@/lib/types";

import { CONTROL, PORT } from "./e2e-config";
import { FakeCoordinator } from "./fake-coordinator";
import { FakeOrders } from "./fake-orders";
import { FakeSettings } from "./fake-settings";
import { answered, HISTORY, OPEN } from "./history";
import { candles as usual, scene } from "./scenes";

type Office = {
  fake: FakeCoordinator;
  /** Lo que verá la página, ya abierta o por abrir. Las velas, iguales para todos o por símbolo. */
  show: (state: PanelState, candles?: Candle[] | Record<string, Candle[]>) => void;
  /** El registro del coordinador, y los días de cada consulta que ha atendido. */
  history: Operation[];
  /** Lo que se pide a las cuentas, y cómo contestan. */
  orders: FakeOrders;
  /** Las pausas, los lotajes y los símbolos que se cambian. */
  settings: FakeSettings;
  asked: number[];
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
    const reply = { type: "reply", ok: true, error: null, data: null };
    fake.answer = (request, panel) => {
      const { id, action, symbols, from, to } = request;
      if (["move", "close", "close_copy"].includes(action)) return office.orders.receive(request, panel);
      if (["pause", "lot", "symbol"].includes(action)) return office.settings.receive(request, panel);
      if (action === "chart") draw(symbols);
      if (action !== "history") return { ...reply, id };
      office.asked.push(Math.round((to - from) / 86_400_000));
      return { ...reply, id, data: answered(office.history, from, to) };
    };
    const show: Office["show"] = (state, next = usual(3649.5)) => {
      candles = next;
      fake.state = state;
      fake.panel()?.send({ ...state, type: "state" });
      draw(state.symbols.map((s) => s.name));
    };
    const office: Office = { fake, show, history: [...OPEN, ...HISTORY], asked: [], orders: new FakeOrders(fake), settings: new FakeSettings(fake) };
    show(scene());
    await use(office);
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
export async function photo(page: Page, name: string, aside = true): Promise<void> {
  if (!process.env.CAPTURAS) return;
  await page.evaluate(() => document.fonts.ready);
  if (aside) await page.mouse.move(640, 5);
  await page.screenshot({ path: join(process.env.CAPTURAS, `panel-${name}.png`) });
}

export { expect };
