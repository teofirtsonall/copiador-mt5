"use client";

import { useEffect, useRef, useState } from "react";

import { dayOf, lookBack, type OperationView, type Period, signature, unsettled, wider, withState } from "@/lib/history";
import type { Live } from "@/lib/live";
import type { Operation } from "@/lib/types";

const RETRY_MS = 3000;
/** Un cambio suele venir con otros: una copia en cada seguidora. */
const CHANGE_MS = 400;
/** Esperas hasta dar por perdido un resultado que falta: 2, 4, 8, 16 y 32 s. */
const SETTLE_MS = 2000;
const SETTLE_TIMES = 5;

/** Lo último que contestó el coordinador. `old`: después se perdió la conexión. */
type Answer = { operations: Operation[]; days: number; old: boolean };
type Reply = { ok: boolean; error: string | null; data: Operation[] };

export type History = {
  /** Con lo que se sabe por el estado. Vacío hasta la primera respuesta. */
  operations: OperationView[] | null;
  /** Días que cubre la respuesta. */
  days: number;
  /** Lo que se ve puede no ser lo último. */
  old: boolean;
  /** Se están pidiendo más días. */
  searching: boolean;
  problem: string | null;
};

/** El historial, que se vuelve a pedir cuando cambia algo abierto, al guardarse resultados, al cambiar el día y al volver la conexión. */
export function useHistory(live: Live, period: Period): History {
  const { state, connection, gone } = live;
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const latest = useRef(live);
  useEffect(() => { latest.current = live; }, [live]);
  /** Lo que había abierto al preguntar por última vez. */
  const asked = useRef<string | null>(null);

  const up = state !== null && connection.status === "up";
  if (!up && answer && !answer.old) setAnswer({ ...answer, old: true });
  if (!up && problem) setProblem(null); // lo dice el aviso de la conexión

  const today = state && dayOf(state.at);
  const open = state && signature(state);
  const operations = state && answer && withState(answer.operations, state, lookBack(answer.days, new Date(state.at)).from, gone);
  const days = state ? wider(period, new Date(state.at), operations && answer && { operations, days: answer.days }) : 0;

  useEffect(() => {
    const changed = asked.current !== null && asked.current !== open;
    asked.current = up ? open : null;
    if (!up) return;
    const abort = new AbortController(); // una respuesta que llega tarde no pisa a la siguiente
    let again: ReturnType<typeof setTimeout>;
    const ask = async (times: number) => {
      const { from, to } = lookBack(days, new Date(latest.current.state!.at));
      try {
        const response = await fetch(`/api/history?from=${from}&to=${to}`, { signal: abort.signal });
        const { ok, error, data }: Reply = await response.json();
        if (abort.signal.aborted) return;
        // Los demás fallos son de la conexión, y sus textos hablan de órdenes.
        if (!ok) throw new Error(response.status === 400 && error ? `: ${error}` : "");
        setAnswer({ operations: data, days, old: false });
        setProblem(null);
        const { state, gone } = latest.current;
        if (times < SETTLE_TIMES && unsettled(withState(data, state!, from, gone), state!, gone)) {
          again = setTimeout(() => ask(times + 1), SETTLE_MS * 2 ** times);
        }
      } catch (error) {
        if (abort.signal.aborted) return;
        const why = error instanceof Error && error.message.startsWith(": ") ? error.message : "";
        setProblem(`No se ha podido consultar el historial${why}. Se vuelve a intentar cada 3 segundos.`);
        again = setTimeout(() => ask(times), RETRY_MS);
      }
    };
    if (changed) again = setTimeout(() => ask(0), CHANGE_MS);
    else void ask(0);
    return () => {
      abort.abort();
      clearTimeout(again);
    };
  }, [up, today, open, days]);

  return {
    operations, days: answer?.days ?? 0, old: answer !== null && (answer.old || problem !== null), problem,
    searching: up && !problem && answer !== null && days !== answer.days,
  };
}
