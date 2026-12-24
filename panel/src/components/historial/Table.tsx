import { hour, money } from "@/lib/format";
import { type Cell, dayName, dayOf, type OperationView, type Row } from "@/lib/history";
import type { Group } from "@/lib/story";

type Props = {
  rows: Row[];
  now: Date;
  groups: Group[];
  /** Lo que se dice si no hay ninguna. */
  message: string;
  selected: OperationView | null;
  onSelect: (operation: OperationView) => void;
};

export const operationName = (op: Pick<OperationView, "side" | "symbol">) => `${op.side === "buy" ? "Compra" : "Venta"} de ${op.symbol}`;

const STATUS = { open: "Abierta", unconfirmed: "Sin confirmar", no_data: "Sin dato", earlier: "Cerrada antes", other_day: "Otro día" };
const ONE = { ...STATUS, other_day: "en otro día" };
const MANY = { ...ONE, open: "Abiertas", earlier: "Cerradas antes" };
const KINDS = Object.keys(STATUS) as (keyof typeof STATUS)[];
const counted = ({ kind, count }: { kind: keyof typeof STATUS; count: number }) => `${count} ${(count > 1 ? MANY : ONE)[kind].toLowerCase()}`;

/** Lo de una cuenta, o la suma de varias y cuántas faltan en ella. */
export function Result({ cells, now }: { cells: Cell[]; now: Date }) {
  const closed = cells.filter((c) => c.kind === "closed");
  const missing = KINDS.map((kind) => ({ kind, count: cells.filter((c) => c.kind === kind).length })).filter((m) => m.count);
  const days = new Set(cells.map((c) => (c.kind === "other_day" ? c.day : "")));
  if (!closed.length) {
    const [day] = days;
    const text = !missing.length ? "–" : days.size === 1 && day ? dayName(day, now) : missing.length === 1 ? STATUS[missing[0].kind] : missing.map(counted).join(", ");
    return <span className="mu">{text}</span>;
  }
  const text = money(closed.reduce((n, c) => n + c.cents, 0) / 100);
  return (
    <>
      <span className={text.startsWith("+") ? "up" : text.startsWith("−") ? "dn" : ""}>{text}</span>
      {missing.map((m) => <span key={m.kind} className="mu">, {counted(m)}</span>)}
    </>
  );
}

/** `more` va en otra línea si no cabe en la misma. */
function copied(op: OperationView): { text: string; more?: string; warn: boolean } {
  if (op.kind === "foreign") return { text: "Abierta a mano", warn: false };
  const copies = op.sides.filter((s) => s.account !== op.account);
  const missed = copies.filter((s) => s.status === "not_copied").length;
  // Con su posición conocida se copió seguro: la duda es si sigue abierta, y eso va en su columna.
  const doubt = copies.filter((s) => s.position === null && (s.status === "unconfirmed" || s.status === "open")).length;
  const count = `En ${copies.length - missed - doubt} de ${copies.length}`;
  if (!copies.length) return { text: "–", warn: false };
  if (missed === copies.length) return { text: "No copiada", warn: true };
  if (doubt === copies.length) return { text: "Sin confirmar", warn: true };
  const unsure = `${doubt} sin confirmar`;
  if (doubt) return missed ? { text: `${count}, `, more: unsure, warn: true } : { text: unsure, warn: true };
  if (op.sides.every((s) => s.status === "open")) return { text: "Abierta", warn: false };
  return { text: count, warn: missed > 0 };
}

export function Table({ rows, now, groups, message, selected, onSelect }: Props) {
  // Con importes de cinco cifras o los estados más largos, las columnas se juntan para que quepan.
  const wide = (c: Cell) => (c.kind === "closed" ? Math.abs(c.cents) >= 1_000_000 : c.kind === "earlier" || c.kind === "unconfirmed");
  const long = rows.some(({ cells }) => Object.values(cells).some(wide));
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
                  <td className={copy.warn ? "wa" : "mu"}>{copy.text}<wbr />{copy.more}</td>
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
