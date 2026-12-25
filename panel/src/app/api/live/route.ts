import type { NextRequest } from "next/server";

import { validSymbol } from "@/lib/setting";
import type { LiveMessage } from "@/lib/types";
import { live } from "@/server/command";
import { PanelError, refuse, unexpected } from "@/server/error";

/** Lo que puede acumular una pestaña que no lee. Al pasarse se corta: al volver, el navegador reconecta. */
const MAX_WAITING = 1024 * 1024;

export function GET(request: NextRequest) {
  const symbol = request.nextUrl.searchParams.get("symbol") ?? undefined;
  if (symbol !== undefined && !validSymbol(symbol)) return refuse("Ese símbolo no se puede mostrar", 400);

  const encoder = new TextEncoder();
  let leave = () => {};
  let ended = false;
  const end = (finish = () => {}) => {
    if (ended) return;
    ended = true;
    leave();
    finish();
  };
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        const send = (message: LiveMessage) => {
          if (ended) return;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(message)}\n\n`));
          // Un error, y no un cierre, para soltar lo acumulado. Next no registra los `AbortError`.
          if (controller.desiredSize! <= 0) end(() => controller.error(new DOMException("No lee", "AbortError")));
        };
        try {
          leave = live(send, symbol);
        } catch (error) {
          // Como mensaje y no como error HTTP: así el navegador lo enseña y vuelve a intentarlo.
          const reason = error instanceof PanelError ? error.message : unexpected(error);
          send({ type: "connection", status: "down", reason });
          return end(() => controller.close());
        }
        if (ended) return leave(); // se pasó con lo primero, antes de saber cómo irse
        const gone = () => end(() => controller.close());
        if (request.signal.aborted) gone();
        else request.signal.addEventListener("abort", gone, { once: true });
      },
      cancel: () => end(),
    },
    new ByteLengthQueuingStrategy({ highWaterMark: MAX_WAITING }),
  );
  return new Response(body, {
    // `no-transform`: comprimido, cada mensaje esperaría a los siguientes.
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform" },
  });
}
