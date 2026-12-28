import type { Candle, Position } from "@/lib/types";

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
export function markPlace(candles: Candle[], { opened_at }: Position): number | null {
  if (opened_at === null || !candles.length || opened_at < candles[0][0]) return null;
  return candles.findLastIndex(([at]) => at <= opened_at);
}
