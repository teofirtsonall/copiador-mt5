"use client";

import { useState } from "react";

import { DayBars } from "@/components/historial/DayBars";
import { Detail } from "@/components/historial/Detail";
import { Summary } from "@/components/historial/Summary";
import { Table } from "@/components/historial/Table";
import { useHistory } from "@/components/useHistory";
import { useLive } from "@/components/useLive";
import { YEAR, byDay, dayName, dayOf, lookBack, type OperationView, type Period, range, startOf } from "@/lib/history";
import { listed } from "@/lib/format";
import { stale } from "@/lib/live";
import { groupsOf } from "@/lib/story";
import type { PanelState } from "@/lib/types";

const LABEL: Record<Period, string> = { today: "Hoy", "5d": "Últimos 5 días", "30d": "Últimos 30 días" };

/** Que no hay ninguna, hasta donde se ha mirado. De MT5 solo se recuperan 30 días: de antes, lo que vio el copiador. */
function none(period: Period, covered: number): string {
  if (period === "today") return "Hoy no hay operaciones.";
  if (period === "30d") return "No hay operaciones en los últimos 30 días.";
  if (covered >= YEAR) return "El copiador no tiene operaciones guardadas del último año.";
  return `El copiador no tiene operaciones guardadas de los últimos ${covered} días. Más atrás no se ha podido mirar.`;
}

/** Lo que aún puede faltar por no haberse recuperado. */
function lacking({ accounts }: PanelState): string {
  const [here, away] = [true, false].map((up) => accounts.filter((a) => !a.recovered && a.up === up).map((a) => a.name));
  return [here.length ? "Recuperando el historial de MT5…" : "", away.length ? `Falta conectar ${listed(away)}: puede haber operaciones suyas.` : ""].filter(Boolean).join(" ");
}

const key = (op: OperationView) => `${op.account} ${op.position}`;

export default function Historial() {
  const [period, setPeriod] = useState<Period>("5d");
  const [day, setDay] = useState<string | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const live = useLive();
  const { operations, days: covered, old, searching, problem } = useHistory(live, period);
  const { state, connection } = live;

  if (!state) return <main className="cols" aria-busy><div className="box" /><div className="hc"><div className="box" /><div className="box" /></div><div className="box" /></main>;

  // Sin conexión puede cambiar el día: lo abierto se queda en el último en que se supo de ello.
  const [now, seen] = [new Date(live.now), new Date(state.at)];
  const lack = lacking(state);
  let days = null;
  if (operations && !(period === "today" && dayOf(live.now) !== dayOf(state.at))) {
    const since = lookBack(covered, seen).from;
    const { from, to } = range(period, seen, operations, since);
    days = byDay(operations, seen).filter((d) => startOf(d.day) >= Math.max(from, since) && startOf(d.day) < to);
    if (!days.length && lack) days = null; // no se sabe si no hay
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

  const up = connection.status === "up";
  const message = days ? (searching ? "Buscando más atrás…" : none(period, covered)) : problem ? "Sin datos del historial."
    : !up ? "El historial se verá cuando vuelva la conexión." : operations ? lack : "Consultando el historial…";

  return (
    <main className={`cols ${stale(live) || old ? "stale" : ""}`}>
      <h1 className="sr">Historial</h1>
      <Summary days={shown} label={picked ? dayName(picked.day, now) : LABEL[period]} accounts={state.accounts} groups={groups} selected={account} onSelect={setAccount} />
      <div className={`hc ${problem ? "warn" : ""}`}>
        {problem && <p className="ban" role="alert">{problem}{operations && " Lo que ves es lo último que llegó."}</p>}
        <DayBars
          days={days} now={now} note={!days || !up ? "" : searching ? "Buscando más días…" : lack} period={period} day={picked?.day ?? null} onDay={setDay}
          onPeriod={(next) => { setPeriod(next); setDay(null); }}
          groups={own ? [own] : groups} accounts={one ? [one] : state.accounts}
        />
        <Table rows={rows} now={now} groups={columns} message={message} selected={operation} onSelect={(op) => setChosen(key(op))} />
      </div>
      <section className="box rt" aria-label="Operación elegida">
        {operation ? <Detail state={state} gone={live.gone} operation={operation} now={now} /> : <p className="mu">Aquí verás qué pasó en cada cuenta.</p>}
      </section>
    </main>
  );
}
