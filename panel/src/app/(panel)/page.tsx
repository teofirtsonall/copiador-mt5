"use client";

import { useState } from "react";

import { Accounts } from "@/components/operar/Accounts";
import { Money } from "@/components/operar/bits";
import { Chart } from "@/components/operar/Chart";
import { Feed } from "@/components/operar/Feed";
import { MasterSide } from "@/components/operar/MasterSide";
import { SlaveSide } from "@/components/operar/SlaveSide";
import { Trades } from "@/components/operar/Trades";
import { useLive } from "@/components/useLive";
import { price } from "@/lib/format";
import { chartSymbol, digitsOf, shown, valueAt } from "@/lib/operar";

const NOTHING = { up: false, positions: [] };

export default function Operar() {
  const [selected, setSelected] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [symbol, setSymbol] = useState<string>();
  const { state, chart, connection } = useLive(symbol);

  if (!state) return <main className="cols" aria-busy><div className="box" /><div className="ce"><div className="box" /><div className="two"><div className="box" /><div className="box" /></div></div><div className="box" /></main>;

  const master = state.accounts.find((a) => a.role === "master");
  const account = state.accounts.find((a) => a.account === selected) ?? master;
  const trade = shown(state, chosen, account?.account ?? "");
  const wanted = chartSymbol(state, trade);
  if (wanted !== symbol) setSymbol(wanted);

  const candles = chart && chart.symbol === wanted ? chart.candles : [];
  const problem = chart?.symbol === wanted ? chart?.problem : null;
  const current = trade?.current ?? candles.at(-1)?.[4] ?? null;
  const digits = digitsOf(state, wanted, [...(trade ? [trade.price, trade.current, trade.sl, trade.tp] : []), ...candles.slice(-20).map((c) => c[4])]);
  const waiting = !wanted ? "No hay símbolos configurados." : master?.up ? "Esperando las velas…" : "Las velas llegarán cuando se conecte la maestra.";

  const select = (next: string) => {
    // Al volver a la maestra se conserva la operación que se estaba viendo.
    setChosen(trade?.id ?? null);
    setSelected(next);
  };
  const result = (stop: number, none: string) =>
    !trade || !stop ? <b>{trade ? none : "–"}</b> : <Money value={valueAt(state, trade.id, stop)} unit=" USD" />;

  return (
    <main className={`cols ${connection.status === "down" || connection.status === "refused" ? "stale" : ""}`}>
      <h1 className="sr">Operar</h1>
      <Accounts state={state} selected={account?.account ?? ""} onSelect={select} />
      <div className="ce">
        <section className="box cb" aria-label="Operación mostrada">
          <div className="ch">
            <h2>{wanted ?? "–"}</h2>
            <div><span>Precio</span><b className={trade && !master?.up ? "old" : ""}>{price(current, digits)}</b></div>
            <div><span>Entrada</span><b>{price(trade?.price ?? null, digits)}</b></div>
            <div><span>Si salta el SL</span>{result(trade?.sl ?? 0, "Sin SL")}</div>
            <div><span>Si llega al TP</span>{result(trade?.tp ?? 0, "Sin TP")}</div>
          </div>
          <Chart
            state={state} symbol={wanted} digits={digits} candles={candles} problem={problem ?? waiting} trade={trade} current={current}
            positions={master?.positions.filter((p) => p.symbol === wanted) ?? []}
          />
        </section>
        <div className="two">
          <Trades
            state={state} master={master ?? NOTHING} shown={trade?.id ?? null}
            onChoose={(position) => {
              setChosen(position);
              setSelected(master?.account ?? null); // una seguidora solo enseña la que tiene copiada
            }}
          />
          <Feed state={state} />
        </div>
      </div>
      <section className="box rt" aria-label="Cuenta elegida">
        {account === master ? account && <MasterSide state={state} account={account} trade={trade} digits={digits} /> : account && <SlaveSide state={state} account={account} />}
      </section>
    </main>
  );
}
