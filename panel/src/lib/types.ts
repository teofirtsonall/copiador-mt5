/**
 * Lo que viaja entre el coordinador y el panel (`protocol/*_panel.jsonl`, `docs/protocolo.md`).
 *
 * Las horas son milisegundos desde 1970. Cuentas y posiciones son texto, nunca `number`.
 */

export type Side = "buy" | "sell";

/** Hora de apertura, apertura, máximo, mínimo y cierre. */
export type Candle = [at: number, open: number, high: number, low: number, close: number];

export type Lot = { mode: "same" } | { mode: "multiplier"; factor: number } | { mode: "proportional" };

export type Position = {
  id: string;
  /** Con el nombre que tiene en esa cuenta. */
  symbol: string;
  side: Side;
  volume: number;
  price: number;
  current: number;
  /** Cero es «sin valor», también en `tp`. */
  sl: number;
  tp: number;
  profit: number;
  /** Vacío mientras no se conozca la hora del bróker. */
  opened_at: number | null;
};

export type Account = {
  account: string;
  name: string;
  role: "master" | "slave";
  /** Si no responde, el saldo y las posiciones son los últimos conocidos. */
  up: boolean;
  /** Vacío si responde o aún no se sabe. */
  down_since: number | null;
  /** Falso: al historial puede faltarle lo que esta cuenta cerró sin verlo el coordinador. */
  recovered: boolean;
  /** Vacío hasta la primera foto. */
  balance: number | null;
  trade_problem: string;
  paused: boolean;
  /** Vacío en la maestra. */
  lot: Lot | null;
  positions: Position[];
};

export type CopyStatus =
  | "same"
  | "changing"
  | "sl_differs"
  | "tp_differs"
  | "moves_on_return"
  | "closing"
  | "closes_on_return"
  | "unconfirmed"
  | "not_copied";

export type Copy = {
  /** Posición de la maestra. */
  master: string;
  account: string;
  status: CopyStatus;
  /** Posición de la copia, si se conoce. */
  position: string | null;
  reason: string | null;
};

export type SymbolInfo = {
  name: string;
  configured: boolean;
  /** Vacío si no está configurado. */
  max_deviation: number | null;
  digits: number | null;
  tick_size: number | null;
  tick_value: number | null;
  /** Cuenta -> cómo se llama en ella. */
  aliases: Record<string, string>;
  missing_in: string[];
};

export type Notice = { at: number; text: string };

/** Lo que se está haciendo en la maestra. */
export type MasterOrder =
  | { action: "change"; position: string; sl?: number; tp?: number }
  | { action: "close"; position: string };

export type PanelState = {
  at: number;
  paused: boolean;
  /** Las pausas puestas no son las que dice config.toml: al reiniciar el coordinador cambiarían. */
  pause_unsaved: boolean;
  /** Crece al guardarse resultados de cierres: el historial ha cambiado. */
  results: number;
  master_order: MasterOrder | null;
  accounts: Account[];
  copies: Copy[];
  symbols: SymbolInfo[];
  /** El más reciente, primero. */
  notices: Notice[];
};

/** Lo que pasó en una cuenta. Lo que no se sabe va vacío. */
export type OperationSide = {
  account: string;
  position: string | null;
  status: "closed" | "open" | "not_copied" | "no_data";
  volume: number | null;
  price: number | null;
  close_price: number | null;
  closed_at: number | null;
  profit: number | null;
  closed_by: "user" | "sl" | "tp" | "master" | "panel" | "stop_out" | "other" | null;
  delay_ms: number | null;
  reason: string | null;
};

export type Operation = {
  position: string;
  account: string;
  symbol: string;
  side: Side;
  opened_at: number;
  /** `foreign`: abierta a mano en una seguidora. */
  kind: "master" | "foreign";
  sides: OperationSide[];
};

export type Action =
  | { action: "chart"; symbols: string[] }
  | { action: "history"; from: number; to: number }
  /** Un campo ausente no se toca. */
  | { action: "move"; position: string; sl?: number; tp?: number }
  | { action: "close"; position: string }
  | { action: "close_copy"; position: string; account: string }
  /** Sin cuenta, todas. */
  | { action: "pause"; account: string | null; paused: boolean }
  | ({ action: "lot"; account: string } & Lot)
  | { action: "symbol"; name: string; max_deviation: number; aliases: Record<string, string> };

/** Cómo acabó algo. `unknown`: no se sabe; puede haberse hecho. */
export type Answer = { ok: boolean; error: string | null; unknown?: boolean };

/** Si se acepta una petición. */
export type Reply = { id: string; ok: boolean; error: string | null; data: unknown };

/**
 * `connecting`: aún no se sabe; solo al arrancar. `down`: el coordinador no contesta.
 * `refused`: contesta, pero no admite al panel; `reason` dice por qué.
 */
export type Connection = { status: "connecting" | "up" | "down" | "refused"; reason: string | null };

/** Lo que recibe cada pestaña. */
export type LiveMessage =
  | ({ type: "connection" } & Connection)
  | ({ type: "state" } & PanelState)
  /** Con `reset` sustituyen a las que había; sin él, son las últimas. */
  | { type: "candles"; symbol: string; reset: boolean; candles: Candle[] }
  /** No hay sitio para la gráfica de esta pestaña. Si se libera, llegan sus velas. */
  | { type: "no_chart"; symbol: string; reason: string }
  /** Lo que respondió la maestra a una petición aceptada. */
  | ({ type: "outcome"; id: string } & Answer);
