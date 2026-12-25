import type { NextRequest } from "next/server";

import { refuse } from "@/server/error";
import { placeOf } from "@/server/refs";

/** Qué operación es una referencia del asistente. Solo contesta a la propia página: lo comprueba `proxy.ts`. */
export function GET(request: NextRequest) {
  const data = placeOf(request.nextUrl.searchParams.get("ref") ?? "");
  return data ? Response.json({ ok: true, error: null, data }) : refuse("No se encuentra esa operación", 404);
}
