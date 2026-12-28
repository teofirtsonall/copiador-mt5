import { readFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";

import type { PanelState } from "@/lib/types";

/** Los ejemplos del contrato, uno por línea. Desde `panel/`: Playwright no admite `import.meta`. */
export function examples(name: "from_panel" | "to_panel") {
  const text = readFileSync(`../protocol/${name}.jsonl`, "utf8");
  return text.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

export const STATE: { type: "state" } & PanelState = examples("to_panel").find((m) => m.type === "state");

const BEAT_MS = 2000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Message = any;

/** Una conexión de un panel, con lo que ha mandado. */
export class Panel {
  readonly received: Message[] = [];
  constructor(readonly socket: Socket) {}

  send(message: Message): void {
    this.socket.write(`${JSON.stringify(message)}\n`);
  }

  charts(): string[][] {
    return this.received.filter((m) => m.action === "chart").map((m) => m.symbols);
  }
}

/** Habla como el coordinador: admite o rechaza, manda el estado y contesta lo que diga `answer`. */
export class FakeCoordinator {
  readonly panels: Panel[] = [];
  readonly arrivals: number[] = [];
  port = 0;
  refusal: string | null = null;
  /** Lo primero que manda a quien admite. */
  state: PanelState = STATE;
  /** Falso: acepta la conexión y no dice nada. */
  greets = true;
  /** Falso: sigue conectado, pero ya no manda el estado cada 2 s. */
  beats = true;
  /** Sin nada que devolver, no contesta. */
  answer: (request: Message, panel: Panel) => object | null = ({ id }) => ({ type: "reply", id, ok: true, error: null, data: null });
  #server?: Server;
  #beat?: NodeJS.Timeout;
  readonly #admitted = new Set<Panel>();

  static async start(): Promise<FakeCoordinator> {
    const fake = new FakeCoordinator();
    await fake.listen();
    return fake;
  }

  async listen(): Promise<void> {
    this.#server = createServer((socket) => this.#accept(socket));
    await new Promise<void>((resolve) => this.#server!.listen(this.port, "127.0.0.1", resolve));
    this.port = (this.#server.address() as { port: number }).port;
    this.#beat = setInterval(() => {
      // Como el de verdad: lo mismo, con la hora de ahora.
      this.state = { ...this.state, at: this.state.at + BEAT_MS };
      if (this.beats) this.#admitted.forEach((p) => p.send({ ...this.state, type: "state" }));
    }, BEAT_MS);
  }

  async stop(): Promise<void> {
    if (!this.#server) return;
    clearInterval(this.#beat);
    this.#admitted.clear();
    const closed = new Promise((resolve) => this.#server!.close(resolve));
    this.#server = undefined;
    this.panels.forEach((p) => p.socket.destroy());
    await closed;
  }

  /** Guarda resultados: `results` crece, y se avisa a los paneles. */
  stored(change: Partial<PanelState> = {}): void {
    this.push({ results: this.state.results + 1, ...change });
  }

  /** Manda el estado con esos cambios. */
  push(change: Partial<PanelState>): void {
    this.state = { ...this.state, ...change };
    this.#admitted.forEach((p) => p.send({ ...this.state, type: "state" }));
  }

  /** La última conexión de esa clase. */
  panel(readOnly = false): Panel {
    return this.panels.filter((p) => p.received[0]?.read_only === readOnly).at(-1)!;
  }

  #accept(socket: Socket): void {
    const panel = new Panel(socket);
    this.panels.push(panel);
    this.arrivals.push(Date.now());
    let text = "";
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("close", () => this.#admitted.delete(panel));
    socket.on("data", (chunk) => {
      const lines = (text + chunk).split("\n");
      text = lines.pop()!;
      for (const message of lines.map((l) => JSON.parse(l))) {
        panel.received.push(message);
        if (message.type === "panel") {
          if (!this.greets) continue;
          if (this.refusal === null) {
            this.#admitted.add(panel);
            panel.send({ ...this.state, type: "state" });
          } else socket.end(`${JSON.stringify({ type: "refused", reason: this.refusal })}\n`);
        } else {
          const answer = this.answer(message, panel);
          if (answer) panel.send(answer);
        }
      }
    });
  }
}
