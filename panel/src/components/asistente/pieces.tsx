"use client";

import { useIsStreaming } from "@openuidev/react-lang";
import Link from "next/link";
import { createContext, use, useState } from "react";

import { amountOf, amountText, cellText, colorOf, type Kind, type Known, linkTo, minus, numberOf, type To } from "@/lib/answer";
import { scaleOf } from "@/lib/history";
import { COLORS, groupsOf, publicNames } from "@/lib/story";
import type { Account } from "@/lib/types";

/** Lo que cada pieza necesita saber de fuera de la respuesta. */
export const AnswerContext = createContext<{ now: Date; accounts: Account[]; known: Known; inRows: boolean }>({ now: new Date(), accounts: [], known: new Map(), inRows: false });

export const Go = ({ to }: { to: To }) => <Link className="sm" href={to.href}>{to.text}</Link>;

/** Párrafos y negritas; lo demás, tal cual. */
export function Prose({ text }: { text: string }) {
  return minus(text).split(/\n\s*\n/).filter((part) => part.trim()).map((part, i) => (
    <p key={i}>{part.trim().split(/\*\*(.+?)\*\*/).map((piece, j) => (j % 2 ? <strong key={j}>{piece}</strong> : piece))}</p>
  ));
}

type Column = { title: string; kind?: Kind };
/** Lo que va en una lista. El intérprete no mira qué hay dentro: puede llegar cualquier cosa, y nada debe romper la respuesta. */
type Loose = unknown[];
export const listOf = (value: unknown): Loose => (Array.isArray(value) ? value : []);

