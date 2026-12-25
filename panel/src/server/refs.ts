import "server-only";

import { randomInt } from "node:crypto";

/** Dónde se abrió una operación, y su posición: lo que la distingue de las demás. */
export type Place = { account: string; position: string };

// El asistente nombra cada operación con unas letras al azar. Qué operación es solo lo sabe este proceso: ni las
// letras dicen nada del número de posición, ni tras reiniciar pueden acabar señalando a otra.

/** Sin vocales ni cifras: no forman palabras ni se confunden con un número de cuenta. */
const LETTERS = "bcdfghjkmnpqrstvwxz";
const LENGTH = 6;

type Slot = { places: Map<string, Place>; refs: Map<string, string> };
/** Uno por proceso: la ruta del chat y la que las resuelve se compilan por separado. */
const slot: Slot = ((globalThis as { copiadorRefs?: Slot }).copiadorRefs ??= { places: new Map(), refs: new Map() });

export function refOf({ account, position }: Place): string {
  const key = `${account} ${position}`;
  let ref = slot.refs.get(key);
  if (ref) return ref;
  do ref = Array.from({ length: LENGTH }, () => LETTERS[randomInt(LETTERS.length)]).join("");
  while (slot.places.has(ref));
  slot.refs.set(key, ref);
  slot.places.set(ref, { account, position });
  return ref;
}

export const placeOf = (ref: string): Place | null => slot.places.get(ref) ?? null;
