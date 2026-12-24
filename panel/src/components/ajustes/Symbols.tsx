import { exact } from "@/lib/format";
import { symbolNotes } from "@/lib/operar";
import type { PanelState } from "@/lib/types";

export function Symbols({ state }: { state: PanelState }) {
  return (
    <section className="box" aria-label="Símbolos que se copian">
      <h2>Símbolos que se copian</h2>
      <p>Si el precio de la seguidora es peor que el de la maestra por más de la diferencia máxima, no se copia. Esta lista se cambia en config.toml y se aplica al reiniciar el coordinador.</p>
      <table className="sy">
        <thead><tr><th>Símbolo</th><th className="r">Diferencia máxima</th><th><span className="sr">En cada cuenta</span></th></tr></thead>
        <tbody>
          {state.symbols.filter((s) => s.configured).map((s) => (
            <tr key={s.name}>
              <td><b>{s.name}</b></td>
              <td className="r">{exact(s.max_deviation)}</td>
              <td>{symbolNotes(state, s).map(({ text, warn }) => <small key={text} className={warn ? "wa" : "mu"}>{text}</small>)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
