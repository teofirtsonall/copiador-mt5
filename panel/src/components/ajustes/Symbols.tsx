import { useRef, useState } from "react";

import { exact } from "@/lib/format";
import { symbolNotes } from "@/lib/operar";
import { readDeviation, validSymbol, withAliases } from "@/lib/setting";
import type { PanelState, SymbolInfo } from "@/lib/types";

import { useSettings } from "../useSettings";

/** El último que se ha añadido: no tiene fila hasta que llega en el estado. */
const ADDED = "símbolo nuevo";
const NAME_ERROR = "El nombre debe tener de 1 a 31 letras.";
const NUMBER = { inputMode: "decimal", autoComplete: "off", spellCheck: false } as const;
const TEXT = { autoComplete: "off", autoCapitalize: "off", spellCheck: false } as const;

export function Symbols({ state }: { state: PanelState }) {
  return (
    <section className="box" aria-label="Símbolos que se copian">
      <h2>Símbolos que se copian</h2>
      <p>Si el precio de la seguidora es peor que el de la maestra por más de la diferencia máxima, no se copia. Los cambios valen para las siguientes operaciones, sin reiniciar nada; las abiertas no cambian.</p>
      <table className="sy">
        <thead><tr><th>Símbolo</th><th className="r">Diferencia máxima</th><th><span className="sr">En cada cuenta</span></th></tr></thead>
        <tbody>{state.symbols.filter((s) => s.configured).map((s) => <Row key={s.name} state={state} symbol={s} />)}</tbody>
      </table>
      <Add state={state} />
    </section>
  );
}

/** Lo escrito y lo que había al empezar a tocarlo. */
type Field = { text: string; base: string };
type Draft = { deviation?: Field; names: Record<string, Field> };
const CLEAN: Draft = { names: {} };

function Row({ state, symbol }: { state: PanelState; symbol: SymbolInfo }) {
  const settings = useSettings();
  const [typed, setDraft] = useState(CLEAN);
  const [error, setError] = useState<{ text: string; at: string } | null>(null);
  const first = useRef<HTMLInputElement>(null);
  const { name, aliases, missing_in } = symbol;
  const key = `símbolo ${name}`;
  const [setting, added] = [settings.of(key), settings.of(ADDED)];
  const locked = !settings.can(key);
  // Lo escrito se guarda hasta que vale: si se rechaza, no hay que repetirlo. Mientras se envía se ve lo que hay puesto.
  const [cleared, setCleared] = useState<object>();
  if (setting?.done && cleared !== setting.change) {
    setCleared(setting.change);
    setDraft(CLEAN);
  }
  const draft = setting?.busy ? CLEAN : typed;
  const now = exact(symbol.max_deviation);
  const deviation = draft.deviation ? readDeviation(draft.deviation.text) : { value: symbol.max_deviation ?? 0 };

  // En la maestra se llama como dice la lista.
  const slaves = state.accounts.filter((a) => a.role === "slave" && (missing_in.includes(a.account) || a.account in aliases || a.account in draft.names));
  const names = withAliases(symbol, Object.fromEntries(Object.entries(draft.names).map(([account, { text }]) => [account, text])));
  const renamed = slaves.filter((a) => names[a.account] !== aliases[a.account]);
  const dirty = renamed.length > 0 || (draft.deviation !== undefined && (!("value" in deviation) || exact(deviation.value) !== now));

  const edit = (change: (draft: Draft) => Draft) => {
    if (locked) return;
    settings.forget(key);
    setError(null);
    setDraft(change);
  };
  const reset = () => { settings.forget(key); setDraft(CLEAN); setError(null); };
  const save = () => {
    if (locked || !dirty) return;
    if (!("value" in deviation)) {
      setError({ text: `${deviation.error} Vuelve a ${now}.`, at: "" });
      return setDraft({ ...draft, deviation: undefined });
    }
    const wrong = renamed.find((a) => a.account in names && !validSymbol(names[a.account]));
    if (wrong) {
      setError({ text: `${NAME_ERROR} Vuelve al anterior.`, at: wrong.account });
      return setDraft({ ...draft, names: Object.fromEntries(Object.entries(draft.names).filter(([account]) => account !== wrong.account)) });
    }
    setError(null);
    settings.ask(key, { action: "symbol", name, max_deviation: deviation.value, aliases: names });
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" && !locked) reset();
    if (e.key === "Enter" && !e.repeat) save();
  };

  const failed = setting?.bad ? setting.text : null;
  // Lo que hay puesto en lo que se ha tocado: todo si se rechazó, y si no, lo que ha cambiado.
  const current = [
    ...(draft.deviation && (failed || draft.deviation.base !== now) ? [`la diferencia máxima es ${now}`] : []),
    ...slaves.filter((a) => a.account in draft.names && (failed || draft.names[a.account].base !== (aliases[a.account] ?? "")))
      .map((a) => `en ${a.name} se llama ${aliases[a.account] ?? name}`),
  ];
  // Sin saber si se guardó, no se dice que no.
  const pending = setting?.phase === "unknown" ? "" : " Lo tuyo sigue sin guardar.";
  const conflict = dirty && current.length > 0 && `${failed ?? "Ha cambiado mientras lo editabas."} Ahora ${current.join("; ")}.${pending}`;
  const note = [error?.text, conflict].filter(Boolean).join(" ") || (dirty ? "Sin guardar todavía." : setting?.text ?? "");
  const checking = (setting?.done ?? false) || (added?.done === true && added.change.action === "symbol" && added.change.name === name);
  const id = `mensaje-${name}`;
  return (
    <tr>
      <td><b>{name}</b></td>
      <td className="r">
        <input
          {...NUMBER} ref={first} className="sel" aria-label="Diferencia máxima" aria-describedby={id} aria-invalid={error?.at === ""} readOnly={locked}
          value={draft.deviation?.text ?? now} onKeyDown={onKeyDown}
          onChange={(e) => { const text = e.target.value; edit((d) => ({ ...d, deviation: { text, base: d.deviation?.base ?? now } })); }}
        />
      </td>
      <td>
        {symbolNotes(state, symbol, checking).map(({ text, warn }) => <small key={text} className={warn ? "wa" : "mu"}>{text}</small>)}
        {slaves.length > 0 && (
          <div className="names">
            {slaves.map(({ account, name: owner }) => (
              <label key={account}>
                Nombre en {owner}
                <input
                  {...TEXT} className="sel" placeholder={name} aria-describedby={id} aria-invalid={error?.at === account} readOnly={locked}
                  value={draft.names[account]?.text ?? aliases[account] ?? ""} onKeyDown={onKeyDown}
                  onChange={(e) => {
                    const text = e.target.value;
                    edit((d) => ({ ...d, names: { ...d.names, [account]: { text, base: d.names[account]?.base ?? aliases[account] ?? "" } } }));
                  }}
                />
              </label>
            ))}
          </div>
        )}
        <div className="act">
          <p id={id} className={`msg ${error || failed ? "bad" : conflict ? "wa" : ""}`} role="status">
            {note}{dirty && !locked && <> <button type="button" onClick={() => { reset(); first.current?.focus(); }}>Descartar</button></>}
          </p>
          {dirty && (
            <button type="button" className="sm" aria-disabled={locked} onClick={() => { if (!locked) first.current?.focus(); save(); }}>Guardar</button>
          )}
        </div>
      </td>
    </tr>
  );
}

