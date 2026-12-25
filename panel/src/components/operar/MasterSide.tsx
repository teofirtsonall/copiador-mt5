import { listed, price, since } from "@/lib/format";
import { closeText, matches, type Order } from "@/lib/order";
import { copyPosition, needsPermission, protection, valueAt } from "@/lib/operar";
import type { Account, PanelState, Position } from "@/lib/types";

import { Money, Row } from "./bits";
import { type Arm, CloseButton } from "./CloseButton";
import { Fields, MESSAGE } from "./Fields";
import type { Editing } from "./useDraft";
import { MASTER, type Orders } from "./useOrders";

type Props = {
  state: PanelState; now: number; account: Account; trade: Position | null; digits: number;
  levels: { sl: number; tp: number };
  /** Nada si no se puede mover ni cerrar desde aquí. */
  edit: Editing | null;
  orders: Orders;
  arm: Arm;
};

export function MasterSide({ state, now, account, trade, digits, levels, edit, orders, arm }: Props) {
  const copies = trade ? state.copies.filter((c) => c.master === trade.id && copyPosition(state, c)) : [];
  const down = state.accounts.filter((a) => !a.up && copies.some((c) => c.account === a.account)).map((a) => a.name);
  const order = orders.of(MASTER);
  // Lo que se le está haciendo a esta, no a otra. También si lo pidió otra pestaña.
  const doing = !trade ? null
    : state.master_order?.position === trade.id ? state.master_order.action
    : order?.busy && order.asked.position === trade.id ? order.asked.action : null;
  const stop = (value: number, none: string) => <b className={account.up ? "" : "old"}>{value ? price(value, digits) : none}</b>;
  const result = (value: number) => <Money value={trade && value ? valueAt(state, trade.id, value) : null} unit=" USD" old={!account.up} />;
  return (
    <div className="tk">
      <h2>{account.name}</h2>
      {!account.up && (
        <p className="ban">
          La maestra no está conectada{account.down_since !== null && ` ${since(account.down_since, now)}`}. No se puede mover ni cerrar desde aquí hasta que vuelva.
          {trade && " Lo que ves de ella es lo último que se supo."}
        </p>
      )}
      {account.up && (needsPermission(account) ? <Permission /> : account.trade_problem && (
        <p className="ban">Ahora no se puede mover ni cerrar desde aquí: {account.trade_problem}. {fix(account.trade_problem)}</p>
      ))}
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
          {edit ? <Fields key={trade.id} edit={edit} entry={trade.price} /> : (
            <>
              <div className="fld"><span>Take Profit</span>{stop(trade.tp, "Sin TP")}</div>
              <div className="fld"><span>Stop Loss</span>{stop(trade.sl, "Sin SL")}</div>
            </>
          )}
          <div className="rk">
            <Row name="Si salta el SL">{result(levels.sl)}</Row>
            <Row name="Si llega al TP">{result(levels.tp)}</Row>
          </div>
          {!account.up && copies.length > 0 && <p className="mu">Para cerrar una copia ahora, elige su cuenta a la izquierda.</p>}
        </>
      )}
      {edit && (
        <button
          type="button" className="go" aria-disabled={!edit.dirty || edit.locked}
          // El campo no pierde el foco: así lo escrito se ajusta y se enseña antes de enviarlo.
          onMouseDown={(e) => e.preventDefault()} onKeyDown={(e) => { if (e.repeat) e.preventDefault(); }}
          onClick={edit.send}
        >
          {doing === "close" ? "Cerrando…" : doing ? "Moviendo…" : edit.button ?? "Mueve el SL o el TP"}
        </button>
      )}
      <Message {...{ state, trade, edit, order }} />
      {edit && trade && (
        <CloseButton
          arm={arm} id={`maestra ${trade.id}`} text={closeText(state, trade)} busy={doing === "close"}
          off={!orders.can({ action: "close", position: trade.id })}
          onClose={() => orders.ask({ action: "close", position: trade.id })}
        />
      )}
    </div>
  );
}

/** Lo que pasa con lo pedido o con lo que se prepara. Está siempre, para que se anuncie lo que cambie. */
function Message({ state, trade, edit, order }: Pick<Props, "state" | "trade" | "edit"> & { order: Order | undefined }) {
  const mine = order?.asked.position === trade?.id;
  // Un cambio terminado puede dejar de ser verdad: se movió después en la cuenta, o lo que se rechazó acabó puesto.
  const outdated = mine && order?.asked.action === "move" && order.over && trade !== null && order.seen !== matches(order.asked, trade);
  // De otra solo se habla si el texto la nombra: si no, parecería de esta.
  const own = order && !outdated && (mine || order.text.startsWith(order.name)) ? order : undefined;
  const running = state.master_order !== null || (order !== undefined && order.busy && !order.seen);
  const say = (text: string, bad = false, undo = false) => (
    <p id={MESSAGE} className={`msg ${bad ? "bad" : ""}`} role="status">
      {text}{undo && edit && !edit.locked && <> <button type="button" onClick={edit.reset}>Descartar</button></>}
    </p>
  );
  if (own?.busy && mine) return say(own.text);
  if (running) return own && (own.busy || own.bad) ? say(own.text, own.bad) : say("Hay otro cambio en marcha en la maestra.");
  // Que la cuenta haya cambiado se dice siempre: mover ahora lo desharía.
  const also = edit?.conflict ? ` ${edit.conflict}` : "";
  if (edit?.error) return say(edit.error + also, true, true);
  if (own?.text && (mine || !edit?.dirty)) return say(own.text + also, own.bad, edit?.dirty);
  if (also) return say(also.trim(), false, true);
  if (edit?.dirty) return say("Sin aplicar todavía.", false, true);
  return say(edit ? "Arrastra las líneas en la gráfica o escribe el precio." : "");
}

const fix = (problem: string): string =>
  problem.includes("algorítmico") ? "Actívalo en el MT5 de la maestra: el botón «Trading algorítmico» de arriba y la casilla en las propiedades del EA." : "";

function Permission() {
  return (
    <div className="ban">
      <p>Para mover y cerrar desde aquí falta tu permiso en la maestra. Se da en su MT5:</p>
      <ol>
        <li>Haz clic en el gráfico donde está CopyAgent y pulsa F7.</li>
        <li>En la pestaña de los parámetros de entrada, busca «Maestra: autorizo mover y cerrar desde el panel» (InpManage) y ponlo en «true».</li>
        <li>Pulsa Aceptar. Los botones aparecerán aquí solos.</li>
      </ol>
      <p>Mientras tanto las copias siguen a la maestra: mueve y cierra en MT5.</p>
    </div>
  );
}
