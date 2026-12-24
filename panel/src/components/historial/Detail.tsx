import Link from "next/link";

import { listed, lots, money, price } from "@/lib/format";
import { awaited, type OperationView, type SideView } from "@/lib/history";
import { digitsOf } from "@/lib/operar";
import { reasons, span, steps } from "@/lib/story";
import type { PanelState } from "@/lib/types";

import { Row } from "../operar/bits";
import { operationName } from "./Table";

function Outcome({ side, own }: { side: SideView; own: boolean }) {
  if (side.status === "closed" && side.profit !== null) {
    return <span className={side.profit > 0 ? "up" : side.profit < 0 ? "dn" : ""}>{money(side.profit)}</span>;
  }
  const open = side.position === null && !own ? "Sin confirmar" : "Abierta";
  return <span className="mu">{{ open, unconfirmed: "Sin confirmar", earlier: "Cerrada antes", not_copied: "No copiada", no_data: "Sin dato", closed: "Sin dato" }[side.status]}</span>;
}

type Props = { state: PanelState; gone: Record<string, number>; operation: OperationView; now: Date };

export function Detail({ state, gone, operation: op, now }: Props) {
  const name = (account: string) => state.accounts.find((a) => a.account === account)?.name ?? "otra cuenta";
  // Si la cuenta donde se abrió ya no está, valen los precios de la primera que haya.
  const source = op.sides.find((s) => s.account === op.account) ?? op.sides[0];
  const digits = digitsOf(state, op.symbol, [source?.price, source?.close_price].filter((p) => p != null));
  const story = steps(op, name, now);
  const why = reasons(op, name);
  const copied = op.kind === "master" && op.sides.some((s) => s.account !== op.account && s.status !== "not_copied");
  const lost = op.sides.filter((s) => s.status === "no_data");
  // De una cuenta caída o sin recuperar no se sabe si MT5 lo tiene. Al volver solo se le pide lo reciente: tampoco se promete.
  const where = (side: SideView) => {
    const account = state.accounts.find((a) => a.account === side.account);
    if (account && !account.up) return "away";
    return awaited(op, side, state, gone) || account?.recovered === false ? "coming" : "lost";
  };
  const names = (place: ReturnType<typeof where>) => lost.filter((s) => where(s) === place).map((s) => name(s.account));
  const [coming, away, without] = [names("coming"), names("away"), names("lost")];
  const timeline = <ul className="line">{story.map(({ when, text }, i) => <li key={i}><span>{when}</span><span>{text}</span></li>)}</ul>;
  return (
    <div className="tk">
      <div>
        <h2>{operationName(op)}</h2>
        <p className="mu">{span(op, now)}</p>
      </div>
      <table className="mini">
        <thead><tr><th>Cuenta</th><th className="r">Lotes</th><th className="r">Resultado</th></tr></thead>
        <tbody>
          {op.sides.map((s) => (
            <tr key={s.account}><td>{name(s.account)}</td><td className="r">{lots(s.volume)}</td><td className="r"><Outcome side={s} own={s.account === op.account} /></td></tr>
          ))}
        </tbody>
      </table>
      <div className="rk">
        <Row name="Entrada"><b>{price(source?.price ?? null, digits)}</b></Row>
        {source?.close_price != null && <Row name="Salida"><b>{price(source.close_price, digits)}</b></Row>}
      </div>
      {coming.length > 0 && <p className="mu">Esperando el resultado de {listed(coming)}.</p>}
      {away.length > 0 && <p className="mu">Falta el resultado de {listed(away)}, que {away.length > 1 ? "están desconectadas" : "está desconectada"}.</p>}
      {without.length > 0 && <p className="mu">Falta el resultado de {listed(without)} en el historial de MT5. No suma.</p>}
      {copied && <><h3>Cómo se copió</h3>{timeline}</>}
      {op.kind === "foreign" && <><h3>Abierta a mano</h3><p>No la abrió el copiador, y no la toca.</p>{timeline}</>}
      {why.length > 0 && (
        <>
          <h3>Por qué no se copió</h3>
          {why.map(({ names, text }) => <p key={text}>{(copied || why.length > 1) && <span className="mu who">{names}</span>}{text}</p>)}
          {!copied && story.length > 0 && timeline}
        </>
      )}
      {op.kind === "master" && source?.account === op.account && source.status === "open" && (
        <Link className="sm" href={`/?operacion=${encodeURIComponent(op.position)}`}>Ver en Operar</Link>
      )}
    </div>
  );
}
