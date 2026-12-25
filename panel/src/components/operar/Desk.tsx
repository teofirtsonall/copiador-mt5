import { price } from "@/lib/format";
import { chartOf, type Choice, select, settle } from "@/lib/choice";
import { type Live, stale } from "@/lib/live";
import { digitsOf, needsPermission, valueAt } from "@/lib/operar";
import type { PanelState } from "@/lib/types";

import { Accounts } from "./Accounts";
import { Money } from "./bits";
import { Chart } from "./Chart";
import { useArm } from "./CloseButton";
import { Feed } from "./Feed";
import { MasterSide } from "./MasterSide";
import { SlaveSide } from "./SlaveSide";
import { Trades } from "./Trades";
import { useDraft } from "./useDraft";
import { MASTER, useOrders } from "./useOrders";

const NOTHING = { up: false, positions: [] };

type Props = { live: Live; state: PanelState; settled: ReturnType<typeof settle>; onChoose: (choice: Choice) => void };

export function Desk({ live, state, settled, onChoose }: Props) {
  const { account, trade, choice } = settled;
  const { symbol } = choice;
  const { now } = live;
  const master = state.accounts.find((a) => a.role === "master");
  const { candles, message, old } = chartOf(state, live.chart, symbol);
  // El precio sale de la operación o, si no hay, de la última vela.
  const fresh = (master?.up ?? false) && (trade !== null || !old);
  const current = trade?.current ?? candles.at(-1)?.[4] ?? null;
  const digits = digitsOf(state, symbol, [...(trade ? [trade.price, trade.current, trade.sl, trade.tp] : []), ...candles.slice(-20).map((c) => c[4])]);

  const orders = useOrders(live);
  const arm = useArm();
  const order = orders.of(MASTER);
  // La maestra atiende una cada vez, la haya pedido quien la haya pedido. Cuando ya se ve en ella, puede con otra.
  const running = state.master_order !== null || (order !== undefined && order.busy && !order.seen);
  const blocked = stale(live) || !master?.up || master.trade_problem !== "";
  const moving = order !== undefined && order.busy && order.asked.position === trade?.id;
  const mine = account !== undefined && account === master;
  // Con una seguidora elegida no se mueve nada, ni con el ratón ni con el teclado.
  const draft = useDraft(mine ? trade : null, state, digits, orders, blocked || running || moving);
  const edit = master?.up && !needsPermission(master) ? draft : null;
  const levels = edit?.levels ?? { sl: trade?.sl ?? 0, tp: trade?.tp ?? 0 };

  /** Con otra cosa delante, lo que se preparaba y lo que ya terminó se olvida. */
  const choose = (next: Choice) => {
    arm.disarm();
    orders.tidy();
    onChoose(next);
  };
  const result = (stop: number, none: string) =>
    !trade || !stop ? <b>{trade ? none : "–"}</b> : <Money value={valueAt(state, trade.id, stop)} unit=" USD" old={!master?.up} />;

  return (
    <main className={`cols ${stale(live) ? "stale" : ""}`}>
      <h1 className="sr">Operar</h1>
      <Accounts state={state} selected={account?.account ?? ""} onSelect={(next) => choose(select(state, choice, next))} />
      <div className="ce">
        <section className="box cb" aria-label="Operación mostrada">
          <div className="ch">
            <h2>{symbol ?? "–"}</h2>
            <div><span>Precio</span><b className={fresh ? "" : "old"}>{price(current, digits)}</b></div>
            <div><span>Entrada</span><b>{price(trade?.price ?? null, digits)}</b></div>
            <div><span>Si salta el SL</span>{result(levels.sl, "Sin SL")}</div>
            <div><span>Si llega al TP</span>{result(levels.tp, "Sin TP")}</div>
          </div>
          <Chart
            state={state} symbol={symbol} digits={digits} candles={candles} message={message} trade={trade} levels={levels} edit={edit}
            current={current} fresh={fresh} old={old} live={master?.up ?? false}
            positions={master?.positions.filter((p) => p.symbol === symbol) ?? []}
          />
        </section>
        <div className="two">
          <Trades
            state={state} master={master ?? NOTHING} shown={trade?.id ?? null}
            // Vuelve a la maestra: una seguidora solo enseña la que tiene copiada.
            onChoose={(position) => choose({ ...choice, account: null, trade: position })}
          />
          <Feed notices={state.notices} now={now} />
        </div>
      </div>
      <section className="box rt" aria-label="Cuenta elegida">
        {mine && <MasterSide {...{ state, now, account, trade, digits, levels, edit, orders, arm, running, blocked }} />}
        {!mine && account && <SlaveSide key={account.account} {...{ state, now, account, orders, arm }} offline={stale(live)} />}
      </section>
    </main>
  );
}
