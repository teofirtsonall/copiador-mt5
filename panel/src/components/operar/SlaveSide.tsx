import { lots, price, since } from "@/lib/format";
import { copyOf, copyPosition, digitsOf, example, foreign, statusText } from "@/lib/operar";
import type { Account, PanelState } from "@/lib/types";

import { Money, Row } from "./bits";
import { type Arm, CloseButton } from "./CloseButton";
import type { Orders } from "./useOrders";

const MODES = { same: "El mismo que la maestra", multiplier: "Multiplicar por un factor", proportional: "Proporcional al saldo" };

type Props = { state: PanelState; now: number; account: Account; orders: Orders; arm: Arm };

export function SlaveSide({ state, now, account, orders, arm }: Props) {
  const { up, lot, down_since, trade_problem } = account;
  const paused = state.paused || account.paused;
  const copy = copyOf(state, account.account);
  const position = copy && copyPosition(state, copy);
  const others = foreign(state, account);
  const source = state.accounts.flatMap((a) => a.positions).find((p) => p.id === copy?.master);
  const digits = position ? digitsOf(state, source?.symbol, [position.price, position.sl, position.tp]) : 2;
  const opens = example(state, account);
  const stop = (value: number | undefined, none: string) => (
    <b className={up ? "" : "old"}>{value === undefined ? "–" : value ? price(value, digits) : none}</b>
  );
  let status = copy ? statusText(copy) : others.length ? "Ocupada" : "Libre";
  if (!up && (!copy || copy.status === "same")) status = "Sin conexión";
  // Lo que se dijo de una copia no vale para la siguiente.
  const last = orders.of(account.account);
  const order = !copy || copy.master === last?.asked.position ? last : undefined;
  const closing = copy?.status === "closing" || (order?.busy ?? false);
  return (
    <div className="tk">
      <h2>{account.name}</h2>
      {!up && <p className="ban">Sin conexión{down_since !== null && ` ${since(down_since, now)}`}. Mientras tanto no recibe operaciones nuevas.</p>}
      {up && trade_problem && <p className="ban">No puede operar: {trade_problem}. Mientras tanto no recibe operaciones ni cambios.</p>}
      <p className="mu">
        {paused ? "En pausa: no copia operaciones nuevas." : !up ? "Volverá a copiar cuando se conecte." : trade_problem ? "Volverá a copiar cuando se arregle." : "Copia las operaciones nuevas."}
      </p>
      {lot && <div className="fld"><span>Lotaje</span><b>{MODES[lot.mode]}</b></div>}
      {lot?.mode === "multiplier" && <div className="fld"><span>Factor</span><b>{lots(lot.factor)}</b></div>}
      {opens !== null && (
        <p className="mu">
          {opens > 0 ? `Si abres 0,10 en la maestra, aquí se abrirán ${lots(opens)}.` : "Si abres 0,10 en la maestra, aquí sale menos de 0,01."}
        </p>
      )}
      <div className="rk">
        <Row name="Stop Loss">{stop(position?.sl, "Sin SL")}</Row>
        <Row name="Take Profit">{stop(position?.tp, "Sin TP")}</Row>
        <Row name="Estado"><span>{status}</span></Row>
      </div>
      <p className={`msg ${order?.bad ? "bad" : ""} ${order?.text ? "" : "sr"}`} role="status">{order?.text}</p>
      {copy && position && up && !trade_problem && copy.status !== "unconfirmed" && (
        <CloseButton
          arm={arm} id={`copia ${account.account} ${position.id}`} text="Cerrar esta copia" busy={closing}
          off={!orders.can({ action: "close_copy", position: copy.master, account: account.account })}
          onClose={() => orders.ask({ action: "close_copy", position: copy.master, account: account.account })}
        />
      )}
      {others.length > 0 && (
        <div className="rk">
          <b>{others.length > 1 ? "Posiciones ajenas" : "Posición ajena"}</b>
          {others.map((p) => (
            <Row key={p.id} name={`${p.side === "buy" ? "Compra" : "Venta"} ${p.symbol}, ${lots(p.volume)}`}><Money value={up ? p.profit : null} /></Row>
          ))}
          <p className="mu">{others.length > 1 ? "No las abrió el copiador. El panel solo las muestra." : "No la abrió el copiador. El panel solo la muestra."}</p>
        </div>
      )}
    </div>
  );
}
