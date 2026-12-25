"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";

import { DayBars } from "@/components/historial/DayBars";
import { Detail } from "@/components/historial/Detail";
import { Summary } from "@/components/historial/Summary";
import { Table } from "@/components/historial/Table";
import { useHistory } from "@/components/useHistory";
import { useLive } from "@/components/useLive";
import { YEAR, byDay, dayName, dayOf, lacking, lookBack, type OperationView, type Period, range, within } from "@/lib/history";
import { stale } from "@/lib/live";
import { groupsOf } from "@/lib/story";

const LABEL: Record<Period, string> = { today: "Hoy", "5d": "Últimos 5 días", "30d": "Últimos 30 días" };

/** Que no hay ninguna, hasta donde se ha mirado. De MT5 solo se recuperan 30 días: de antes, lo que vio el copiador. */
function none(period: Period, covered: number): string {
  if (period === "today") return "Hoy no hay operaciones.";
  if (period === "30d") return "No hay operaciones en los últimos 30 días.";
  if (covered >= YEAR) return "El copiador no tiene operaciones guardadas del último año.";
  return `El copiador no tiene operaciones guardadas de los últimos ${covered} días. Más atrás no se ha podido mirar.`;
}

const key = (op: Pick<OperationView, "account" | "position">) => `${op.account} ${op.position}`;

const LOADING = <main className="cols" aria-busy><div className="box" /><div className="hc"><div className="box" /><div className="box" /></div><div className="box" /></main>;
const LOST = "No se ha encontrado la operación que buscabas. Mira si está en la tabla.";

export default function Page() {
  return <Suspense fallback={LOADING}><Historial /></Suspense>;
}

function Historial() {
  // Desde el asistente se llega con la referencia de una operación, que solo entiende el panel.
  const asked = useSearchParams().get("ver");
  // La que se busca: hasta encontrarla, o hasta que se elija otra cosa.
  const [sought, setSought] = useState<string | null>(null);
  const [lost, setLost] = useState(false);
  useEffect(() => {
    if (!asked) return;
    const abort = new AbortController();
    fetch(`/api/operation?ref=${encodeURIComponent(asked)}`, { signal: abort.signal }).then((r) => r.json())
      .then(({ ok, data }) => (ok ? setSought(key(data)) : setLost(true))).catch(() => { if (!abort.signal.aborted) setLost(true); });
    return () => abort.abort();
  }, [asked]);
  // Con muchas, la encontrada puede quedar fuera de la vista.
  const [found, setFound] = useState<string | null>(null);
  useEffect(() => {
    if (found) document.querySelector(".tb tr.on")?.scrollIntoView({ block: "center" });
  }, [found]);
  const [period, setPeriod] = useState<Period>("5d");
  const [day, setDay] = useState<string | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const live = useLive();
  const { operations, days: covered, old, searching, problem } = useHistory(live, period);
  const { state, connection } = live;

  if (!state) return LOADING;

  // Sin conexión puede cambiar el día: lo abierto se queda en el último en que se supo de ello.
  const [now, seen] = [new Date(live.now), new Date(state.at)];
  const lack = lacking(state.accounts);
  let days = null;
  if (operations && !(period === "today" && dayOf(live.now) !== dayOf(state.at))) {
    const since = lookBack(covered, seen).from;
    const { from, to } = range(period, seen, operations, since);
    days = within(byDay(operations, seen), Math.max(from, since), to);
    if (!days.length && lack) days = null; // no se sabe si no hay
  }
  const picked = days?.find((d) => d.day === day);
  const shown = picked ? [picked] : days;
  const rows = shown?.toReversed().flatMap((d) => d.rows) ?? [];
  // Si no está entre las de 5 días, en las de 30.
  if (sought && days && !searching) {
    if (rows.some((r) => key(r.operation) === sought)) {
      setChosen(sought);
      setFound(sought);
      setSought(null);
    } else if (day || account || period !== "30d") {
      setDay(null);
      setAccount(null);
      setPeriod("30d");
    } else if (!old && covered >= 30) {
      setSought(null);
      setLost(true);
    } // si la lista puede no ser la última, se espera a la siguiente
  }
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
      <Summary days={shown} label={picked ? dayName(picked.day, now) : LABEL[period]} accounts={state.accounts} groups={groups} selected={account} onSelect={(next) => { setAccount(next); setSought(null); }} />
      <div className={`hc ${problem || lost ? "warn" : ""}`}>
        {problem && <p className="ban" role="alert">{problem}{operations && " Lo que ves es lo último que llegó."}</p>}
        {lost && !problem && <p className="ban" role="alert">{LOST}</p>}
        <DayBars
          days={days} now={now} note={!days || !up ? "" : searching ? "Buscando más días…" : lack} period={period} day={picked?.day ?? null} onDay={(next) => { setDay(next); setSought(null); }}
          onPeriod={(next) => { setPeriod(next); setDay(null); setSought(null); }}
          groups={own ? [own] : groups} accounts={one ? [one] : state.accounts}
        />
        <Table rows={rows} now={now} groups={columns} message={message} selected={operation} onSelect={(op) => { setChosen(key(op)); setSought(null); setLost(false); }} />
      </div>
      <section className="box rt" aria-label="Operación elegida">
        {operation ? <Detail state={state} gone={live.gone} operation={operation} now={now} /> : <p className="mu">Aquí verás qué pasó en cada cuenta.</p>}
      </section>
    </main>
  );
}
