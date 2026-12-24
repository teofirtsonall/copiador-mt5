import "server-only";

import type { Operation, PanelState } from "@/lib/types";

import { PanelError } from "./error";
import { sharedLink } from "./link";

// Las consultas. Su conexión es de solo lectura: ni el coordinador ni `Link` admiten órdenes
// por ella. Este archivo no puede importar `command.ts`: es lo único que usa el asistente.

/** El estado actual, o nada si no hay conexión con el coordinador. */
export async function getState(): Promise<PanelState | null> {
  const link = sharedLink("read");
  await link.settled();
  return link.state();
}

/** Lo que se espera a que vuelva la conexión: un intento y algo más. */
const BACK_MS = 1500;

/** Las operaciones de `[from, to)`. */
export async function getHistory(from: number, to: number): Promise<Operation[]> {
  const link = sharedLink("read");
  await link.settled();
  await link.back(BACK_MS);
  const reply = await link.request({ action: "history", from, to });
  if (!reply.ok) throw new PanelError(reply.error ?? "El coordinador no ha podido consultarlo", 400);
  return reply.data as Operation[];
}
