import type { Answer, Candle, Connection, LiveMessage, PanelState } from "@/lib/types";

const CANDLES_KEPT = 120;
const OUTCOMES_KEPT = 20;

/** Lo que sabe una pestaña. El último estado se conserva al perder la conexión. */
export type Live = {
  connection: Connection;
  state: PanelState | null;
  /** La hora del último estado, que sin conexión sigue avanzando: lo de ayer se ve como de ayer. */
  now: number;
  /** `problem`: por qué no hay velas de ese símbolo. `old`: son de antes de un corte, y puede faltar un trozo. */
  chart: { symbol: string; candles: Candle[]; problem: string | null; old: boolean } | null;
  /** Cuenta y posición de lo que se acaba de cerrar -> cuándo se vio: su resultado puede tardar. */
  gone: Record<string, number>;
  /** Cómo acabaron las últimas peticiones a la maestra, de cualquier pestaña. Puede llegar antes que su respuesta. */
  outcomes: Record<string, Answer>;
  /** Se cortó el flujo y desde entonces no ha llegado nada. */
  cut: boolean;
};

export const START: Live = { connection: { status: "connecting", reason: null }, state: null, now: 0, chart: null, gone: {}, outcomes: {}, cut: false };

/** Se cortó el flujo entre la pestaña y el panel. */
export const LOST = { type: "lost" } as const;

type Clock = { type: "clock"; now: number };

/** Lo que hay abierto, como «cuenta posición». */
export const openIn = (state: PanelState): Set<string> => new Set(state.accounts.flatMap((a) => a.positions.map((p) => `${a.account} ${p.id}`)));

/** Lo que cuesta a MT5 dar un resultado y al panel dejar de preguntar por él. */
const SETTLE_MS = 65_000;

/** Lo que pasó en ese momento es de hace nada. Sin conexión, el tiempo no pasa. */
export const recent = (at: number, state: PanelState): boolean => at > state.at - SETTLE_MS;

function goneIn({ state: before, gone }: Live, state: PanelState): Live["gone"] {
  const open = openIn(state);
  const closed = before ? [...openIn(before)].map((key) => [key, state.at] as const) : [];
  return Object.fromEntries([...Object.entries(gone), ...closed].filter(([key, at]) => !open.has(key) && recent(at, state)));
}

const GONE = "El panel no responde";

export function receive(before: Live, message: LiveMessage | typeof LOST | Clock): Live {
  if (message.type === "clock") return { ...before, now: message.now };
  const live = message.type !== "lost" && before.cut ? { ...before, cut: false } : before;
  const oldChart = live.chart && { ...live.chart, old: true };
  switch (message.type) {
    case "connection":
      return { ...live, connection: { status: message.status, reason: message.reason }, chart: message.status === "up" ? live.chart : oldChart };
    case "state":
      return { ...live, state: message, now: message.at, gone: goneIn(live, message) };
    case "candles": {
      const { symbol, reset, candles } = message;
      const kept = !reset && live.chart?.symbol === symbol ? live.chart : null;
      const byTime = new Map([...(kept?.candles ?? []), ...candles].map((c) => [c[0], c]));
      const merged = [...byTime.values()].sort((a, b) => a[0] - b[0]).slice(-CANDLES_KEPT);
      return { ...live, chart: { symbol, candles: merged, problem: null, old: kept?.old ?? false } };
    }
    case "no_chart":
      return { ...live, chart: { symbol: message.symbol, candles: [], problem: message.reason, old: false } };
    case "outcome": {
      const { id, ok, error, unknown } = message;
      return { ...live, outcomes: Object.fromEntries([...Object.entries(live.outcomes), [id, { ok, error, unknown }]].slice(-OUTCOMES_KEPT)) };
    }
    case "lost":
      // El panel corta tras decir un fallo de configuración, y lo repite en cada intento: ese motivo vale
      // hasta que un intento acabe sin nada.
      if (!live.cut && (live.connection.status === "down" || live.connection.status === "refused")) return { ...live, chart: oldChart, cut: true };
      return { ...live, chart: oldChart, cut: true, connection: { status: "down", reason: GONE } };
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
