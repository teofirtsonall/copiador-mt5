import type { Candle, Connection, LiveMessage, PanelState } from "@/lib/types";

const CANDLES_KEPT = 120;

/** Lo que sabe una pestaña. El último estado se conserva al perder la conexión. */
export type Live = {
  connection: Connection;
  state: PanelState | null;
  /** `problem`: por qué no hay velas de ese símbolo. */
  chart: { symbol: string; candles: Candle[]; problem: string | null } | null;
  /** Se cortó el flujo y desde entonces no ha llegado nada. */
  cut: boolean;
};

export const START: Live = { connection: { status: "connecting", reason: null }, state: null, chart: null, cut: false };

/** Se cortó el flujo entre la pestaña y el panel. */
export const LOST = { type: "lost" } as const;

const GONE = "El panel no responde";

export function receive(before: Live, message: LiveMessage | typeof LOST): Live {
  const live = message.type !== "lost" && before.cut ? { ...before, cut: false } : before;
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
      // El panel corta tras decir un fallo de configuración, y lo repite en cada intento: ese motivo vale
      // hasta que un intento acabe sin nada.
      if (!live.cut && (live.connection.status === "down" || live.connection.status === "refused")) return { ...live, cut: true };
      return { ...live, cut: true, connection: { status: "down", reason: GONE } };
    default:
      return live;
  }
}

/** Hay cifras, pero no son de ahora. */
export const stale = ({ connection, state }: Live): boolean => state !== null && connection.status !== "up";

/** El aviso fijo de arriba. Al conectar por primera vez aún no se sabe nada: no se dice. */
export function banner(live: Live): string | null {
  const { status, reason } = live.connection;
  const old = stale(live) ? " Las cifras son las últimas que llegaron." : "";
  if (status === "refused") {
    return `El coordinador no admite al panel: ${reason}.${old} Después de cambiar config.toml, reinicia el coordinador y el panel.`;
  }
  if (status === "connecting") return old ? `Conectando con el coordinador.${old}` : null;
  if (status !== "down") return null;
  if (reason === GONE) return `${GONE}.${old} Vuelve a abrir el panel.`;
  if (reason) return `${reason}.${old}`;
  return `Sin conexión con el coordinador.${old} Si está cerrado, ábrelo: el panel se conecta solo.`;
}
