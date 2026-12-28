import type { Candle, Copy, PanelState, Position } from "@/lib/types";

/** Las situaciones del boceto, con sus mismos números. */
const today = (hours: number, minutes: number) => new Date(2026, 11, 24, hours, minutes).getTime();
const START = today(9, 52);

export const BUY: Position = {
  id: "500000001", symbol: "GOLD", side: "buy", volume: 0.02, price: 3644.02, current: 3649.5, sl: 3633.51, tp: 3660,
  profit: 10.96, opened_at: today(10, 42),
};
export const SELL: Position = { ...BUY, id: "500000002", side: "sell", price: 3651.1, sl: 0, tp: 0, profit: 3.2, opened_at: today(10, 51) };

export const position = (change: Partial<Position>): Position => ({ ...BUY, ...change });
export const copyState = (change: Partial<Copy>): Copy => ({
  master: BUY.id, account: "2001", status: "same", position: "700000001", reason: null, ...change,
});

export function scene(): PanelState {
  const slave = { role: "slave", up: true, down_since: null, recovered: true, trade_problem: "", paused: false } as const;
  return structuredClone<PanelState>({
    at: today(11, 1),
    paused: false,
    pause_unsaved: false,
    results: 0,
    master_order: null,
    accounts: [
      { ...slave, account: "1001", name: "Maestra", role: "master", balance: 1022.1, lot: null, positions: [BUY, SELL] },
      { ...slave, account: "2001", name: "Seguidora 1", balance: 1018.4, lot: { mode: "same" }, positions: [position({ id: "700000001" })] },
      {
        ...slave, account: "2002", name: "Seguidora 2", balance: 1009.75, lot: { mode: "multiplier", factor: 0.5 },
        positions: [position({ id: "700000002", volume: 0.01, profit: 5.48 })],
      },
    ],
    copies: [
      copyState({}),
      copyState({ account: "2002", position: "700000002" }),
      copyState({ master: SELL.id, status: "not_copied", position: null, reason: "SlaveNotFree" }),
      copyState({ master: SELL.id, account: "2002", status: "not_copied", position: null, reason: "SlaveNotFree" }),
    ],
    symbols: [
      { name: "GOLD", configured: true, max_deviation: 0.5, digits: 2, tick_size: 0.01, tick_value: 1, aliases: {}, missing_in: [] },
    ],
    notices: [
      { at: today(10, 51), text: "La venta de GOLD no se copió: las seguidoras no estaban libres." },
      { at: today(10, 42), text: "Compra de GOLD copiada en las 2 seguidoras." },
      { at: today(9, 58), text: "Las 3 cuentas están conectadas." },
    ],
  });
}

/** El precio pasa a `price`: cambian los resultados, no lo demás. */
export function priced(state: PanelState, price: number): PanelState {
  for (const p of state.accounts.flatMap((a) => a.positions)) {
    p.current = price;
    p.profit = Number(((p.side === "buy" ? price - p.price : p.price - price) * p.volume * 100).toFixed(2));
  }
  return state;
}

/** Las 70 velas del boceto, que acaban en `end`. */
export function candles(end: number): Candle[] {
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const path = [[0, 3638.5], [14, 3646.5], [27, 3640], [36, 3636.8], [50, 3644.02], [57, 3652.6], [59, 3651.1], [69, end]];
  const at = (i: number) => {
    const k = path.findIndex((w) => w[0] >= i);
    const [b, a] = [path[k], path[Math.max(0, k - 1)]];
    return b[0] === a[0] ? b[1] : a[1] + ((b[1] - a[1]) * (i - a[0])) / (b[0] - a[0]);
  };
  const round = (n: number) => Number(n.toFixed(2));
  let open = 3638;
  return Array.from({ length: 70 }, (_, i) => {
    const close = i === 69 ? end : i === 50 || i === 59 ? at(i) : at(i) + (random() - 0.5) * 2.4;
    const candle = [START + i * 60_000, open, Math.max(open, close) + random() * 1.1, Math.min(open, close) - random() * 1.1, close];
    open = close;
    return candle.map(round) as Candle;
  });
}
