import { lots } from "@/lib/format";
import { copySummary } from "@/lib/operar";
import type { PanelState, Position } from "@/lib/types";

import { Money } from "./bits";

type Props = { state: PanelState; master: { up: boolean; positions: Position[] }; shown: string | null; onChoose: (position: string) => void };

export function Trades({ state, master, shown, onChoose }: Props) {
  const { positions, up } = master;
  return (
    <section className="box" aria-labelledby="trades">
      <h3 id="trades">Operaciones de la maestra</h3>
      {!positions.length ? (
        <p className="none">No hay ninguna abierta.</p>
      ) : (
        <table>
          <thead>
            <tr><th>Operación</th><th className="r">Lotes</th><th>Copia</th><th className="r">Resultado</th></tr>
          </thead>
          <tbody>
            {positions.map((p) => {
              const copies = copySummary(state, p.id);
              const on = p.id === shown;
              return (
                <tr key={p.id} className={on && positions.length > 1 ? "on" : ""}>
                  <td className={p.side === "buy" ? "up" : "dn"}>
                    <button aria-pressed={on} onClick={() => onChoose(p.id)}>{p.side === "buy" ? "Compra" : "Venta"} {p.symbol}</button>
                  </td>
                  <td className="r">{lots(p.volume)}</td>
                  <td className={copies.mark === "copiada" ? "" : "mu"}>{copies.text}</td>
                  <td className="r"><Money value={up ? p.profit : null} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
