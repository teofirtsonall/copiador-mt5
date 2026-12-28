import { day } from "@/lib/format";
import type { Notice } from "@/lib/types";

export function Feed({ notices, now }: { notices: Notice[]; now: number }) {
  return (
    <section className="box" aria-labelledby="feed">
      <h3 id="feed">Avisos</h3>
      {!notices.length && <p className="none">Aún no hay ninguno.</p>}
      <div className="feed">
        {notices.map((n, i) => (
          <p key={`${n.at} ${notices.length - i}`}><span className="mu">{day(n.at, now)}</span><span>{n.text}</span></p>
        ))}
      </div>
    </section>
  );
}
