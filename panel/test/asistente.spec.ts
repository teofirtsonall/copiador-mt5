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

test("la página reenvía solo texto y consultas, también tras una respuesta cortada", async ({ page, local }) => {
  const sent: { messages: { role: string; parts: { type: string; state?: string }[] }[] }[] = [];
  const call = (id: string) => [{ type: "start" }, { type: "start-step" }, { type: "reasoning-start", id: "r" }, { type: "reasoning-delta", id: "r", delta: "Pienso" }, { type: "reasoning-end", id: "r" },
    { type: "tool-input-available", toolCallId: id, toolName: "resultados", input: { desde: "2026-12-21", hasta: "2026-12-24" } }];
  const rest = [{ type: "tool-output-available", toolCallId: "c1", output: { total: 1 } }, { type: "finish-step" }, { type: "start-step" }, { type: "text-start", id: "0" },
    { type: "text-delta", id: "0", delta: `root = Text("Vas bien")` }, { type: "text-end", id: "0" }, { type: "finish-step" }, { type: "finish" }];
  const answers = [[...call("c1"), ...rest], call("c2")];
  await page.route("**/api/chat", (route) => {
    sent.push(route.request().postDataJSON());
    const events = answers[sent.length - 1];
    return events ? route.fulfill({ contentType: "text/event-stream", body: `${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")}data: [DONE]\n\n` }) : route.fallback();
  });
  local.expected = /status of 503/; // la tercera ya llega al panel, que no tiene clave
  await page.goto("/asistente");
  for (const text of ["Primera", "Segunda", "Tercera"]) {
    await page.getByRole("textbox").fill(text);
    await page.keyboard.press("Enter");
    await expect.poll(() => sent.at(-1)?.messages.at(-1)?.parts).toEqual([{ type: "text", text }]);
    await page.waitForTimeout(500);
  }
  expect(sent[2].messages.flatMap((m) => m.parts.map((p) => [m.role, p.type, p.state].filter(Boolean).join(" ")))).toEqual([
    "user text", "assistant dynamic-tool output-available", "assistant text", "user text", "assistant dynamic-tool input-available", "user text",
  ]);
});

test("otra web no puede preguntar al asistente", async ({ request }) => {
  const ask = (headers: Record<string, string>) => request.post("/api/chat", { headers, data: { messages: [] } });
  expect((await ask({ origin: "http://127.0.0.1:7801" })).status()).toBe(503); // pasa, y falta la clave
  const others: Record<string, string>[] = [{}, { origin: "https://malo.example" }, { origin: "http://127.0.0.1:7801", "sec-fetch-site": "cross-site" }];
  for (const headers of others) {
    expect((await ask(headers)).status(), JSON.stringify(headers)).toBe(403);
  }
});
