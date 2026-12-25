import { CHAT_ERRORS } from "@/assistant/errors";

import { expect, test } from "./e2e";

test("sin clave el asistente se abre, y al preguntar dice lo que falta", async ({ page, office, local }) => {
  local.expected = /status of 503/;
  await page.goto("/asistente");
  await page.getByRole("textbox").fill("¿Cómo voy esta semana?");
  await page.keyboard.press("Enter");
  await expect(page.getByText(CHAT_ERRORS.missing_key)).toBeVisible();
  // Al recargar no queda nada de la conversación.
  await page.reload();
  await expect(page.getByRole("textbox")).toBeVisible();
  await expect(page.getByText("¿Cómo voy esta semana?")).toHaveCount(0);
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain("semana");
  expect(office.orders.asked).toEqual([]);
});

test("otra web no puede preguntar al asistente", async ({ request }) => {
  const ask = (headers: Record<string, string>) => request.post("/api/chat", { headers, data: { messages: [] } });
  expect((await ask({ origin: "http://127.0.0.1:7801" })).status()).toBe(503); // pasa, y falta la clave
  const others: Record<string, string>[] = [{}, { origin: "https://malo.example" }, { origin: "http://127.0.0.1:7801", "sec-fetch-site": "cross-site" }];
  for (const headers of others) {
    expect((await ask(headers)).status(), JSON.stringify(headers)).toBe(403);
  }
});
