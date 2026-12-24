"use client";

import { useState } from "react";

import { DayBars } from "@/components/historial/DayBars";
import { Detail } from "@/components/historial/Detail";
import { Summary } from "@/components/historial/Summary";
import { Table } from "@/components/historial/Table";
import { useHistory } from "@/components/useHistory";
import { useLive } from "@/components/useLive";
import { byDay, dayName, lookBack, type Period, range, startOf } from "@/lib/history";
import { stale } from "@/lib/live";
import { groupsOf } from "@/lib/story";
import type { Operation } from "@/lib/types";

const LABEL: Record<Period, string> = { today: "Hoy", "5d": "Últimos 5 días", "30d": "Últimos 30 días" };
const EMPTY: Record<Period, string> = {
  today: "Hoy no hay operaciones.", "5d": "No hay operaciones en el último año.", "30d": "No hay operaciones en los últimos 30 días.",
};

const key = (op: Operation) => `${op.account} ${op.position}`;

export default function Historial() {
  const [period, setPeriod] = useState<Period>("5d");
  const [day, setDay] = useState<string | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const live = useLive();
  const { operations, days: covered, old, searching, problem } = useHistory(live, period);
  const { state, connection } = live;

  if (!state) return <main className="cols" aria-busy><div className="box" /><div className="hc"><div className="box" /><div className="box" /></div><div className="box" /></main>;

  const now = new Date(state.at);
  let days = null;
  if (operations) {
    const since = lookBack(covered, now).from;
    const { from, to } = range(period, now, operations, since);
    days = byDay(operations, now).filter((d) => startOf(d.day) >= Math.max(from, since) && startOf(d.day) < to);
  }
  const picked = days?.find((d) => d.day === day);
  const shown = picked ? [picked] : days;
  const rows = shown?.toReversed().flatMap((d) => d.rows) ?? [];
  // De entrada, la última que ya se cerró.
  const operation = (rows.find((r) => key(r.operation) === chosen) ?? rows.find((r) => r.operation.sides.every((s) => s.status !== "open")) ?? rows[0])?.operation ?? null;

  const groups = groupsOf(state.accounts);
  const one = state.accounts.find((a) => a.account === account);
  const own = one && { name: one.name, color: groups.find((g) => g.accounts.includes(one.account))!.color, accounts: [one.account] };
  // Con las seguidoras sumadas, la tabla enseña la elegida en su lugar.
  const columns = own && one.role === "slave" && groups.some((g) => g.accounts.length > 1) ? [groups[0], own] : groups;

  const message = days ? (searching ? "Buscando más atrás…" : EMPTY[period]) : problem ? "Sin datos del historial."
    : connection.status === "up" ? "Consultando el historial…" : "El historial se verá cuando vuelva la conexión.";

  return (
    <main className={`cols ${stale(live) || old ? "stale" : ""}`}>
      <h1 className="sr">Historial</h1>
      <Summary days={shown} label={picked ? dayName(picked.day, now) : LABEL[period]} accounts={state.accounts} groups={groups} selected={account} onSelect={setAccount} />
      <div className={`hc ${problem ? "warn" : ""}`}>
        {problem && <p className="ban" role="alert">{problem}{operations && " Lo que ves es lo último que llegó."}</p>}
        <DayBars
          days={days} now={now} searching={searching} period={period} day={picked?.day ?? null} onDay={setDay}
          onPeriod={(next) => { setPeriod(next); setDay(null); }}
          groups={own ? [own] : groups} accounts={one ? [one] : state.accounts}
        />
        <Table rows={rows} now={now} groups={columns} message={message} selected={operation} onSelect={(op) => setChosen(key(op))} />
      </div>
      <section className="box rt" aria-label="Operación elegida">
        {operation ? <Detail state={state} operation={operation} now={now} /> : <p className="mu">Aquí verás qué pasó en cada cuenta.</p>}
      </section>
    </main>
  );
}
