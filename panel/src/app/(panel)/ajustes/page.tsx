"use client";

import { Connections } from "@/components/ajustes/Connections";
import { Rules } from "@/components/ajustes/Rules";
import { Symbols } from "@/components/ajustes/Symbols";
import { useLive } from "@/components/useLive";
import { stale } from "@/lib/live";

/** De momento, solo para ver. */
export default function Ajustes() {
  const live = useLive();
  const { state, now } = live;

  if (!state) return <main className="cols aj" aria-busy><div className="box" /><div className="box" /></main>;

  return (
    <main className={`cols aj ${stale(live) ? "stale" : ""}`}>
      <h1 className="sr">Ajustes</h1>
      <div className="stk">
        <Connections accounts={state.accounts} now={now} />
        <Symbols state={state} />
      </div>
      <Rules />
    </main>
  );
}
