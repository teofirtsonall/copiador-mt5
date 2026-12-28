import type { OperationView } from "@/lib/history";
import type { Candle, Position, Side } from "@/lib/types";

const QUARTER = 15 * 60_000;

export type Scale = { lo: number; hi: number };

/** Con las velas, y con cada nivel si el total no pasa de 4 veces su rango. Lo que no cabe se pega al borde. */
export function scale(candles: Candle[], levels: number[]): Scale | null {
  const base = candles.length ? candles.flatMap(([, , high, low]) => [high, low]) : levels;
  if (!base.length) return null;
  let [lo, hi] = [Math.min(...base), Math.max(...base)];
  const most = 4 * (hi - lo);
  for (const level of levels) {
    const [low, high] = [Math.min(lo, level), Math.max(hi, level)];
    if (high - low <= most) [lo, hi] = [low, high];
  }
  const margin = (hi - lo) * 0.12 || Math.abs(hi) * 1e-4 || 1;
  return { lo: lo - margin, hi: hi + margin };
}

/** Unas seis, en pasos de 1, 2 o 5. */
export function ticks({ lo, hi }: Scale, digits: number): number[] {
  const rough = (hi - lo) / 6.6;
  const unit = 10 ** Math.floor(Math.log10(rough));
  const nice = [1, 2, 5, 10].map((n) => n * unit).find((n) => n >= rough * 0.999)!;
  const step = Math.max(nice, 10 ** -digits);
  const list: number[] = [];
  for (let k = Math.floor(lo / step + 1e-6) + 1; k * step < hi - step * 1e-6; k++) list.push(Number((k * step).toFixed(digits)));
  return list;
}

/** La primera vela de cada cuarto de hora. `slots` son los huecos a lo ancho, con vela o sin ella. */
export function timeLabels(candles: Candle[], slots: number): { index: number; at: number }[] {
  const labels: { index: number; at: number }[] = [];
  candles.forEach(([at], index) => {
    if (!index || Math.floor(at / QUARTER) === Math.floor(candles[index - 1][0] / QUARTER)) return;
    if (index < slots * 0.035 || index - (labels.at(-1)?.index ?? -slots) < slots * 0.1) return;
    labels.push({ index, at });
  });
  return labels;
}

/** En qué vela se abrió. Nada si es anterior a la gráfica o no se sabe. */
export const markPlace = (candles: Candle[], { opened_at }: Pick<Position, "opened_at">): number | null => place(candles, opened_at);

function place(candles: Candle[], at: number | null): number | null {
  if (at === null || !candles.length || at < candles[0][0]) return null;
  return candles.findLastIndex(([start]) => start <= at);
}

/** Una operación cerrada, de donde se abrió a donde se cerró. */
export type Trail = {
  id: string;
  side: Side;
  copied: boolean;
  /** Los precios de verdad. */
  price: number;
  close_price: number;
  profit: number | null;
  opened_at: number;
  closed_at: number;
  /** Vacío si se abrió antes de la primera vela: la línea entra por el borde, a la altura `enters`. */
  from: number | null;
  enters: number;
  to: number;
};

/** Las de esa maestra ya cerradas que se ven en la gráfica, la última en cerrarse primero. */
export function trails(candles: Candle[], operations: OperationView[], master: string, symbol: string): Trail[] {
  return operations.flatMap((op): Trail[] => {
    if (op.kind !== "master" || op.account !== master || op.symbol !== symbol) return [];
    const own = op.sides.find((s) => s.account === master);
    if (own?.status !== "closed" || own.price === null || own.close_price === null || own.closed_at === null) return [];
    const { price, close_price, closed_at, profit } = own;
    const to = place(candles, closed_at);
    if (to === null) return [];
    const from = place(candles, op.opened_at);
    const before = from === null ? (candles[0][0] - op.opened_at) / (closed_at - op.opened_at) : 0;
    const copied = op.sides.some((s) => s !== own && s.position !== null);
    return [{ id: op.position, side: op.side, copied, price, close_price, profit, opened_at: op.opened_at, closed_at, from, enters: price + (close_price - price) * before, to }];
  }).sort((a, b) => b.closed_at - a.closed_at);
}
