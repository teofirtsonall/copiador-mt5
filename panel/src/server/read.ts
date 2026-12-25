import "server-only";

import { type Live, receive, START } from "@/lib/live";
import type { Operation, PanelState } from "@/lib/types";

import { PanelError } from "./error";
import { type Link, sharedLink } from "./link";

// Las consultas. Su conexión es de solo lectura: ni el coordinador ni `Link` admiten órdenes
// por ella. Este archivo no puede importar `command.ts`: es lo único que usa el asistente.

/** Lo que lleva cada conexión, como una pestaña: hace falta para saber qué acaba de cerrarse. Una vez por proceso, igual que ella. */
const followed = ((globalThis as { copiadorSeen?: WeakMap<Link, Live> }).copiadorSeen ??= new WeakMap());

function reader(): Link {
  const link = sharedLink("read");
  if (!followed.has(link)) {
    followed.set(link, START);
    link.subscribe((message) => followed.set(link, receive(followed.get(link)!, message)));
  }
  return link;
}

/** Lo que se ha visto cerrarse desde la primera consulta: cuenta y posición -> cuándo. */
export const getGone = (): Live["gone"] => followed.get(reader())!.gone;

/** El estado actual, o nada si no hay conexión con el coordinador. */
export async function getState(): Promise<PanelState | null> {
  const link = reader();
  await link.settled();
  return link.state();
}

/** Lo que se espera a que vuelva la conexión: un intento y algo más. */
const BACK_MS = 1500;

/** Las operaciones de `[from, to)`. */
export async function getHistory(from: number, to: number): Promise<Operation[]> {
  const link = reader();
  await link.settled();
  await link.back(BACK_MS);
  const reply = await link.request({ action: "history", from, to });
  if (!reply.ok) throw new PanelError(reply.error ?? "El coordinador no ha podido consultarlo", 400);
  return reply.data as Operation[];
}
