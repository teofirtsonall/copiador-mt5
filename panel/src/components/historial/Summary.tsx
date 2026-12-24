import { money } from "@/lib/format";
import type { Group } from "@/lib/story";
import { sum, totalOf, type Day } from "@/lib/history";
import type { Account } from "@/lib/types";

import { Money } from "../operar/bits";

type Props = {
  /** Vacío si aún no se sabe nada. */
  days: Day[] | null;
  label: string;
  accounts: Account[];
  groups: Group[];
  selected: string | null;
  onSelect: (account: string | null) => void;
};

const count = (n: number) => `${n} ${n === 1 ? "operación" : "operaciones"}`;

export function Summary({ days, label, accounts, groups, selected, onSelect }: Props) {
  const totals = sum(days ?? []);
  // Una operación cerrada en dos días tiene dos filas, pero es una.
  const operations = [...new Set((days ?? []).flatMap((d) => d.rows.map((r) => r.operation)))];
  const chosen = accounts.find((a) => a.account === selected);
  const total = days && totalOf(totals, chosen ? [chosen.account] : accounts.map((a) => a.account)) / 100;
  const note = ({ account, role }: Account) => {
    if (!days) return "";
    const own = operations.flatMap((op) => op.sides.filter((s) => s.account === account).map((s) => ({ kind: op.kind, copied: s.status !== "not_copied" })));
    if (role === "master") return count(own.length);
    const copies = own.filter((s) => s.kind === "master");
    const manual = own.length - copies.length;
    return [copies.length || !manual ? `${copies.filter((s) => s.copied).length} de ${copies.length} copiadas` : "", manual ? `${manual} a mano` : ""].filter(Boolean).join(", ");
  };
  return (
    <section className="box list" aria-label="Cuentas">
      <div className={`sum ${money(total).length > 9 ? "long" : ""}`}>
        <span className="mu">{label}{chosen && `, ${chosen.name}`}</span>
        <Money value={total} unit=" USD" />
      </div>
      <button className="ac" aria-pressed={!chosen} onClick={() => onSelect(null)}>
        <span className="sq" />
        <b>Todas las cuentas</b>
        <span />
        <small>{days && count(operations.length)}</small>
        <small />
      </button>
      {accounts.map((a) => (
        <button key={a.account} className="ac" aria-pressed={a === chosen} onClick={() => onSelect(a.account)}>
          <i className="sq" style={{ background: groups.find((g) => g.accounts.includes(a.account))?.color }} />
          <b>{a.name}</b>
          <Money value={days && (totals[a.account] ?? 0) / 100} />
          <small>{note(a)}</small>
          <small />
        </button>
      ))}
    </section>
  );
}
