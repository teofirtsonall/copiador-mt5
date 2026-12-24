import type { Candle, Connection, LiveMessage, PanelState } from "@/lib/types";

const CANDLES_KEPT = 120;

/** Lo que sabe una pestaña. El último estado se conserva al perder la conexión. */
export type Live = {
  connection: Connection;
  state: PanelState | null;
  /** `problem`: por qué no hay velas de ese símbolo. */
  chart: { symbol: string; candles: Candle[]; problem: string | null } | null;
};

export const START: Live = { connection: { status: "connecting", reason: null }, state: null, chart: null };

/** Se cortó el flujo entre la pestaña y el panel. */
export const LOST = { type: "lost" } as const;

export function receive(live: Live, message: LiveMessage | typeof LOST): Live {
  switch (message.type) {
    case "connection":
      return { ...live, connection: { status: message.status, reason: message.reason } };
    case "state":
      return { ...live, state: message };
    case "candles": {
      const { symbol, reset, candles } = message;
      const kept = !reset && live.chart?.symbol === symbol ? live.chart.candles : [];
      const byTime = new Map([...kept, ...candles].map((c) => [c[0], c]));
      const merged = [...byTime.values()].sort((a, b) => a[0] - b[0]).slice(-CANDLES_KEPT);
      return { ...live, chart: { symbol, candles: merged, problem: null } };
    }
    case "no_chart":
      return { ...live, chart: { symbol: message.symbol, candles: [], problem: message.reason } };
    case "lost":
      // Si ya se había dicho por qué no hay conexión, ese motivo es mejor que este.
      if (live.connection.status === "down" || live.connection.status === "refused") return live;
      return { ...live, connection: { status: "down", reason: "El panel no responde. Si lo has cerrado, vuelve a abrirlo" } };
    default:
      return live;
  }
}

/** El aviso fijo de arriba. Al conectar por primera vez aún no se sabe nada: no se dice. */
export function banner({ connection: { status, reason }, state }: Live): string | null {
  if (status === "refused") {
    return `El coordinador no admite al panel: ${reason}. Después de cambiar config.toml, reinicia el coordinador y el panel.`;
  }
  if (status !== "down") return null;
  if (reason) return `${reason}.`;
  const old = state ? " Las cifras son las últimas que llegaron." : "";
  return `Sin conexión con el coordinador.${old} Si está cerrado, ábrelo: el panel se conecta solo.`;
}
