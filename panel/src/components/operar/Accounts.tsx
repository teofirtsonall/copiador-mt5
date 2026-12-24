import { lots } from "@/lib/format";
import { accountNote, total } from "@/lib/operar";
import type { PanelState } from "@/lib/types";

import { Money } from "./bits";

export function Accounts({ state, selected, onSelect }: { state: PanelState; selected: string; onSelect: (account: string) => void }) {
  const { value, counted, of } = total(state);
  return (
    <section className="box list" aria-label="Cuentas">
      <div className={`sum ${Math.abs(value) >= 10_000 ? "long" : ""}`}>
        <span className="mu">Resultado abierto{counted < of && `, ${counted} de ${of} cuentas`}</span>
        <Money value={counted ? value : null} unit=" USD" />
      </div>
      {state.accounts.map((a, i) => {
        const note = accountNote(state, a);
        // De una cuenta caída no se sabe cuánto lleva: su último resultado parecería actual.
        const open = a.up && a.positions.length ? a.positions.reduce((sum, p) => sum + p.profit, 0) : null;
        return (
          <button key={a.account} className={`ac ${a.up ? "" : "off"}`} aria-pressed={a.account === selected} onClick={() => onSelect(a.account)}>
            <span className={`av ${a.role === "master" ? "m" : ""}`} aria-hidden>{a.role === "master" ? "M" : i}</span>
            <b>{a.name}</b>
            <Money value={open} />
            <small className={note.warn ? "wa" : ""}>{note.text}</small>
            <small className={a.up ? "" : "old"}><span className="sr">Saldo </span>{lots(a.balance)}</small>
          </button>
        );
      })}
    </section>
  );
}
