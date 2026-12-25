import { useEffect, useRef, useState } from "react";

const ARMED_MS = 4000;
/** El doble clic de Windows junta los que llegan en menos de 500 ms, de fábrica: el segundo no cuenta como confirmación. */
const SAME_CLICK_MS = 500;

/** Qué botón de cerrar espera el segundo clic. Uno como mucho. */
export function useArm() {
  const [armed, setArmed] = useState<string | null>(null);
  const [armedAt, last] = [useRef(0), useRef(0)];
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(null), ARMED_MS);
    return () => clearTimeout(timer);
  }, [armed]);
  return {
    armed,
    /** `at`: cuándo se pulsó de verdad, aunque la página se entere más tarde. */
    press: (key: string, at: number, close: () => void) => {
      const soon = at - last.current < SAME_CLICK_MS;
      last.current = at;
      if (armed === key && soon) return; // varios seguidos tampoco: cada uno vuelve a empezar la espera
      if (armed === key && at - armedAt.current <= ARMED_MS) {
        setArmed(null);
        return close();
      }
      armedAt.current = at;
      setArmed(key);
    },
    disarm: (key?: string) => setArmed((now) => (key === undefined || now === key ? null : now)),
  };
}
export type Arm = ReturnType<typeof useArm>;

/** `id`: qué cierra. Con otro, o si desaparece o se bloquea, hay que volver a empezar. */
type Props = { arm: Arm; id: string; text: string; busy?: boolean; off?: boolean; onClose: () => void };

export function CloseButton({ arm, id, text, busy = false, off = false, onClose }: Props) {
  const blocked = busy || off;
  const armed = !blocked && arm.armed === id;
  const { disarm } = arm;
  const forget = useRef(disarm);
  useEffect(() => {
    const clear = forget.current;
    if (blocked) clear(id);
    return () => clear(id);
  }, [blocked, id]);
  return (
    <>
      <button
        type="button" className={`cl ${armed ? "armed" : ""}`} aria-disabled={blocked}
        // Con Intro pulsado, el teclado repite: no es un segundo clic.
        onKeyDown={(e) => { if (e.repeat) e.preventDefault(); }}
        onClick={(e) => { if (!blocked) arm.press(id, e.timeStamp, onClose); }}
      >
        {busy ? "Cerrando…" : armed ? "Pulsa otra vez para cerrar" : text}
      </button>
      <span className="sr" role="status">{armed && "Pulsa otra vez para cerrar."}</span>
    </>
  );
}
