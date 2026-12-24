import { memo } from "react";

import { markPlace, type Scale, scale, ticks, timeLabels } from "@/lib/chart";
import { hour, money, price } from "@/lib/format";
import { copySummary, valueAt } from "@/lib/operar";
import type { Candle, PanelState, Position } from "@/lib/types";

type Props = {
  state: PanelState;
  symbol: string | undefined;
  digits: number;
  candles: Candle[];
  /** Lo que se dice si no hay velas. */
  message: string;
  trade: Position | null;
  /** Las de la maestra en este símbolo. */
  positions: Position[];
  current: number | null;
  /** Falso si la maestra no responde: su SL y su TP son los últimos que se supieron. */
  live: boolean;
  /** Falso si el precio no es de ahora. */
  fresh: boolean;
  /** Las velas son de antes de un corte. */
  old: boolean;
};

export function Chart({ state, symbol, digits, candles, message, trade, positions, current, live, fresh, old }: Props) {
  const slots = candles.length + Math.max(8, Math.round(candles.length * 0.1));
  const stops = trade ? [trade.sl, trade.tp].filter(Boolean) : [];
  const range = scale(candles, [...(current === null ? [] : [current]), ...(trade ? [trade.price] : []), ...stops]);
  const y = (v: number) => (range ? ((range.hi - v) / (range.hi - range.lo)) * 100 : 0);
  const left = (index: number) => `calc((100% - var(--ax)) * ${(index + 0.5) / slots})`;
  // Lo que no cabe en la escala se queda en el borde, a la vista.
  const edge = (v: number) => ({ top: `clamp(13px, ${y(v)}%, calc(100% - 13px))` });
  const lines = [current, trade?.price, ...stops].filter((v) => v != null);
  const free = (v: number) => lines.every((l) => Math.abs(Math.min(100, Math.max(0, y(l))) - y(v)) > 4.8);
  const stop = (kind: "sl" | "tp") => {
    const value = trade?.[kind];
    if (!trade || !value) return null;
    const result = valueAt(state, trade.id, value);
    return (
      <div className={`pl ${kind} ${live ? "" : "old"}`} style={edge(value)}>
        <div className="hd"><span>{kind.toUpperCase()}</span><span>{money(result)}{result !== null && " USD"}</span></div>
        <b>{price(value, digits)}</b>
      </div>
    );
  };
  return (
    <div className="chart" role="group" aria-label={`Gráfica de ${symbol ?? "precios"}, velas de 1 minuto`}>
      <div className="plot">
        {range && ticks(range, digits).map((v) => (
          <div key={v} className="gl" style={{ top: `${y(v)}%` }}>{free(v) && <span>{price(v, digits)}</span>}</div>
        ))}
      </div>
      {range && <Candles candles={candles} slots={slots} lo={range.lo} hi={range.hi} old={old} />}
      {!candles.length && <p className="wait">{message}</p>}
      <div className="plot">
        {range && <Marks {...{ state, positions, candles, slots, y, left }} />}
        {trade && <div className="pl ent" style={edge(trade.price)}><b>{price(trade.price, digits)}</b></div>}
        {stop("tp")}
        {stop("sl")}
        {current !== null && <div className={`pl now ${fresh ? "" : "old"}`} style={edge(current)}><b>{price(current, digits)}</b></div>}
      </div>
      {timeLabels(candles, slots).map(({ index, at }) => <span key={at} className="tm" style={{ left: left(index) }}>{hour(at)}</span>)}
    </div>
  );
}

const Candles = memo(function Candles({ candles, slots, lo, hi, old }: { candles: Candle[]; slots: number; old: boolean } & Scale) {
  const y = (v: number) => ((hi - v) / (hi - lo)) * 100;
  return (
    <svg viewBox={`0 0 ${slots} 100`} preserveAspectRatio="none" aria-hidden className={old ? "gone" : ""}>
      {candles.map(([at, open, high, low, close], i) => {
        const color = close >= open ? "var(--up)" : "var(--dn)";
        const [top, bottom] = [y(Math.max(open, close)), y(Math.min(open, close))];
        return (
          <g key={at} fill={color} stroke="none">
            <line x1={i + 0.5} x2={i + 0.5} y1={y(high)} y2={y(low)} stroke={color} vectorEffect="non-scaling-stroke" />
            <rect x={i + 0.17} y={top} width={0.66} height={Math.max(0.25, bottom - top)} />
          </g>
        );
      })}
    </svg>
  );
});

type MarksProps = Pick<Props, "state" | "positions" | "candles"> & { slots: number; y: (v: number) => number; left: (index: number) => string };

/** Dónde se abrió cada operación: las copiadas, debajo de las velas; las demás, encima. */
function Marks({ state, positions, candles, slots, y, left }: MarksProps) {
  const written: { index: number; copied: boolean }[] = [];
  return positions.map((p) => {
    const index = markPlace(candles, p);
    if (index === null) return null;
    const { mark } = copySummary(state, p.id);
    const copied = mark === "copiada";
    // Al lado del punto mientras quepa, o centrado con él. Queda fuera de las velas que abarca.
    const [wide, half] = [Math.ceil(slots * 0.19), Math.ceil(slots * 0.08)];
    const centered = copied ? index > slots * 0.8 : index >= slots * 0.09;
    const near = candles.slice(Math.max(0, index - (centered ? half : 1)), index + (centered ? half : wide) + 1);
    const top = copied ? `calc(${y(Math.min(p.price, ...near.map((c) => c[3])))}% + 11px)` : `calc(${y(Math.max(p.price, ...near.map((c) => c[2])))}% - 4px)`;
    // Dos marcas seguidas se pisarían: la segunda se queda en el punto.
    const text = !written.some((w) => w.copied === copied && Math.abs(w.index - index) < wide);
    if (text) written.push({ index, copied });
    const label = `${p.side === "buy" ? "Compra" : "Venta"} ${mark}`;
    return (
      <div key={p.id} className={`mk ${copied ? "yes" : "no"} ${centered ? "mid" : ""} ${p.side === "buy" ? "up" : "dn"}`} style={{ left: left(index), top }}>
        <i />{text ? label : <span className="sr">{label}</span>}
      </div>
    );
  });
}