export function Table({ columns, rows, refs }: { columns: Column[]; rows: Loose; refs?: unknown }) {
  const { now, known, inRows } = use(AnswerContext);
  const ops = rows.map((_, i) => (inRows && known.get(String(listOf(refs)[i]))) || null);
  const links = ops.some(Boolean);
  const inColumn = columns.map((_, j) => rows.map((row) => listOf(row)[j]));
  const side = (c: Column) => (c.kind && c.kind !== "text" ? "r" : "");
  return (
    <div className="tw">
      <table>
        <thead><tr>{columns.map((c, i) => <th key={i} className={side(c)}>{c.title}</th>)}{links && <th><span className="sr">En Historial</span></th>}</tr></thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>
              {columns.map((c, j) => {
                const text = cellText(inColumn[j][i], c.kind ?? "text", now, inColumn[j]);
                return <td key={j} className={side(c)}>{c.kind === "money" ? <span className={colorOf(text)}>{text}</span> : text}</td>;
              })}
              {links && <td className="r">{ops[i] && <Link className="see" href={linkTo(ops[i], now).href} aria-label={linkTo(ops[i], now).text}>Ver</Link>}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** El de su cuenta. Lo que no sea una cuenta, o si no bastan para distinguirlas, por orden. */
function useColors(names: string[]): (string | undefined)[] {
  const { accounts } = use(AnswerContext);
  const own = publicNames(accounts);
  const groups = groupsOf(accounts);
  return names.map((name) => groups.find((g) => g.accounts.includes(accounts[own.indexOf(name)]?.account))?.color);
}

type Amount = Exclude<Kind, "text">;

export function Bars({ labels, values, kind = "money" }: { labels: Loose; values: Loose; kind?: Amount }) {
  const { now } = use(AnswerContext);
  const names = labels.map((label) => cellText(label, "text", now));
  const colors = useColors(labels.map(String));
  const amounts = values.map((v) => amountOf(v, kind, values));
  const known = amounts.filter((v) => v !== null);
  const [lo, hi] = [Math.min(0, ...known), Math.max(0, ...known)];
  const share = (v: number) => (v / (hi - lo || 1)) * 100;
  return (
    <div className="hb" role="group" aria-label="Gráfica de barras">
      {names.map((name, i) => {
        const value = amounts[i] ?? null;
        const text = amountText(values[i], kind, values);
        return (
          <div key={i}>
            <span>{name}</span>
            <div className={lo < 0 ? "axis" : ""} style={{ "--zero": `${share(-lo)}%` } as React.CSSProperties}>
              <i style={{ background: colors[i] ?? "var(--ac)", width: `${share(Math.abs(value ?? 0))}%`, left: `${share(Math.min(value ?? 0, 0) - lo)}%` }} className={(value ?? 0) < 0 ? "neg" : ""} />
            </div>
            <b className={value === null ? "mu" : ""}>{text}</b>
          </div>
        );
      })}
    </div>
  );
}

type Line = { name: string; values: Loose };
const LABEL = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 2, useGrouping: "always" });

/** En vez de una gráfica sin días. Mientras llega aún pueden venir. */
export function NoDays() {
  return useIsStreaming() ? null : <p className="mu">No hay nada que dibujar en esos días.</p>;
}

/** Como la de Historial: una columna por serie en cada día. Con más series que colores, una tabla. */
export function DayChart({ days, series }: { days: Loose; series: Line[] }) {
  const { now } = use(AnswerContext);
  const [shown, setShown] = useState<number | null>(null);
  const own = useColors(series.map((s) => s.name));
  if (series.length > COLORS.length) {
    return <Table columns={[{ title: "Día" }, ...series.map((s) => ({ title: s.name, kind: "money" as const }))]} rows={days.map((day, i) => [day, ...series.map((s) => s.values[i])])} />;
  }
  const distinct = own.every(Boolean) && new Set(own).size === own.length;
  const colors = distinct ? own : COLORS;
  const { lo, hi, step } = scaleOf(series.flatMap((s) => s.values.map((v) => Math.round((numberOf(v) ?? 0) * 100))));
  const y = (v: number) => ((hi - v) / (hi - lo)) * 100;
  const lines = Array.from({ length: Math.round((hi - lo) / step) + 1 }, (_, i) => lo + i * step);
  const text = (v: number) => LABEL.format(v / 100).replace("-", "−");
  const share = 100 / days.length;
  const wide = Math.min(26, Math.max(3, Math.floor(((600 / days.length) * 0.72) / series.length) - 2));
  // Con muchos días, solo algunos nombres.
  const every = Math.ceil(days.length / 9);
  return (
    <div className="dc" role="group" aria-label="Gráfica por días">
      <p className="key">{series.map((s, i) => <span key={i}><b className="sq" style={{ background: colors[i] }} />{s.name}</span>)}</p>
      <div className="bars" style={{ marginLeft: Math.max(38, 16 + 7 * Math.max(...lines.map((v) => text(v).length))) }}>
        {lines.map((v) => <div key={v} className={`g ${v ? "" : "z"}`} style={{ top: `${y(v)}%` }}><span>{text(v)}</span></div>)}
        {days.map((day, k) => {
          const name = cellText(day, "text", now);
          return (
            <div
              key={k} className="dy" role="img" tabIndex={0} style={{ left: `${k * share}%`, width: `${share}%` }}
              aria-label={`${name}: ${series.map((s) => `${s.name} ${amountText(s.values[k], "money")}`).join(", ")}`}
              onMouseEnter={() => setShown(k)} onMouseLeave={() => setShown(null)} onFocus={() => setShown(k)} onBlur={() => setShown(null)}
            >
              {series.map((s, j) => {
                const v = Math.round((numberOf(s.values[k]) ?? 0) * 100);
                const left = `calc(50% + ${(j - series.length / 2) * (wide + 2) + 1}px)`;
                return <i key={j} style={{ background: colors[j], width: wide, left, top: `${y(Math.max(v, 0))}%`, height: `${(Math.abs(v) / (hi - lo)) * 100}%`, minHeight: v ? 2 : 0 }} />;
              })}
              {(days.length - 1 - k) % every === 0 && <em>{name}</em>}
            </div>
          );
        })}
        {shown !== null && days[shown] !== undefined && (
          <div className="tip" aria-hidden style={days.length === 1 ? { right: 0 } : shown >= days.length / 2 ? { right: `${(days.length - shown) * share}%` } : { left: `${(shown + 1) * share}%` }}>
            <b>{cellText(days[shown], "text", now)}</b>
            {series.map((s, j) => <div key={j}><i style={{ background: colors[j] }} /><span>{s.name}</span><span className="r">{amountText(s.values[shown], "money")}</span></div>)}
          </div>
        )}
      </div>
    </div>
  );
}

const OPERAR: To = { href: "/", text: "Ir a Operar" };
/** Lo que se puede pedir y el asistente no hace, y dónde se hace. */
const ELSEWHERE = {
  breakeven: { text: "En Operar tienes el botón «SL a la entrada».", to: OPERAR },
  move: { text: "En Operar puedes mover el SL y el TP.", to: OPERAR },
  close: { text: "En Operar puedes cerrar la operación entera o una sola copia.", to: OPERAR },
  pause: { text: "La copia se pausa y se reanuda con el botón de arriba; una sola seguidora, en Operar.", to: OPERAR },
  lots: { text: "El lotaje de cada seguidora se cambia en Operar.", to: OPERAR },
  symbols: { text: "Los símbolos se cambian en Ajustes.", to: { href: "/ajustes", text: "Ir a Ajustes" } },
  open: { text: "Las operaciones se abren en MT5, en la cuenta maestra.", to: null },
  other: { text: "Lo que se puede cambiar está en Operar y en Ajustes.", to: OPERAR },
};
export type Asked = keyof typeof ELSEWHERE;
export const ASKED = Object.keys(ELSEWHERE) as [Asked, ...Asked[]];

/** El texto y el botón son fijos: el modelo solo dice qué se le ha pedido. */
export function ReadOnly({ asked }: { asked?: Asked }) {
  const place = asked && ELSEWHERE[asked];
  if (!place) return null; // aún está llegando
  const { text, to } = place;
  return <><p>Yo solo consulto: no puedo mover, abrir ni cerrar nada. {text}</p>{to && <Go to={to} />}</>;
}
