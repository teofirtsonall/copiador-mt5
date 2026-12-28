"use client";

import { createContext, use, useEffect, useReducer, useState } from "react";

import { type Live, LOST, receive, START } from "@/lib/live";

const RETRY_MS = 3000;
const CLOCK_MS = 30_000;

type Watch = (symbol: string | undefined) => void;
export const LiveContext = createContext<{ live: Live; watch: Watch }>({ live: START, watch: () => {} });

/** Una sola conexión por pestaña, que sigue abierta al cambiar de pantalla. */
export function LiveProvider({ children }: { children: React.ReactNode }) {
  const [live, dispatch] = useReducer(receive, START);
  const [symbol, watch] = useState<string>();

  useEffect(() => {
    let source: EventSource;
    let retry: ReturnType<typeof setTimeout>;
    const open = () => {
      source = new EventSource(`/api/live${symbol === undefined ? "" : `?symbol=${encodeURIComponent(symbol)}`}`);
      source.onmessage = (event) => dispatch(JSON.parse(event.data));
      source.onerror = () => {
        dispatch(LOST);
        // Tras un corte vuelve solo; tras una respuesta con error, no.
        if (source.readyState === EventSource.CLOSED) retry = setTimeout(open, RETRY_MS);
      };
    };
    open();
    return () => {
      clearTimeout(retry);
      source.close();
    };
  }, [symbol]);

  // Con conexión, la hora llega en cada estado.
  const lost = live.state !== null && live.connection.status !== "up";
  const last = live.state?.at ?? 0;
  useEffect(() => {
    if (!lost) return;
    const since = Date.now();
    const timer = setInterval(() => dispatch({ type: "clock", now: last + Date.now() - since }), CLOCK_MS);
    return () => clearInterval(timer);
  }, [lost, last]);

  return <LiveContext value={{ live, watch }}>{children}</LiveContext>;
}

/** Con un símbolo, pide además sus velas mientras el componente siga en pantalla. */
export function useLive(symbol?: string): Live {
  const { live, watch } = use(LiveContext);
  useEffect(() => {
    watch(symbol);
    return () => watch(undefined);
  }, [symbol, watch]);
  return live;
}
