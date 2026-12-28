import { useState } from "react";

import { money } from "@/lib/format";
import { type Day, dayName, known, type Period, scaleOf, totalOf } from "@/lib/history";
import type { Group } from "@/lib/story";
import type { Account } from "@/lib/types";

const PERIODS: [Period, string][] = [["today", "Hoy"], ["5d", "5 días"], ["30d", "30 días"]];
const LABEL = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 2, useGrouping: "always" });

/** Lo de una cuenta en un día, con lo que falta por saber. */
function amount(day: Day, account: string): string {
  const { cents, missing } = known(day, [account]);
  if (cents === null) return "Sin dato";
  return `${money(cents / 100)}${missing ? `, falta${missing > 1 ? "n" : ""} ${missing}` : ""}`;
}

type Props = {
  days: Day[] | null;
  now: Date;
  /** Por qué puede faltar algo. */
  note: string;
  period: Period;
  onPeriod: (period: Period) => void;
  /** El día elegido. */
  day: string | null;
  onDay: (day: string | null) => void;
  /** Una barra por grupo, y en el detalle cada cuenta. */
  groups: Group[];
  accounts: Account[];
};

export function DayBars({ days, now, note, period, onPeriod, day, onDay, groups, accounts }: Props) {
  const [hovered, setHovered] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  return (
    <section className="box bx" aria-labelledby="bars">
      <div className="hh">
        <h2 id="bars" aria-label="Resultado por día">Resultado por día, en USD</h2>
        {note && <span className="mu">{note}</span>}
        <div className="seg">
          {PERIODS.map(([value, text]) => <button key={value} aria-pressed={period === value} onClick={() => onPeriod(value)}>{text}</button>)}
        </div>
      </div>
      {days && <Bars {...{ days, now, day, onDay, groups, accounts, setHovered, setFocused }} shown={hovered ?? focused} />}
    </section>
  );
}

type BarsProps = Pick<Props, "now" | "day" | "onDay" | "groups" | "accounts"> & {
  days: Day[];
  /** El día con el detalle a la vista. */
  shown: string | null;
  setHovered: (day: string | null) => void;
  setFocused: (day: string | null) => void;
};

function Bars({ days, now, day, onDay, groups, accounts, shown, setHovered, setFocused }: BarsProps) {
  const values = days.map((d) => groups.map((g) => totalOf(d.totals, g.accounts)));
  const { lo, hi, step } = scaleOf(values.flat());
  const y = (v: number) => ((hi - v) / (hi - lo)) * 100;
  const lines = Array.from({ length: Math.round((hi - lo) / step) + 1 }, (_, i) => lo + i * step);
  const text = (v: number) => LABEL.format(v / 100).replace("-", "−");
  const share = 100 / days.length;
  const wide = Math.min(26, Math.max(3, Math.floor(((860 / days.length) * 0.72) / groups.length) - 2));
  const index = days.findIndex((d) => d.day === shown);
  const tip = days[index];
  return (
    <div className="bars" style={{ marginLeft: Math.max(52, 16 + 7 * Math.max(...lines.map((v) => text(v).length))) }}>
      {lines.map((v) => <div key={v} className={`g ${v ? "" : "z"}`} style={{ top: `${y(v)}%` }}><span>{text(v)}</span></div>)}
      {days.map((d, k) => {
        const name = dayName(d.day, now);
        return (
          <button
            key={d.day} className="dy" aria-pressed={d.day === day} style={{ left: `${k * share}%`, width: `${share}%` }}
            aria-label={`${name}: ${accounts.map((a) => `${a.name} ${amount(d, a.account)}`).join(", ")}`}
            onClick={() => onDay(d.day === day ? null : d.day)}
            onMouseEnter={() => setHovered(d.day)} onMouseLeave={() => setHovered(null)} onFocus={(e) => setFocused(e.currentTarget.matches(":focus-visible") ? d.day : null)} onBlur={() => setFocused(null)}
          >
            {groups.map((g, j) => {
              const v = values[k][j];
              const height = `${(Math.abs(v) / (hi - lo)) * 100}%`;
              const left = `calc(50% + ${(j - groups.length / 2) * (wide + 2) + 1}px)`;
              return <i key={g.accounts[0]} style={{ background: g.color, width: wide, left, top: `${y(Math.max(v, 0))}%`, height, minHeight: v ? 2 : 0 }} />;
            })}
            {(days.length < 9 || k % 4 === (days.length - 1) % 4) && <em>{name}</em>}
          </button>
        );
      })}
      {tip && (
        <div className="tip" aria-hidden style={days.length === 1 ? { right: 0 } : index >= days.length / 2 ? { right: `${(days.length - index) * share}%` } : { left: `${(index + 1) * share}%` }}>
          <b>{dayName(tip.day, now)}</b>
          {accounts.map((a) => (
            <div key={a.account}>
              <i style={{ background: groups.find((g) => g.accounts.includes(a.account))?.color }} />
              <span>{a.name}</span>
              <span className="r">{amount(tip, a.account)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
