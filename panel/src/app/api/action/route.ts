import { z } from "zod";

import { validSymbol } from "@/lib/setting";
import { send } from "@/server/command";
import { failed, PanelError, refuse } from "@/server/error";

const MAX_BODY = 8 * 1024;

/** Una cuenta o una posición: un entero de 64 bits, escrito como lo escribe el coordinador. */
const Id = z.string().refine((id) => /^[1-9]\d{0,19}$/.test(id) && BigInt(id) < BigInt(2) ** BigInt(64));
const Name = z.string().refine(validSymbol);
/** Cero quita el SL o el TP. */
const Level = z.number().nonnegative().max(1e10);

// Un campo de más se rechaza: puede ser uno mal escrito, y se haría otra cosa. Los precios los comprueba el coordinador.
const Actions = z.union([
  z.strictObject({ action: z.literal("chart"), symbols: z.array(Name).max(8) }),
  z
    .strictObject({ action: z.literal("move"), position: Id, sl: Level.optional(), tp: Level.optional() })
    .refine(({ sl, tp }) => sl !== undefined || tp !== undefined),
  z.strictObject({ action: z.literal("close"), position: Id }),
  z.strictObject({ action: z.literal("close_copy"), position: Id, account: Id }),
  z.strictObject({ action: z.literal("pause"), account: Id.nullable(), paused: z.boolean() }),
  z.strictObject({ action: z.literal("lot"), account: Id, mode: z.enum(["same", "proportional"]) }),
  z.strictObject({ action: z.literal("lot"), account: Id, mode: z.literal("multiplier"), factor: z.number().positive().max(100) }),
  /** `aliases` son todos: en las cuentas que no están se llama igual. */
  z.strictObject({ action: z.literal("symbol"), name: Name, max_deviation: z.number().positive().max(1e6), aliases: z.record(Id, Name) }),
]);

export async function POST(request: Request) {
  try {
    const action = Actions.safeParse(await readJson(request));
    return action.success ? Response.json(await send(action.data)) : refuse("No se entiende la petición", 400);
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
