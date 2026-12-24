import type { Operation, OperationSide } from "@/lib/types";

import { BUY, SELL } from "./scenes";

/** El historial del boceto, con sus mismos números, y piezas sueltas para las pruebas. */
export const account = { master: "1001", first: "2001", second: "2002", old: "1000" } as const;
const ACCOUNTS = [account.master, account.first, account.second];
const cents = (n: number) => Number(n.toFixed(2));

export const side = (change: Partial<OperationSide> & { account: string }): OperationSide => ({
  position: `${change.account}-1`, status: "closed", volume: 0.02, price: 3600, close_price: 3601, closed_at: null, profit: null,
  closed_by: change.account === account.master ? "user" : "master", delay_ms: null, reason: null, ...change,
});

type Parts = {
  position: string;
  opened_at: number;
  /** Vacío: sigue abierta. */
  closed_at: number | null;
  /** Uno por cuenta. */
  profits?: number[];
  /** Motivo de no copiarla en ninguna. */
  copied?: string;
  side?: Operation["side"];
  price?: number;
  close_price?: number;
  delays?: number[];
};

export function operation({ position, opened_at, closed_at, profits = [], copied, side: way = "buy", price = 3600, close_price = 3601, delays }: Parts): Operation {
  const sides = ACCOUNTS.map((name, i): OperationSide => {
    const nothing = { volume: null, price: null, close_price: null, closed_by: null, position: null };
    if (i && copied) return side({ account: name, status: "not_copied", reason: copied, ...nothing });
    const open = side({
      account: name, position: i ? `${name}-${position}` : position, volume: i === 2 ? 0.01 : 0.02, price, delay_ms: i ? (delays?.[i - 1] ?? 300) : null,
    });
    if (closed_at === null) return { ...open, status: "open", close_price: null, closed_by: null };
    return { ...open, close_price, closed_at, profit: profits[i], reason: i ? "ClosedByMaster" : null };
  });
  return { position, account: account.master, symbol: "GOLD", side: way, opened_at, kind: "master", sides };
}

/** Abierta a mano en la primera seguidora. */
export function foreign({ position, opened_at, closed_at, profit }: { position: string; opened_at: number; closed_at: number; profit: number }): Operation {
  const own = side({ account: account.first, position, volume: 0.05, price: 3630, close_price: 3631, closed_at, profit, closed_by: "user" });
  return { position, account: account.first, symbol: "GOLD", side: "sell", opened_at, kind: "foreign", sides: [own] };
}

/** Las 40 operaciones cerradas del boceto. Las dos abiertas, en `OPEN`. */
export const HISTORY: Operation[] = (() => {
  let seed = 11;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const list: Operation[] = [];
  const add = (month: number, day: number, hours: number, minutes: number, way: number, price: number, points: number, copied: string, length = 0) => {
    const opened_at = new Date(2026, month - 1, day, hours, minutes).getTime();
    const lasted = length || Math.round(12 + random() * 70);
    const delays = [0.28 + random() * 0.12, 0.29 + random() * 0.12].map((s) => Math.round(s * 1000));
    list.unshift(operation({
      position: `4000000${10 + list.length}`, opened_at, closed_at: opened_at + lasted * 60_000, delays, side: way > 0 ? "buy" : "sell", price: cents(price),
      close_price: cents(price + points * way), profits: [points * 2, points * 2, points].map(cents), copied: copied || undefined,
    }));
  };
  for (const date = new Date(2026, 10, 25); date < new Date(2026, 11, 18); date.setDate(date.getDate() + 1)) {
    if ([0, 6].includes(date.getDay())) continue;
    const count = 1 + Math.floor(random() * 3);
    for (let i = 0; i < count; i++) {
      const [minutes, way, price] = [Math.floor(random() * 59), random() > 0.45 ? 1 : -1, 3585 + random() * 50];
      const points = Math.round((random() * 13 - 5.6) * 10) / 10;
      add(date.getMonth() + 1, date.getDate(), 9 + i * 2, minutes, way, price, points, random() < 0.1 ? "Late" : "");
    }
  }
  add(12, 18, 9, 31, 1, 3628.4, 4.1, "", 48);
  add(12, 18, 13, 12, -1, 3634.7, 2.1, "", 22);
  add(12, 21, 10, 4, 1, 3637.2, -5.2, "", 35);
  add(12, 21, 16, 20, -1, 3631.9, 0.9, "", 18);
  add(12, 22, 14, 55, 1, 3629.6, 5.6, "", 74);
  add(12, 22, 15, 20, 1, 3633.1, -3.2, "SlaveNotFree", 31);
  add(12, 23, 9, 47, 1, 3632.5, 7.55, "", 66);
  add(12, 24, 9, 5, 1, 3638.1, 4.6, "", 36);
  return list;
})();

/** Las dos abiertas del boceto, como las da el coordinador: de la venta sin copiar no sabe si sigue abierta. */
export const OPEN: Operation[] = (() => {
  const buy = operation({ position: BUY.id, opened_at: BUY.opened_at!, closed_at: null, price: BUY.price, delays: [293, 378] });
  buy.sides.slice(1).forEach((s, i) => (s.position = `70000000${i + 1}`));
  const sell = operation({ position: SELL.id, opened_at: SELL.opened_at!, closed_at: null, price: SELL.price, side: "sell", copied: "SlaveNotFree" });
  sell.sides[0].status = "no_data";
  return [sell, buy];
})();

/** Lo que devuelve el coordinador para ese periodo (`docs/protocolo.md`). */
export function answered(operations: Operation[], from: number, to: number): Operation[] {
  const inside = (at: number | null) => at !== null && at >= from && at < to;
  return operations.filter(({ sides, opened_at }) => {
    const closed = sides.some((s) => s.closed_at !== null);
    const copied = sides.some((s, i) => i > 0 && s.status !== "not_copied");
    return sides.some((s) => inside(s.closed_at) || s.status === "open") || ((!copied || !closed) && inside(opened_at));
  });
}
