import Link from "next/link";

import { listed, lots, money, price } from "@/lib/format";
import { digitsOf } from "@/lib/operar";
import { reasons, span, steps } from "@/lib/story";
import type { Operation, OperationSide, PanelState } from "@/lib/types";

import { Row } from "../operar/bits";
import { operationName } from "./Table";

function Outcome({ side, own }: { side: OperationSide; own: boolean }) {
  if (side.status === "closed" && side.profit !== null) {
    return <span className={side.profit > 0 ? "up" : side.profit < 0 ? "dn" : ""}>{money(side.profit)}</span>;
  }
  const open = side.position === null && !own ? "Sin confirmar" : "Abierta";
  return <span className="mu">{{ open, not_copied: "No copiada", no_data: "Sin dato", closed: "Sin dato" }[side.status]}</span>;
}

export function Detail({ state, operation: op, now }: { state: PanelState; operation: Operation; now: Date }) {
  const name = (account: string) => state.accounts.find((a) => a.account === account)?.name ?? "otra cuenta";
  // Si la cuenta donde se abrió ya no está, valen los precios de la primera que haya.
  const source = op.sides.find((s) => s.account === op.account) ?? op.sides[0];
  const digits = digitsOf(state, op.symbol, [source?.price, source?.close_price].filter((p) => p != null));
  const story = steps(op, name, now);
  const why = reasons(op, name);
  const copied = op.kind === "master" && op.sides.some((s) => s.account !== op.account && s.status !== "not_copied");
  const without = op.sides.filter((s) => s.status === "no_data").map((s) => name(s.account));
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
