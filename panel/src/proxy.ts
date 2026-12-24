import type { NextRequest } from "next/server";

import { allowed } from "@/server/guard";

// Sin `matcher`: también las páginas, los archivos y las rutas de la plantilla.
export function proxy(request: NextRequest) {
  const { headers, method, nextUrl } = request;
  const ok = allowed({
    host: headers.get("host"),
    origin: headers.get("origin"),
    secFetchSite: headers.get("sec-fetch-site"),
    path: nextUrl.pathname,
    method,
  });
  if (!ok) return new Response("Petición no permitida", { status: 403 });
}
