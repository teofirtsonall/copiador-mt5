import type { Reply } from "@/lib/order";
import type { Action } from "@/lib/types";

/** Lo que se espera al panel. Él contesta antes: espera 5 s a tener conexión y 5 s al coordinador. */
const REPLY_MS = 12_000;

/** No se repite nunca: sin respuesta no se sabe si se hizo. `advice`: qué hacer entonces. */
export async function post(asked: Action, advice = ""): Promise<Reply> {
  try {
    const response = await fetch("/api/action", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(asked), signal: AbortSignal.timeout(REPLY_MS),
    });
    const { id, ok, error } = await response.json();
    return { id: typeof id === "string" ? id : null, ok: ok === true, error, unknown: response.status >= 500 && response.status !== 503 };
  } catch {
    return { id: null, ok: false, error: `El panel no responde y no se sabe si se ha hecho.${advice}`, unknown: true };
  }
}
