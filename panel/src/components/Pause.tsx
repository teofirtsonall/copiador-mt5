"use client";

import { useRef } from "react";

import { unsavedText } from "@/lib/setting";
import type { Account, PanelState } from "@/lib/types";

import { useSettings } from "./useSettings";

const SAME_CLICK_MS = 500;
const keyOf = (account?: Account) => `pausa ${account?.account ?? "general"}`;

type Props = { state: PanelState; /** Sin ella, la general. */ account?: Account };

/** Pausar y reanudar. Enseña lo que dice el estado, no lo que se ha pulsado. */
export function PauseButton({ state, account }: Props) {
  const settings = useSettings();
  const last = useRef(-SAME_CLICK_MS);
  const [key, { paused }] = [keyOf(account), account ?? state];
  const setting = settings.of(key);
  const common = {
    type: "button" as const,
    "aria-disabled": !settings.can(key),
    // Con Intro pulsado, el teclado repite: pausaría y reanudaría.
    onKeyDown: (e: React.KeyboardEvent) => { if (e.repeat) e.preventDefault(); },
    onClick: (e: React.MouseEvent) => {
      // Cuándo se pulsó de verdad: si la página iba lenta, el segundo clic de un doble clic llega cuando ya está libre.
      // Cuenta desde el que se envió: uno de más no puede alargarlo.
      if (!settings.can(key) || e.timeStamp - last.current < SAME_CLICK_MS) return;
      last.current = e.timeStamp;
      settings.ask(key, { action: "pause", account: account?.account ?? null, paused: !paused });
    },
  };
  if (account) return <button {...common} className="sw" role="switch" aria-checked={!paused} aria-label={`Copiar en ${account.name}`} />;
  // Con la pausa ya a la vista, el texto es el de lo que haría ahora.
  const working = setting?.busy && setting.phase !== "done" && setting.phase !== "refused" && !(setting.seen && !setting.already);
  return <button {...common} className="sm">{working && !setting.already ? setting.text : paused ? "Reanudar la copia" : "Pausar la copia"}</button>;
}

/** Guardar otra vez una pausa que `config.toml` no tiene. Solo si hay una puesta. */
function Keep({ account }: Pick<Props, "account">) {
  const settings = useSettings();
  const key = keyOf(account);
  return (
    <button
      type="button" aria-disabled={!settings.can(key)}
      onClick={() => settings.ask(key, { action: "pause", account: account?.account ?? null, paused: true })}
    >
      {account ? "Guardar su pausa" : "Guardar la pausa"}
    </button>
  );
}

/** Lo que pasa con la pausa de una seguidora; lo que sale mal va arriba, donde cabe. Está siempre, para que se anuncie lo que cambie. */
export function PauseNote({ state, account }: Required<Props>) {
  const setting = useSettings().of(keyOf(account));
  const text = setting?.bad ? "" : setting?.text;
  const keep = state.pause_unsaved && account.paused;
  return (
    <p className={`msg ${text || keep ? "" : "sr"}`} role="status">
      {text}{keep && <> <Keep account={account} /></>}
    </p>
  );
}

/** Lo que hay que saber de las pausas en cualquier pantalla. Sin conexión, solo que una puede perderse: el aviso del corte puede pedir reiniciar. */
export function PauseBanners({ state: last, cut }: { state: PanelState | null; cut: boolean }) {
  const settings = useSettings();
  const state = cut ? null : last;
  const general = settings.of(keyOf());
  const wrong = [undefined, ...(state?.accounts ?? [])].flatMap((account) => {
    const [key, setting] = [keyOf(account), settings.of(keyOf(account))];
    if (!setting?.bad || !state) return [];
    // El coordinador suele nombrarla.
    return [{ key, setting, text: account && !setting.text.includes(account.name) ? `${account.name}: ${setting.text}` : setting.text }];
  });
  // Mientras se pide, lo dice el botón.
  const text = general && !general.bad && (general.phase !== "asked" || general.already) ? general.text : "";
  // Solo sobra si ya se lee, con lo que hay que hacer, de la única pausa puesta. Con cualquier otra cosa a la vista,
  // sobre todo si pide reiniciar, hay que decir que se perdería.
  const on = [...(state?.paused ? [null] : []), ...(state?.accounts ?? []).filter((a) => a.paused).map((a) => a.account)];
  const told = on.length === 1 && wrong.some(({ setting: { change, phase, text } }) =>
    phase === "refused" && change.action === "pause" && change.paused && change.account === on[0] && text.includes("pausada = true"));
  return (
    <div role="status">
      {cut && last?.pause_unsaved && <p className="ban">{unsavedText(last, false)}</p>}
      {state?.paused && (
        <p className="ban">En pausa: lo que abras en la maestra no se copia, tampoco al reanudar. Las copias abiertas la siguen igual, también al cerrar.</p>
      )}
      {state && text && <p className="ban">{text}</p>}
      {wrong.map(({ key, text }) => (
        <p key={key} className="ban">{text} <button type="button" onClick={() => settings.forget(key)}>Entendido</button></p>
      ))}
      {state?.pause_unsaved && !told && (
        <p className="ban">
          {unsavedText(state)}
          {state.paused && <> <Keep /></>}
        </p>
      )}
    </div>
  );
}
