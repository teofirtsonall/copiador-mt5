import { z } from "zod";

import { send } from "@/server/command";
import { failed, PanelError, refuse } from "@/server/error";
import { validSymbol } from "@/server/link";

const MAX_BODY = 8 * 1024;

const Chart = z.strictObject({ action: z.literal("chart"), symbols: z.array(z.string().refine(validSymbol)).max(8) });
const LATER = ["move", "close", "close_copy", "pause", "lot", "symbol"];

export async function POST(request: Request) {
  try {
    const body = await readJson(request);
    const action = Chart.safeParse(body);
    if (action.success) return Response.json(await send(action.data));
    const name = (body as { action?: unknown } | null)?.action;
    return refuse(LATER.includes(name as string) ? "Aún no disponible" : "No se entiende la petición", 400);
  } catch (error) {
    return failed(error);
  }
}

/** Deja de leer en cuanto se pasa del límite: `Content-Length` puede faltar. */
async function readJson(request: Request): Promise<unknown> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of (request.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += part.length;
    if (size > MAX_BODY) throw new PanelError("La petición es demasiado larga", 413);
    parts.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw new PanelError("No se entiende la petición", 400);
  }
}
