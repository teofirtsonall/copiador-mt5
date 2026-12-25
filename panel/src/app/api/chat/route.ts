import { createOpenAI } from "@ai-sdk/openai";
import { convertToModelMessages, createUIMessageStreamResponse, type ModelMessage, stepCountIs, streamText, toUIMessageStream, type UIMessage } from "ai";

import { CHAT_ERRORS, type ChatError, chatError } from "@/assistant/errors";
import { systemPrompt } from "@/assistant/prompt";
import { tools } from "@/assistant/queries";

export const runtime = "nodejs";

/** Lo elige el servidor: lo que mande el navegador no cuenta. */
const MODEL = "google/gemini-4-hydrogen-free";

export async function POST(request: Request) {
  // Se mira en cada petición, y no al cargar: sin clave el panel compila y arranca igual.
  const apiKey = process.env.THESYS_API_KEY?.trim();
  if (!apiKey) return refuse("missing_key", 503);
  const messages = await readMessages(request);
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
  try {
    const { messages } = (await request.json()) as { messages: UIMessage[] };
    if (!messages.every((m) => m.role === "user" || m.role === "assistant")) return null;
    const list = await convertToModelMessages(messages);
    return list.at(-1)?.role === "user" ? list : null;
  } catch {
    return null;
  }
}

const refuse = (code: ChatError, status: number) => Response.json({ error: { code, message: CHAT_ERRORS[code] } }, { status });
