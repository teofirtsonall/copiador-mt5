"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";

import { Accounts } from "@/components/operar/Accounts";
import { Money } from "@/components/operar/bits";
import { Chart } from "@/components/operar/Chart";
import { Feed } from "@/components/operar/Feed";
import { MasterSide } from "@/components/operar/MasterSide";
import { SlaveSide } from "@/components/operar/SlaveSide";
import { Trades } from "@/components/operar/Trades";
import { useLive } from "@/components/useLive";
import { price } from "@/lib/format";
import { chartOf, NOTHING_CHOSEN, select, settle } from "@/lib/choice";
import { stale } from "@/lib/live";
import { digitsOf, valueAt } from "@/lib/operar";

const NOTHING = { up: false, positions: [] };

const LOADING = <main className="cols" aria-busy><div className="box" /><div className="ce"><div className="box" /><div className="two"><div className="box" /><div className="box" /></div></div><div className="box" /></main>;

export default function Page() {
  return <Suspense fallback={LOADING}><Operar /></Suspense>;
}

function Operar() {
  // Desde el historial se llega con una operación ya elegida.
  const asked = useSearchParams().get("operacion");
  const [choice, setChoice] = useState({ ...NOTHING_CHOSEN, trade: asked });
  const live = useLive(choice.symbol);
  const { state, chart, now } = live;

  if (!state) return LOADING;

  const master = state.accounts.find((a) => a.role === "master");
  const settled = settle(state, choice);
  if (settled.choice !== choice) setChoice(settled.choice);
  const { account, trade, choice: { symbol } } = settled;

  const { candles, message, old } = chartOf(state, chart, symbol);
  // El precio sale de la operación o, si no hay, de la última vela.
  const fresh = (master?.up ?? false) && (trade !== null || !old);
  const current = trade?.current ?? candles.at(-1)?.[4] ?? null;
  const digits = digitsOf(state, symbol, [...(trade ? [trade.price, trade.current, trade.sl, trade.tp] : []), ...candles.slice(-20).map((c) => c[4])]);

  const result = (stop: number, none: string) =>
    !trade || !stop ? <b>{trade ? none : "–"}</b> : <Money value={valueAt(state, trade.id, stop)} unit=" USD" old={!master?.up} />;

  return (
    <main className={`cols ${stale(live) ? "stale" : ""}`}>
      <h1 className="sr">Operar</h1>
      <Accounts state={state} selected={account?.account ?? ""} onSelect={(next) => setChoice(select(state, choice, next))} />
      <div className="ce">
        <section className="box cb" aria-label="Operación mostrada">
          <div className="ch">
            <h2>{symbol ?? "–"}</h2>
            <div><span>Precio</span><b className={fresh ? "" : "old"}>{price(current, digits)}</b></div>
            <div><span>Entrada</span><b>{price(trade?.price ?? null, digits)}</b></div>
            <div><span>Si salta el SL</span>{result(trade?.sl ?? 0, "Sin SL")}</div>
            <div><span>Si llega al TP</span>{result(trade?.tp ?? 0, "Sin TP")}</div>
          </div>
          <Chart
            state={state} symbol={symbol} digits={digits} candles={candles} message={message} trade={trade} current={current} fresh={fresh}
            old={old} live={master?.up ?? false}
            positions={master?.positions.filter((p) => p.symbol === symbol) ?? []}
          />
        </section>
        <div className="two">
          <Trades
            state={state} master={master ?? NOTHING} shown={trade?.id ?? null}
            // Vuelve a la maestra: una seguidora solo enseña la que tiene copiada.
            onChoose={(position) => setChoice({ ...choice, account: null, trade: position })}
          />
          <Feed notices={state.notices} now={now} />
        </div>
      </div>
      <section className="box rt" aria-label="Cuenta elegida">
        {account === master ? account && <MasterSide state={state} now={now} account={account} trade={trade} digits={digits} /> : account && <SlaveSide state={state} now={now} account={account} />}
      </section>
    </main>
  );
}
