import "server-only";

import { randomUUID } from "node:crypto";
import { connect, type Socket } from "node:net";

import type { Action, Candle, Connection, LiveMessage, PanelState, Reply } from "@/lib/types";

import { readConfig } from "./config";
import { PanelError } from "./error";

const VERSION = 2;
const RETRY_MS = 1000;
/** Para responder a una petición, y para admitirnos tras conectar. */
const ANSWER_MS = 5000;
/** Lo más que se espera entre dos estados: el coordinador manda uno cada 2 s aunque nada cambie. */
const STATE_MS = 6000;
/** Los límites del coordinador. */
const MAX_LINE = 16 * 1024;
const MAX_SYMBOLS = 8;
const MAX_NAME = 31;
const CANDLES_KEPT = 120;

const SILENT = "El coordinador no responde";
const CUT = "Se ha cortado la conexión con el coordinador y no se ha podido confirmar. Mira la cuenta antes de repetir.";
/** El protocolo no marca lo que no se sabe: solo se distingue por cómo empieza el texto. Aquí, y en ningún otro sitio. */
const UNCONFIRMED = "No se ha podido confirmar";
const NO_ROOM = `Ya hay ${MAX_SYMBOLS} símbolos con la gráfica abierta. Cierra otra pestaña`;

type Listener = { send: (m: LiveMessage) => void; symbol?: string };
type Pending = { action: Action["action"]; resolve: (r: Reply) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

/** Lo que admite el coordinador como símbolo: un solo nombre malo le haría rechazar la lista entera. */
export function validSymbol(name: string): boolean {
  const length = [...name].length;
  return length >= 1 && length <= MAX_NAME && name.isWellFormed() && !/\p{Cc}/u.test(name);
}

/**
 * Una conexión con el coordinador, que se rehace sola. Los campos son privados de verdad (`#`)
 * para que la clave no salga al imprimir el objeto.
 */
export class Link {
  readonly #options: { port: number; key: string; readOnly: boolean };
  #socket!: Socket;
  #retry?: NodeJS.Timeout;
  #silence?: NodeJS.Timeout;
  /** Se cortó por no decir nada: está conectado, pero parado. */
  #silent = false;
  #closed = false;
  #connection: Connection = { status: "connecting", reason: null };
  #state: PanelState | null = null;
  readonly #listeners = new Set<Listener>();
  readonly #pending = new Map<string, Pending>();
  /** Lo que la maestra aceptó y aún no se sabe cómo acabó. */
  readonly #unfinished = new Set<string>();
  readonly #ids: string;
  #lastId = 0;
  /** Símbolos pedidos con la acción `chart`, además de los de las pestañas. */
  #extra: string[] = [];
  /** La última lista enviada por esta conexión. */
  #charted: string[] = [];
  /** El coordinador manda todas las velas una sola vez: aquí quedan para las pestañas que lleguen después. */
  readonly #candles = new Map<string, Candle[]>();

  /** `ids`, con lo que empiezan los identificadores. El coordinador rechaza los repetidos, también los de antes de reiniciar el panel. */
  constructor({ ids = `${randomUUID()}-`, ...options }: { port: number; key: string; readOnly: boolean; ids?: string }) {
    this.#ids = ids;
    this.#options = options;
    this.#connect();
  }

  /** El último estado, o nada si no hay conexión: uno viejo parecería actual. */
  state(): PanelState | null {
    return this.#state;
  }

  connected(): boolean {
    return this.#connection.status === "up";
  }

  /** Espera a que acabe el primer intento de conexión, bien o mal. */
  async settled(): Promise<void> {
    if (this.#connection.status !== "connecting") return;
    await new Promise<void>((resolve) => {
      const leave = this.subscribe((m) => {
        if (m.type !== "connection" || m.status === "connecting") return;
        queueMicrotask(() => leave());
        resolve();
      });
    });
  }

  /** Espera a que haya conexión, como mucho ese tiempo: tras reiniciarse el coordinador, cada una vuelve cuando le toca. */
  async back(ms: number): Promise<void> {
    if (this.connected()) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => done(), ms);
      const leave = this.subscribe((m) => {
        if (m.type === "connection" && m.status === "up") queueMicrotask(() => done());
      });
      const done = () => {
        clearTimeout(timer);
        leave();
        resolve();
      };
    });
  }

  /**
   * Empieza por lo que ya se sabe. Las velas solo llegan a quien da un símbolo, que se
   * pide al coordinador mientras alguien lo mire.
   */
  subscribe(send: (m: LiveMessage) => void, symbol?: string): () => void {
    const listener = { send, symbol };
    this.#listeners.add(listener);
    send({ type: "connection", ...this.#connection });
    if (this.#state) send({ type: "state", ...this.#state });
    if (symbol !== undefined) {
      const candles = this.#candles.get(symbol);
      if (candles) send({ type: "candles", symbol, reset: true, candles });
      if (!this.#wanted().includes(symbol)) send({ type: "no_chart", symbol, reason: NO_ROOM });
      this.#chart();
    }
    return () => {
      if (!this.#listeners.delete(listener) || symbol === undefined) return;
      if (![...this.#listeners].some((l) => l.symbol !== undefined)) this.#extra = [];
      this.#chart();
    };
  }

  /** No se repite nunca: tras un 504 no se sabe si el coordinador lo hizo. */
  request(action: Action): Promise<Reply> {
    if (this.#options.readOnly && action.action !== "history") {
      return Promise.reject(new PanelError("Esta conexión solo puede consultar", 400));
    }
    if (!this.connected()) return Promise.reject(new PanelError(this.#downText(), 503));
    let sent = action;
    if (action.action === "chart") {
      // Se suma a lo que miran las pestañas: sola, les quitaría las velas.
      const symbols = this.#union(action.symbols);
      if (symbols.length > MAX_SYMBOLS) return Promise.reject(new PanelError(NO_ROOM, 400));
      this.#extra = action.symbols;
      this.#keep(symbols);
      sent = { action: "chart", symbols };
    }
    const id = this.#nextId();
    const line = requestLine(id, sent);
    if (Buffer.byteLength(line) > MAX_LINE) {
      return Promise.reject(new PanelError("La petición es demasiado larga", 400));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new PanelError("El coordinador no ha respondido. No se sabe si lo ha hecho", 504, id));
      }, ANSWER_MS);
      this.#pending.set(id, { action: action.action, resolve, reject, timer });
      this.#socket.write(line);
    });
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#retry);
    this.#socket.destroy();
  }

  #connect(): void {
    const started = Date.now();
    const socket = connect({ host: "127.0.0.1", port: this.#options.port, noDelay: true });
    this.#socket = socket;
    this.#charted = [];
    // Un programa ajeno en ese puerto, o un coordinador parado, puede aceptar y no decir nada.
    this.#listen(ANSWER_MS);
    socket.on("connect", () => {
      const { key, readOnly } = this.#options;
      socket.write(`${JSON.stringify({ type: "panel", version: VERSION, key, read_only: readOnly })}\n`);
    });
    // Se corta por líneas antes de pasar a texto: un trozo puede acabar a mitad de una letra.
    let parts: Buffer[] = [];
    socket.on("data", (chunk) => {
      for (let end; (end = chunk.indexOf(10)) >= 0; chunk = chunk.subarray(end + 1)) {
        parts.push(chunk.subarray(0, end));
        const line = Buffer.concat(parts).toString("utf8");
        parts = [];
        try {
          this.#receive(JSON.parse(line));
        } catch {} // un mensaje malo no estropea los demás
      }
      if (chunk.length) parts.push(chunk);
    });
    socket.on("error", () => {}); // después siempre llega `close`
    socket.on("close", () => {
      clearTimeout(this.#silence);
      this.#lost();
      if (!this.#closed) this.#retry = setTimeout(() => this.#connect(), Math.max(0, started + RETRY_MS - Date.now()));
    });
  }

  /** Corta si pasa ese tiempo sin un estado. */
  #listen(ms: number): void {
    clearTimeout(this.#silence);
    this.#silent = false;
    this.#silence = setTimeout(() => {
      this.#silent = true;
      this.#socket.destroy();
    }, ms);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  #receive(message: any): void {
    switch (message?.type) {
      case "refused":
        return this.#become({ status: "refused", reason: String(message.reason) });
      case "state": {
        const { type, ...state } = message;
        this.#state = state;
        this.#listen(STATE_MS);
        // El primer estado es la señal de que el coordinador nos admitió.
        if (!this.connected()) {
          this.#become({ status: "up", reason: null });
          this.#chart();
        }
        return this.#tell({ type, ...state });
      }
      case "candles":
        return this.#receiveCandles(message);
      case "reply": {
        const pending = this.#pending.get(message.id);
        if (!pending) return;
        this.#pending.delete(message.id);
        clearTimeout(pending.timer);
        const { id, ok, error, data } = message;
        if (ok && ["move", "close"].includes(pending.action)) this.#unfinished.add(id);
        return pending.resolve({ id, ok, error, data });
      }
      case "outcome": {
        this.#unfinished.delete(message.id);
        const unknown = !message.ok && (message.error === null || message.error.startsWith(UNCONFIRMED));
        return this.#tell(unknown ? { ...message, unknown } : message);
      }
    }
  }

  #receiveCandles(message: Extract<LiveMessage, { type: "candles" }>): void {
    const { symbol, reset, candles } = message;
    if (!this.#wanted().includes(symbol)) return;
    let kept = this.#candles.get(symbol);
    if (reset) kept = [];
    if (!kept) return; // sobras de una lista anterior: ahora vendrán todas
    const byTime = new Map([...kept, ...candles].map((c) => [c[0], c]));
    this.#candles.set(symbol, [...byTime.values()].sort((a, b) => a[0] - b[0]).slice(-CANDLES_KEPT));
    this.#tell(message);
  }

  #lost(): void {
    this.#state = null;
    this.#candles.clear();
    const pending = [...this.#pending];
    this.#pending.clear();
    for (const [id, { reject, timer }] of pending) {
      clearTimeout(timer);
      reject(new PanelError("Se ha cortado la conexión con el coordinador. No se sabe si lo ha hecho", 504, id));
    }
    // Tras rechazarnos cierra él: el motivo sigue valiendo hasta el intento siguiente.
    if (this.#connection.status !== "refused" || !this.#socket.bytesRead) {
      this.#become({ status: "down", reason: this.#silent ? SILENT : null });
    }
    // Su respuesta ya no llegará: el coordinador solo la da por la conexión que lo pidió.
    const unfinished = [...this.#unfinished];
    this.#unfinished.clear();
    unfinished.forEach((id) => this.#tell({ type: "outcome", id, ok: false, error: CUT, unknown: true }));
  }

  #become(connection: Connection): void {
    const { status, reason } = this.#connection;
    if (status === connection.status && reason === connection.reason) return;
    this.#connection = connection;
    this.#tell({ type: "connection", ...connection });
  }

  #tell(message: LiveMessage): void {
    for (const { send, symbol } of [...this.#listeners]) {
      if (message.type !== "candles" || message.symbol === symbol) send(message);
    }
  }

  #downText(): string {
    const { status, reason } = this.#connection;
    return status === "refused" ? `El coordinador no admite al panel: ${reason}` : "No hay conexión con el coordinador";
  }

  #union(extra: string[]): string[] {
    const open = [...this.#listeners].flatMap((l) => (l.symbol === undefined ? [] : [l.symbol]));
    return [...new Set([...open, ...extra])];
  }

  /** Lo que miran las pestañas, por orden de llegada, y lo pedido aparte. Los que no caben esperan. */
  #wanted(): string[] {
    return this.#union(this.#extra).slice(0, MAX_SYMBOLS);
  }

  #keep(symbols: string[]): void {
    this.#charted = symbols;
    for (const symbol of this.#candles.keys()) if (!symbols.includes(symbol)) this.#candles.delete(symbol);
  }

  /** Pide las velas de lo que se mira ahora, si cambió. */
  #chart(): void {
    if (this.#options.readOnly || !this.connected()) return;
    const symbols = this.#wanted();
    if (symbols.length === this.#charted.length && symbols.every((s) => this.#charted.includes(s))) return;
    this.#keep(symbols);
    this.#socket.write(requestLine(this.#nextId(), { action: "chart", symbols }));
  }

  #nextId(): string {
    return `${this.#ids}${++this.#lastId}`;
  }
}

function requestLine(id: string, action: Action): string {
  return `${JSON.stringify({ ...action, type: "request", id })}\n`;
}

/** Una sola conexión de cada clase por proceso, también al recargar el código en desarrollo. */
export function sharedLink(kind: "read" | "command"): Link {
  const slot = globalThis as { copiadorLinks?: Partial<Record<typeof kind, Link>> };
  const links = (slot.copiadorLinks ??= {});
  return (links[kind] ??= new Link({ ...readConfig(), readOnly: kind === "read" }));
}
