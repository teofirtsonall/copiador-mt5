import { hour, money } from "@/lib/format";
import { type Cell, dayName, dayOf, type Row } from "@/lib/history";
import type { Group } from "@/lib/story";
import type { Operation } from "@/lib/types";

type Props = {
  rows: Row[];
  now: Date;
  groups: Group[];
  /** Lo que se dice si no hay ninguna. */
  message: string;
  selected: Operation | null;
  onSelect: (operation: Operation) => void;
};

export const operationName = (op: Operation) => `${op.side === "buy" ? "Compra" : "Venta"} de ${op.symbol}`;

const STATUS = { open: "Abierta", unconfirmed: "Sin confirmar", no_data: "Sin dato" };
const counted = ({ kind, count }: { kind: keyof typeof STATUS; count: number }) => `${count} ${STATUS[kind].toLowerCase()}${kind === "open" && count > 1 ? "s" : ""}`;

/** Lo de una cuenta, o la suma de varias y cuántas faltan en ella. */
export function Result({ cells, now }: { cells: Cell[]; now: Date }) {
  const closed = cells.filter((c) => c.kind === "closed");
  const other = cells.filter((c) => c.kind === "other_day");
  const missing = (["open", "unconfirmed", "no_data"] as const).map((kind) => ({ kind, count: cells.filter((c) => c.kind === kind).length })).filter((m) => m.count);
  if (!closed.length) {
    if (missing.length) return <span className="mu">{missing.length === 1 ? STATUS[missing[0].kind] : missing.map(counted).join(", ")}</span>;
    return <span className="mu">{other.length ? dayName(other[0].day, now) : "–"}</span>;
  }
  const text = money(closed.reduce((n, c) => n + c.cents, 0) / 100);
  return (
    <>
      <span className={text.startsWith("+") ? "up" : text.startsWith("−") ? "dn" : ""}>{text}</span>
      {missing.map((m) => <span key={m.kind} className="mu">, {counted(m)}</span>)}
    </>
  );
}

function copied(op: Operation): { text: string; warn: boolean } {
  if (op.kind === "foreign") return { text: "Abierta a mano", warn: false };
  const copies = op.sides.filter((s) => s.account !== op.account);
  const done = copies.filter((s) => s.status !== "not_copied");
  if (!copies.length) return { text: "–", warn: false };
  if (!done.length) return { text: "No copiada", warn: true };
  if (done.length === copies.length && op.sides.every((s) => s.status === "open")) return { text: "Abierta", warn: false };
  return { text: `En ${done.length} de ${copies.length}`, warn: done.length < copies.length };
}

export function Table({ rows, now, groups, message, selected, onSelect }: Props) {
  // Con importes de cinco cifras, las columnas se juntan para que quepan.
  const long = rows.some(({ cells }) => Object.values(cells).some((c) => c.kind === "closed" && Math.abs(c.cents) >= 1_000_000));
  return (
    <section className={`box tb ${long ? "long" : ""}`} aria-label="Operaciones">
      {!rows.length ? <p className="none">{message}</p> : (
        <table>
          <thead>
            <tr><th>Abierta</th><th>Operación</th><th>Copia</th>{groups.map((g) => <th key={g.accounts[0]} className="r">{g.name}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map(({ operation: op, cells }, i) => {
              const copy = copied(op);
              return (
                <tr key={`${op.account} ${op.position} ${i}`} className={op === selected ? "on" : ""}>
                  <td>
                    <button aria-pressed={op === selected} onClick={() => onSelect(op)}>{dayName(dayOf(op.opened_at), now)}, {hour(op.opened_at)}</button>
                  </td>
                  <td>{operationName(op)}</td>
                  <td className={copy.warn ? "wa" : "mu"}>{copy.text}</td>
                  {groups.map((g) => <td key={g.accounts[0]} className="r"><Result now={now} cells={g.accounts.flatMap((a) => cells[a] ?? [])} /></td>)}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