function Add({ state }: { state: PanelState }) {
  const settings = useSettings();
  const setting = settings.of(ADDED);
  const [name, setName] = useState("");
  const [deviation, setDeviation] = useState("");
  const [error, setError] = useState<{ text: string; at: "name" | "deviation" } | null>(null);
  const [first, second] = [useRef<HTMLInputElement>(null), useRef<HTMLInputElement>(null)];
  const locked = !settings.can(ADDED);
  const asked = setting?.change.action === "symbol" ? setting.change.name : "";

  // Lo escrito se queda hasta que está en la lista: si se rechaza, no hay que repetirlo.
  const [cleared, setCleared] = useState<object>();
  if (setting?.done && cleared !== setting.change) {
    setCleared(setting.change);
    if (name.trim() === asked) { setName(""); setDeviation(""); }
  }

  const fail = (at: "name" | "deviation", text: string) => { setError({ at, text }); (at === "name" ? first : second).current?.focus(); };
  const add = (e: React.FormEvent) => {
    e.preventDefault();
    if (locked) return;
    settings.forget(ADDED);
    const own = name.trim();
    if (!own) return fail("name", "Escribe el nombre del símbolo, como sale en el MT5 de la maestra.");
    if (!validSymbol(own)) return fail("name", NAME_ERROR);
    // Pedirlo otra vez le quitaría sus otros nombres.
    if (state.symbols.some((s) => s.name === own && s.configured)) return fail("name", `${own} ya está en la lista. Cámbialo en su fila.`);
    if (!deviation.trim()) {
      return fail("deviation", "Escribe también su diferencia máxima, en su propio precio: 0,50 sirve para el oro, pero en EURUSD sería no tener límite.");
    }
    const read = readDeviation(deviation);
    if ("error" in read) return fail("deviation", read.error);
    setError(null);
    settings.ask(ADDED, { action: "symbol", name: own, max_deviation: read.value, aliases: {} });
  };
  const field = (at: "name" | "deviation", set: (text: string) => void) => ({
    className: "sel", readOnly: locked, "aria-invalid": error?.at === at, "aria-describedby": "mensaje-nuevo",
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => { settings.forget(ADDED); setError(null); set(e.target.value); },
    onKeyDown: (e: React.KeyboardEvent) => { if (e.key === "Enter" && e.repeat) e.preventDefault(); },
  });
  const text = error?.text ?? (setting?.done ? `${asked} añadido. Vale para las siguientes operaciones.` : setting?.text ?? "");
  return (
    <form className="add" aria-label="Añadir un símbolo" onSubmit={add}>
      <input ref={first} {...TEXT} {...field("name", setName)} aria-label="Nombre en la maestra" placeholder="Otro símbolo" value={name} />
      <input ref={second} {...NUMBER} {...field("deviation", setDeviation)} aria-label="Diferencia máxima" placeholder="Diferencia máxima" value={deviation} />
      <button type="submit" className="sm" aria-disabled={locked}>Añadir</button>
      <p id="mensaje-nuevo" className={`msg ${error || setting?.bad ? "bad" : ""}`} role="status">{text}</p>
    </form>
  );
}
