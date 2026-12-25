"use client";

import { useEffect, useRef, useState } from "react";

import { type Live, stale } from "@/lib/live";
import { admits, answered, type Asked, follow, type Order, pending, place, type Reply, type Wanted } from "@/lib/order";

/** Lo que se espera al panel. Él contesta antes: espera 5 s a tener conexión y 5 s al coordinador. */
const REPLY_MS = 12_000;
const CLOCK_MS = 500;
/** El segundo clic de un doble clic en Mover, si lo primero ya se contestó: Windows los junta hasta 500 ms. */
const SAME_CLICK_MS = 500;

/** Lo que se quiere pedir y a quién. */
type Target = (Wanted & { action: "move" | "close" }) | (Wanted & { action: "close_copy"; account: string });

/** Lo pedido a la maestra, y a cada seguidora por su cuenta. */
export const MASTER = "maestra";
const keyOf = (asked: Target) => (asked.action === "close_copy" ? asked.account : MASTER);

/** No se repite nunca: sin respuesta no se sabe si se hizo. */
async function post(asked: Asked): Promise<Reply> {
  try {
    const response = await fetch("/api/action", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(asked), signal: AbortSignal.timeout(REPLY_MS),
    });
    const { id, ok, error } = await response.json();
    return { id: typeof id === "string" ? id : null, ok: ok === true, error, unknown: response.status >= 500 && response.status !== 503 };
  } catch {
    return { id: null, ok: false, error: "El panel no responde y no se sabe si se ha hecho. Mira la cuenta antes de repetir.", unknown: true };
  }
}

export type Orders = {
  of: (key: string) => Order | undefined;
  /** Si se puede pedir ahora. Un botón que no se bloquea con esto promete algo que `ask` no hará. */
  can: (asked: Target) => boolean;
  /** Sustituye a lo que se contaba de esa cuenta. */
  ask: (asked: Asked) => void;
  /** Quita lo que se decía de lo anterior. Lo que está en curso se queda. */
  forget: (key: string) => void;
  /** Quita lo que ya terminó. */
  tidy: () => void;
};

/** Pide y sigue cada petición hasta que la enseñan las cuentas. */
export function useOrders(live: Live): Orders {
  const { state, outcomes } = live;
  const [orders, setOrders] = useState<Record<string, Order>>({});
  const [clock, setClock] = useState(0);
  const last = useRef(0);

  if (state) {
    const next = Object.entries(orders).map(([key, order]) => [key, follow(order, state, outcomes, clock)] as const);
    if (next.some(([key, order]) => order !== orders[key])) setOrders(Object.fromEntries(next));
  }
  const waiting = Object.values(orders).some(pending);
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setClock(Date.now()), CLOCK_MS);
    return () => clearInterval(timer);
  }, [waiting]);

  const drop = (gone: (key: string, order: Order) => boolean) => setOrders((all) => {
    const kept = Object.entries(all).filter(([key, order]) => !gone(key, order));
    return kept.length === Object.keys(all).length ? all : Object.fromEntries(kept);
  });
  const can = (asked: Target): boolean => {
    if (!state || stale(live)) return false;
    const master = state.accounts.find((a) => a.role === "master");
    if (asked.action !== "close_copy" && (!master?.up || master.trade_problem !== "")) return false;
    return admits(state, orders[keyOf(asked)], asked);
  };
  return {
    of: (key) => orders[key],
    can,
    ask: async (asked) => {
      const [key, now] = [keyOf(asked), Date.now()];
      if (!state || !can(asked)) return;
      // Los de cerrar ya vienen de dos clics separados.
      if (asked.action === "move") {
        if (now - last.current < SAME_CLICK_MS) return;
        last.current = now;
      }
      setOrders((all) => ({ ...all, [key]: place(state, asked, now) }));
      const reply = await post(asked);
      // Puede haber otra más nueva: esta respuesta no es suya.
      setOrders((all) => (all[key]?.asked === asked ? { ...all, [key]: answered(all[key], reply, Date.now()) } : all));
    },
    forget: (key) => drop((k, order) => k === key && !order.busy),
    tidy: () => drop((_, order) => order.over),
  };
}
