"use client";

import { useState } from "react";

import * as lib from "@/lib/draft";
import { moveText } from "@/lib/order";
import type { PanelState, Position } from "@/lib/types";

import { MASTER, type Orders } from "./useOrders";

/**
 * El SL y el TP que se preparan para `position`. Solo se envían con `send`, y con otra posición, o sin ninguna, desaparecen.
 * `onTouch`: se ha tocado algo.
 */
export function useDraft(position: Position | null, state: PanelState, digits: number, orders: Orders, onTouch: () => void) {
  const [draft, setDraft] = useState<lib.Draft>({ position: null });
  const market = position && { position, symbol: state.symbols.find((s) => s.name === position.symbol), digits };
  const now = lib.advance(draft, market);
  if (now !== draft) setDraft(now);
  if (!position || !market) return null;

  const locked = !orders.can({ action: "move", position: position.id });
  const change = lib.toSend(now, position);
  const dirty = Object.keys(change).length > 0;
  const edit = (next: lib.Draft) => {
    if (locked) return;
    onTouch();
    orders.forget(MASTER);
    setDraft(next);
  };
  const order = orders.of(MASTER);
  const shown = lib.levels(now, market);
  return {
    /** Los que se dibujan. */
    levels: shown,
    dirty,
    /** Ahora no se pueden tocar ni enviar. */
    locked,
    draft: now,
    /** El campo con ese error, si es de uno. */
    wrong: lib.faulty(now, market),
    changed: (kind: lib.Kind) => shown[kind] !== position[kind],
    error: lib.problem(now, market) ?? lib.note(now, market),
    conflict: lib.conflicts(now, position, digits),
    progress: order?.asked.position === position.id ? order : undefined,
    /** Lo que hará el botón. */
    button: dirty ? moveText(state, position, change) : null,
    text: (kind: lib.Kind) => now[kind]?.text ?? lib.show(position[kind], market),
    set: (kind: lib.Kind, value: number) => edit(lib.put(now, market, kind, value)),
    type: (kind: lib.Kind, text: string) => edit(lib.type(now, market, kind, text)),
    step: (kind: lib.Kind, direction: 1 | -1, big = false) => edit(lib.step(now, market, kind, direction, big)),
    halve: () => edit(lib.put(now, market, "sl", lib.halfway(position))),
    /** Al salir de un campo. No es tocarlo: lo que se decía de lo anterior se queda. */
    commit: () => setDraft(lib.commit(now, market).draft),
    /** Vuelve al borrador de antes de arrastrar. */
    restore: (before: lib.Draft) => edit(before),
    reset: () => edit({ position: position.id }),
    /** Hasta dónde se puede arrastrar. */
    limit: (kind: lib.Kind) => lib.limit(market, kind),
    send: () => {
      if (locked) return;
      const { draft: next, send } = lib.start(now, market);
      setDraft(next);
      if (send) orders.ask({ action: "move", position: position.id, ...send });
    },
  };
}

export type Editing = NonNullable<ReturnType<typeof useDraft>>;
