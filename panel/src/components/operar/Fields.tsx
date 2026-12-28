import type { Kind } from "@/lib/draft";

import type { Editing } from "./useDraft";

const NAMES = { sl: "Stop Loss", tp: "Take Profit" };
export const MESSAGE = "operar-mensaje";

/** Las teclas valen igual en el campo y en la línea de la gráfica. */
export function onKeys(edit: Editing, kind: Kind) {
  return (e: React.KeyboardEvent) => {
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      edit.step(kind, e.key === "ArrowUp" ? 1 : -1, e.shiftKey);
    }
    if (e.key === "Escape") edit.reset();
    if (e.key === "Enter" && !e.repeat) edit.send();
  };
}

export function Fields({ edit, entry }: { edit: Editing; entry: number }) {
  return (
    <>
      <Field edit={edit} kind="tp" />
      <Field edit={edit} kind="sl" />
      <div className="chips">
        <button type="button" aria-disabled={edit.locked} onClick={() => edit.set("sl", entry)}>SL a la entrada</button>
        <button type="button" aria-disabled={edit.locked} onClick={edit.halve}>Asegurar la mitad</button>
      </div>
    </>
  );
}

function Field({ edit, kind }: { edit: Editing; kind: Kind }) {
  const [id, short] = [`campo-${kind}`, kind.toUpperCase()];
  const step = (direction: 1 | -1) => () => edit.step(kind, direction);
  return (
    <div className="fld">
      <label htmlFor={id}>{NAMES[kind]}</label>
      <div className="stp">
        <button type="button" aria-label={`Bajar ${short}`} aria-disabled={edit.locked} onClick={step(-1)}>−</button>
        <input
          id={id} inputMode="decimal" autoComplete="off" spellCheck={false} placeholder={`Sin ${short}`} aria-describedby={MESSAGE}
          value={edit.text(kind)} readOnly={edit.locked} aria-invalid={edit.wrong === kind}
          onChange={(e) => edit.type(kind, e.target.value)} onBlur={edit.commit} onKeyDown={onKeys(edit, kind)}
        />
        <button type="button" aria-label={`Subir ${short}`} aria-disabled={edit.locked} onClick={step(1)}>+</button>
      </div>
    </div>
  );
}
