import type { PanelState, Position } from "@/lib/types";

import type { FakeCoordinator, Panel } from "./fake-coordinator";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Message = any;

export const BUSY = "Espera a que termine el cambio anterior.";
export const UNCONFIRMED = "No se ha podido confirmar. Mira el SL que muestra la cuenta antes de repetir.";
const reply = (id: string, error: string | null = null) => ({ type: "reply", id, ok: error === null, error, data: null });

/**
 * Lo pedido a las cuentas, en el orden en que lo cuenta el coordinador: la respuesta, el estado con `master_order`,
 * el `outcome` solo a quien lo pidió, el estado sin él, la foto de la maestra y la de cada copia. Cada paso, cuando
 * lo diga la prueba, o todos seguidos con `run`.
 */
export class FakeOrders {
  /** Lo que ha llegado, sin contar lo demás. */
  readonly asked: Message[] = [];
  /** El motivo con que se rechaza lo que llegue. */
  refusal: string | null = null;
  /** Falso: no contesta, aunque lo haga. */
  replies = true;
  /** Tras cada paso, si se hacen solos. */
  pace: number | null = null;
  #last?: { request: Message; panel: Panel };
  #running = false;

  constructor(readonly fake: FakeCoordinator) {}

  receive(request: Message, panel: Panel): object | null {
    this.asked.push(request);
    const refused = this.refusal ?? (this.#running && request.action !== "close_copy" ? BUSY : null);
    if (refused) return this.replies ? reply(request.id, refused) : null;
    this.#last = { request, panel };
    // La respuesta sale antes que el estado.
    if (request.action === "close_copy") {
      setTimeout(() => this.#change((state) => { this.#copy(state, request.account)!.status = "closing"; }), 0);
    } else {
      this.#running = true;
      const { action, position, sl, tp } = request;
      const order = action === "close" ? { action, position } : { action: "change" as const, position, sl, tp };
      setTimeout(() => this.#running && this.fake.push({ master_order: order }), 0);
    }
    if (this.pace !== null) void this.run(this.pace);
    return this.replies ? reply(request.id) : null;
  }

  /** La respuesta que faltaba, tarde. */
  late(): void {
    const { request, panel } = this.#last!;
    panel.send(reply(request.id));
  }

  /** Lo que contesta la maestra. `state` llega después, como mucho cada 250 ms. */
  outcome(error: string | null = null): void {
    const { request, panel } = this.#last!;
    this.#running = false;
    panel.send({ type: "outcome", id: request.id, ok: error === null, error });
    this.fake.push({ master_order: null });
  }

  /** La foto de la maestra ya lo enseña, y las copias conectadas empiezan. */
  master(): void {
    const { action, position } = this.#last!.request;
    this.#change((state) => {
      this.#apply(state, state.accounts[0].account, position);
      for (const copy of state.copies.filter((c) => c.master === position && c.position !== null)) {
        const up = state.accounts.find((a) => a.account === copy.account)!.up;
        copy.status = action === "close" ? (up ? "closing" : "closes_on_return") : up ? "changing" : "moves_on_return";
      }
    });
  }

  /** La foto de esa copia ya lo enseña. */
  copy(account: string): void {
    this.#change((state) => {
      const copy = this.#copy(state, account)!;
      this.#apply(state, account, copy.position!);
      copy.status = this.#last!.request.action === "move" ? "same" : "not_copied";
    });
  }

  async run(pace: number): Promise<void> {
    const wait = () => new Promise((resolve) => setTimeout(resolve, pace));
    const { request } = this.#last!;
    await wait();
    if (request.action === "close_copy") return this.copy(request.account);
    this.outcome();
    await wait();
    this.master();
    for (const copy of this.fake.state.copies.filter((c) => c.master === request.position && c.position !== null)) {
      if (!this.fake.state.accounts.find((a) => a.account === copy.account)!.up) continue;
      await wait();
      this.copy(copy.account);
    }
  }

  #copy = (state: PanelState, account: string) => state.copies.find((c) => c.master === this.#last!.request.position && c.account === account);

  #apply(state: PanelState, account: string, position: string): void {
    const own = state.accounts.find((a) => a.account === account)!;
    const { action, sl, tp } = this.#last!.request;
    if (action !== "move") own.positions = own.positions.filter((p) => p.id !== position);
    else own.positions = own.positions.map((p): Position => (p.id === position ? { ...p, sl: sl ?? p.sl, tp: tp ?? p.tp } : p));
  }

  #change(edit: (state: PanelState) => void): void {
    const state = structuredClone(this.fake.state);
    edit(state);
    this.fake.push(state);
  }
}
