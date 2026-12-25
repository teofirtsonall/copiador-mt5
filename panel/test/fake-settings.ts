import type { PanelState, SymbolInfo } from "@/lib/types";

import type { FakeCoordinator, Panel } from "./fake-coordinator";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Message = any;

/** Los textos de `coordinator/src/file.rs` y `notice.rs`. */
export const EDITED = "Has cambiado config.toml. Reinicia el coordinador para aplicarlo.";
export const unsaved = (who: string, place: string, reason: string) =>
  `${who} está en pausa, pero no se ha guardado: al reiniciar el coordinador se perderá la pausa. Para conservarla, antes de reiniciar escribe pausada = true en config.toml, ${place}. Motivo: ${reason}`;

/**
 * Pausas, lotajes y símbolos, como el coordinador: una pausa se aplica en el acto y después se guarda; lo demás,
 * al guardarse. La respuesta sale antes que el estado.
 */
export class FakeSettings {
  readonly asked: Message[] = [];
  /** Por qué no se puede guardar `config.toml`. */
  problem: string | null = null;
  /** Falso: se queda guardando hasta `finish`. */
  quick = true;
  /** Si esa cuenta tiene un símbolo con ese nombre. */
  has: (account: string, name: string) => boolean = () => true;
  #last?: { request: Message; panel: Panel };
  /** Las pausas puestas que el archivo no dice: de cada cuenta, o `null` la general. Las demás que haya puestas, sí las dice. */
  readonly #unsaved = new Set<string | null>();

  constructor(readonly fake: FakeCoordinator) {}

  receive(request: Message, panel: Panel): object | null {
    this.asked.push(request);
    if (!this.quick) this.#last = { request, panel };
    if (request.action === "pause" && request.paused && !this.#paused(request.account)) {
      this.#unsaved.add(request.account); // hasta que se guarde; se dice solo si falla
      setTimeout(() => this.#apply(request), 0);
    }
    return this.quick ? this.#save(request) : null;
  }

  /** Termina de guardar lo último, en cuanto llegue. */
  async finish(): Promise<void> {
    while (!this.#last) await new Promise((resolve) => setTimeout(resolve, 10));
    const { request, panel } = this.#last;
    this.#last = undefined;
    panel.send(this.#save(request));
  }

  #paused(account: string | null): boolean {
    const { paused, accounts } = this.fake.state;
    return account === null ? paused : accounts.some((a) => a.account === account && a.paused);
  }

  #save(request: Message): object {
    const { action, account, paused } = request;
    const reply = (error: string | null) => ({ type: "reply", id: request.id, ok: error === null, error, data: null });
    const name = this.fake.state.accounts.find((a) => a.account === account)?.name;
    // Una pausa que el archivo no tiene se quita sin él, y la que ya tiene no hace falta guardarla.
    const free = action === "pause" && paused !== this.#unsaved.has(account);
    if (this.problem && !free) {
      if (action !== "pause") return reply(`${this.problem} No se ha cambiado nada.`);
      if (!paused) return reply(`${this.problem} ${name ?? "El copiado"} sigue en pausa.`);
      setTimeout(() => this.fake.push({ pause_unsaved: true }), 10);
      return reply(unsaved(name ?? "El copiado", name ? "debajo de su cuenta" : "al principio", this.problem));
    }
    if (action === "pause") this.#unsaved.delete(account);
    setTimeout(() => {
      this.#apply(request);
      if (!this.#unsaved.size) this.fake.push({ pause_unsaved: false });
    }, 10);
    return reply(null);
  }

  #apply(request: Message): void {
    const state: PanelState = structuredClone(this.fake.state);
    const own = state.accounts.find((a) => a.account === request.account);
    if (request.action === "pause") {
      if (own) own.paused = request.paused;
      else state.paused = request.paused;
    } else if (request.action === "lot") {
      own!.lot = request.mode === "multiplier" ? { mode: "multiplier", factor: request.factor } : { mode: request.mode };
    } else {
      const { name, max_deviation, aliases } = request;
      const missing_in = state.accounts.map((a) => a.account).filter((a) => !this.has(a, aliases[a] ?? name));
      const before = state.symbols.find((s) => s.name === name) ?? { name, digits: null, tick_size: null, tick_value: null };
      const symbol: SymbolInfo = { ...before, configured: true, max_deviation, aliases, missing_in };
      state.symbols = [...state.symbols.filter((s) => s.name !== name), symbol].sort((a, b) => (a.name < b.name ? -1 : 1));
    }
    this.fake.push(state);
  }
}
