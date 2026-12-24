import { listed, price, since } from "@/lib/format";
import { copyPosition, protection, valueAt } from "@/lib/operar";
import type { Account, PanelState, Position } from "@/lib/types";

import { Money, Row } from "./bits";

type Props = { state: PanelState; now: number; account: Account; trade: Position | null; digits: number };

export function MasterSide({ state, now, account, trade, digits }: Props) {
  const copies = trade ? state.copies.filter((c) => c.master === trade.id && copyPosition(state, c)) : [];
  const down = state.accounts.filter((a) => !a.up && copies.some((c) => c.account === a.account)).map((a) => a.name);
  const stop = (value: number, none: string) => <b className={account.up ? "" : "old"}>{value ? price(value, digits) : none}</b>;
  return (
    <div className="tk">
      <h2>{account.name}</h2>
      {!account.up && (
        <p className="ban">
          La maestra no está conectada{account.down_since !== null && ` ${since(account.down_since, now)}`}.
          {trade && " Lo que ves de ella es lo último que se supo."}
        </p>
      )}
      {account.up && down.length > 0 && (
        <p className="ban">{listed(down)} no {down.length > 1 ? "están conectadas. Recibirán" : "está conectada. Recibirá"} los cambios cuando {down.length > 1 ? "vuelvan" : "vuelva"}.</p>
      )}
      {!trade ? (
        <>
          <p>{account.up ? "No hay ninguna operación abierta." : "No se le conoce ninguna operación abierta."}</p>
          <p className="mu">La próxima que abras en la maestra aparecerá aquí.</p>
        </>
      ) : (
        <>
          {!account.up && protection(state, trade.id).map(({ text, warn }) => <p key={text} className={warn ? "wa" : ""}>{text}</p>)}
          <div className="fld"><span>Take Profit</span>{stop(trade.tp, "Sin TP")}</div>
          <div className="fld"><span>Stop Loss</span>{stop(trade.sl, "Sin SL")}</div>
          <div className="rk">
            <Row name="Si salta el SL"><Money value={trade.sl ? valueAt(state, trade.id, trade.sl) : null} unit=" USD" old={!account.up} /></Row>
            <Row name="Si llega al TP"><Money value={trade.tp ? valueAt(state, trade.id, trade.tp) : null} unit=" USD" old={!account.up} /></Row>
          </div>
          {account.up && <p className="mu">Mueve y cierra en MT5: las copias siguen a la maestra.</p>}
        </>
      )}
    </div>
  );
}
