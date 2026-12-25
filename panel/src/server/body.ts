import "server-only";

import { PanelError } from "./error";

/** Deja de leer en cuanto se pasa del límite: `Content-Length` puede faltar. */
export async function readJson(request: Request, max: number): Promise<unknown> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of (request.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += part.length;
    if (size > max) throw new PanelError("La petición es demasiado larga", 413);
    parts.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw new PanelError("No se entiende la petición", 400);
  }
}
