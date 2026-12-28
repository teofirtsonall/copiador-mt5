import { lots, since } from "@/lib/format";
import type { Account } from "@/lib/types";

function Signal({ account: { role, up, down_since, trade_problem }, now }: { account: Account; now: number }) {
  if (!up) return <><i className="dot off" /><span className="wa">Sin conexión{down_since !== null && ` ${since(down_since, now)}`}</span></>;
  // La maestra no necesita ese permiso para que se copie lo que abre.
  const problem = role === "slave" && trade_problem;
  return <><i className="dot" />Conectada{problem && <small className="wa">No puede operar: {problem}.</small>}</>;
}

export function Connections({ accounts, now }: { accounts: Account[]; now: number }) {
  return (
    <section className="box" aria-label="Conexiones">
      <h2>Conexiones</h2>
      <p>Si una cuenta pasa 3 segundos sin dar señal, o pierde la conexión con su bróker, se considera desconectada.</p>
      <table>
        <thead><tr><th>Cuenta</th><th>Número</th><th>Señal</th><th className="r">Saldo, USD</th></tr></thead>
        <tbody>
          {accounts.map((a) => (
            <tr key={a.account}>
              <td>{a.name}</td>
              <td className="mu">{a.account}</td>
              <td><Signal account={a} now={now} /></td>
              <td className={`r ${a.up ? "" : "old"}`}>{lots(a.balance)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
