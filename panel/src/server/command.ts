import "server-only";

import type { Action, LiveMessage, Reply } from "@/lib/types";

import { sharedLink } from "./link";

// La única conexión que puede dar órdenes. Lleva también lo que ven las pestañas, porque
// elegir gráficas y saber cómo acabó una orden no se puede en la de solo lectura.

export async function send(action: Action): Promise<Reply> {
  const link = sharedLink("command");
  await link.settled();
  return link.request(action);
}

/** Lo que va pasando, empezando por lo que ya se sabe. Devuelve cómo dejar de escuchar. */
export function live(f: (m: LiveMessage) => void, symbol?: string): () => void {
  return sharedLink("command").subscribe(f, symbol);
}
