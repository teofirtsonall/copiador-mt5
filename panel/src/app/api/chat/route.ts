import { join } from "node:path";

import { createOpenAI } from "@ai-sdk/openai";
import { convertToModelMessages, createUIMessageStreamResponse, type ModelMessage, stepCountIs, streamText, toUIMessageStream } from "ai";
import { z } from "zod";

import { CHAT_ERRORS, type ChatError, chatError } from "@/assistant/errors";
import { systemPrompt } from "@/assistant/prompt";
import { tools } from "@/assistant/queries";
import { unwrapped } from "@/lib/program";
import { readJson } from "@/server/body";
import { PanelError } from "@/server/error";

export const runtime = "nodejs";

/** Lo elige el servidor: lo que mande el navegador no cuenta. */
const MODEL = "google/gemini-4-hydrogen-free";

/** Una consulta de 200 operaciones ocupa unos 140 KB, y va otra vez con cada pregunta: caben decenas. */
const MAX_BODY = 4 * 1024 * 1024;

// Lo que manda la página: texto y consultas, con lo que contestaron. Cualquier otra parte se rechaza, y los campos de más se quitan.
const Text = z.object({ type: z.literal("text"), text: z.string() });
const Call = z.object({
  type: z.literal("dynamic-tool"),
  toolName: z.string(),
  toolCallId: z.string(),
  state: z.enum(["input-available", "output-available", "output-error"]),
  /** Los argumentos que el modelo escribió mal llegan como texto, y el Gateway espera un objeto. */
  input: z.record(z.string(), z.unknown()).catch({}),
  output: z.unknown().optional(),
  errorText: z.string().optional(),
});
const Body = z.object({ messages: z.array(z.object({ role: z.enum(["user", "assistant"]), parts: z.array(z.discriminatedUnion("type", [Text, Call])) })).min(1) });

const keyOf = () => process.env.THESYS_API_KEY?.trim();

/** Si se puede preguntar y, si no, en qué archivo va la clave. */
export function GET() {
  return Response.json({ ready: Boolean(keyOf()), file: join(process.cwd(), ".env") });
}

export async function POST(request: Request) {
  // Se mira en cada petición, y no al cargar: sin clave el panel compila y arranca igual.
  const apiKey = keyOf();
  if (!apiKey) return refuse("missing_key", 503);
  let messages: ModelMessage[] | null;
  try {
    messages = await readMessages(request);
  } catch (error) {
    return error instanceof PanelError && error.status === 413 ? refuse("too_long", 413) : refuse("bad_request", 400);
  }
  if (!messages) return refuse("bad_request", 400);

  const result = streamText({
    // Chat Completions no guarda hilos: la conversación va entera en cada petición.
    model: createOpenAI({ baseURL: "https://api.thesys.dev/v1", apiKey }).chat(MODEL),
    system: systemPrompt(new Date()),
    messages,
    tools,
    stopWhen: stepCountIs(5),
    // El Gateway ya reintenta; un rechazo por cupo debe verse enseguida.
    maxRetries: 0,
    reasoning: "low",
    abortSignal: request.signal,
    // Por defecto se escribiría el error entero, con la conversación.
    onError: ({ error }) => console.error(`[asistente] ${chatError(error)}`),
  });
  return createUIMessageStreamResponse({
    stream: toUIMessageStream({ stream: result.stream, onError: (error) => CHAT_ERRORS[chatError(error)] }),
  });
}

/** La conversación, que solo tiene la página. Nada si está mal o trae instrucciones propias. */
async function readMessages(request: Request): Promise<ModelMessage[] | null> {
  const body = Body.safeParse(await readJson(request, MAX_BODY));
  if (!body.success) return null;
  const messages = body.data.messages.map(({ role, parts }) => ({
    role,
    // Una herramienta que el modelo se inventó se olvida: rechazarla dejaría la conversación sin salida.
    parts: parts.filter((p) => p.type === "text" || Object.hasOwn(tools, p.toolName))
      .map((p) => (role === "assistant" && p.type === "text" ? { ...p, text: unwrapped(p.text) } : p)),
  }));
  // Al parar la respuesta en mitad de una consulta, la página conserva la llamada sin resultado, y el modelo no la admite.
  const list = await convertToModelMessages(messages as Parameters<typeof convertToModelMessages>[0], { ignoreIncompleteToolCalls: true });
  return list.at(-1)?.role === "user" ? list : null;
}

const refuse = (code: ChatError, status: number) => Response.json({ error: { code, message: CHAT_ERRORS[code] } }, { status });
