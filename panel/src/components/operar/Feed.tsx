import { day } from "@/lib/format";
import type { PanelState } from "@/lib/types";

export function Feed({ state }: { state: PanelState }) {
  return (
    <section className="box" aria-labelledby="feed">
      <h3 id="feed">Avisos</h3>
      {!state.notices.length && <p className="none">Aún no hay ninguno.</p>}
      <div className="feed">
        {state.notices.map((n, i) => (
          <p key={`${n.at} ${state.notices.length - i}`}><span className="mu">{day(n.at, state.at)}</span><span>{n.text}</span></p>
        ))}
      </div>
    </section>
  );
}
