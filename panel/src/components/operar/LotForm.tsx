import { useRef, useState } from "react";

import { exact } from "@/lib/format";
import { exampleText, lotText } from "@/lib/operar";
import { FACTOR_ERROR, readFactor, sameLot } from "@/lib/setting";
import type { Account, Lot, PanelState } from "@/lib/types";

import { useSettings } from "../useSettings";

const MODES = { same: "El mismo que la maestra", multiplier: "Multiplicar por un factor", proportional: "Proporcional al saldo" };

/** `base`: el que había al empezar a tocarlo. */
type Draft = { mode: Lot["mode"]; text: string; base: Lot };

type Props = { state: PanelState; account: Account; lot: Lot };

/** Nada se envía hasta pulsar Guardar o Intro: un factor a medio escribir no puede valer. */
export function LotForm({ state, account, lot }: Props) {
  const settings = useSettings();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const select = useRef<HTMLSelectElement>(null);
  const key = `lote ${account.account}`;
  const setting = settings.of(key);
  const locked = !settings.can(key);
  const previous = lot.mode === "multiplier" ? exact(lot.factor) : "1,00";
  // Lo escrito se guarda hasta que vale: si se rechaza, no hay que repetirlo. Mientras se envía se ve lo que hay puesto.
  const [cleared, setCleared] = useState<object>();
  if (setting?.done && cleared !== setting.change) {
    setCleared(setting.change);
    setDraft(null);
  }
  const typed = setting?.busy ? null : draft;
  const { mode, text } = typed ?? { mode: lot.mode, text: previous };

  const factor = readFactor(text);
  const wanted: Lot | null = mode !== "multiplier" ? { mode } : factor === null ? null : { mode, factor };
  const dirty = typed !== null && (wanted === null || !sameLot(wanted, lot));
  const example = exampleText(state, account, dirty && wanted ? wanted : lot, dirty);

  const edit = (change: Partial<Draft>) => {
    if (locked) return;
    settings.forget(key);
    setError(null);
    setDraft({ mode, text, base: draft?.base ?? lot, ...change });
  };
  const reset = () => { settings.forget(key); setDraft(null); setError(null); };
  const save = () => {
    if (locked || !dirty) return;
    if (!wanted) {
      setError(`${FACTOR_ERROR} Vuelve a ${previous}.`);
      return setDraft(lot.mode === "multiplier" ? null : { ...typed, text: previous });
    }
    setError(null);
    settings.ask(key, { action: "lot", account: account.account, ...wanted });
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" && !locked) reset();
    if (e.key === "Enter" && !e.repeat) save();
  };

  const failed = setting?.bad ? setting.text : null;
  const changed = dirty && !sameLot(typed.base, lot) ? "El lotaje ha cambiado mientras lo editabas: ahora" : null;
  // Sin saber si se guardó, no se dice que no.
  const pending = setting?.phase === "unknown" ? "" : " Lo tuyo sigue sin guardar.";
  const conflict = dirty && (failed || changed) ? `${failed ? `${failed} Ahora` : changed} es ${lotNow(account)}.${pending}` : null;
  const note = [error, conflict].filter(Boolean).join(" ") || (dirty ? "Sin guardar todavía." : setting?.text ?? "");
  const ids = { mode: "lotaje", factor: "lotaje-factor", note: "lotaje-mensaje" };
  return (
    <div className="lot">
      <div className="fld">
        <label htmlFor={ids.mode}>Lotaje</label>
        <select
          ref={select} className="sel" id={ids.mode} value={mode} aria-disabled={locked} aria-describedby={ids.note}
          onChange={(e) => edit({ mode: e.target.value as Lot["mode"] })} onKeyDown={onKeyDown}
        >
          {Object.entries(MODES).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
        </select>
      </div>
      {mode === "multiplier" && (
        <div className="fld">
          <label htmlFor={ids.factor}>Factor</label>
          <input
            className="sel" id={ids.factor} inputMode="decimal" autoComplete="off" spellCheck={false} value={text} readOnly={locked}
            aria-describedby={ids.note} aria-invalid={error !== null} onChange={(e) => edit({ text: e.target.value })} onKeyDown={onKeyDown}
          />
        </div>
      )}
      {/* Con un factor que no vale no hay ejemplo: el de antes parecería suyo. */}
      {!(dirty && !wanted) && <p className={example.warn ? "wa" : "mu"}>{example.text}</p>}
      <p className="mu fine">Para las siguientes operaciones. Se redondea a la baja, de 0,01 en 0,01, salvo que su bróker use otro paso, mínimo o máximo.</p>
      <div className="act">
        <p id={ids.note} className={`msg ${error || failed ? "bad" : conflict ? "wa" : ""}`} role="status">
          {note}{dirty && !locked && <> <button type="button" onClick={() => { reset(); select.current?.focus(); }}>Descartar</button></>}
        </p>
        {dirty && (
          <button type="button" className="sm" aria-disabled={locked} onClick={() => { if (!locked) select.current?.focus(); save(); }}>Guardar</button>
        )}
      </div>
    </div>
  );
}

/** Como se ve en la lista de cuentas, sin repetir «lote». */
const lotNow = (account: Account): string => lotText(account).replace(/^lote /, "");
