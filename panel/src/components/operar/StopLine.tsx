import { useEffect, useEffectEvent, useRef, useState } from "react";

import type { Scale } from "@/lib/chart";
import type { Draft, Kind } from "@/lib/draft";
import { money, price } from "@/lib/format";

import { MESSAGE, onKeys } from "./Fields";
import type { Editing } from "./useDraft";

/** Menos que esto es un clic con la mano poco firme. */
const STILL_PX = 3;

type Props = {
  kind: Kind;
  value: number;
  /** Lo que daría la operación a ese precio, si se sabe. */
  result: number | null;
  digits: number;
  range: Scale;
  style: React.CSSProperties;
  old: boolean;
  /** Nada si la línea solo se mira. */
  edit: Editing | null;
  /** Deja quieta la escala de la gráfica mientras se arrastra, o la suelta. */
  onHold: (range: Scale | null) => void;
};

/** `offset`: del puntero a la línea, en precio. */
type Drag = { y: number; offset: number; before: Draft; moved: boolean };

export function StopLine({ kind, value, result, digits, range, style, old, edit, onHold }: Props) {
  const line = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [dragging, setDragging] = useState(false);

  // Sin nada que editar no hay arrastre, aunque el botón siga pulsado: al volver, la línea no va detrás del ratón.
  if (dragging && !edit) setDragging(false);
  const end = () => {
    drag.current = null;
    setDragging(false);
  };
  const cancel = useEffectEvent((e: KeyboardEvent) => {
    if (e.key !== "Escape" || !drag.current) return;
    // Solo devuelve la línea: lo que hubiera cambiado antes se queda.
    e.stopPropagation();
    if (drag.current.moved) edit?.restore(drag.current.before);
    end();
  });
  useEffect(() => {
    if (!dragging) return;
    const listen = (e: KeyboardEvent) => cancel(e);
    window.addEventListener("keydown", listen, true);
    return () => {
      window.removeEventListener("keydown", listen, true);
      // También si se acaba sin soltar, o la línea desaparece a medias.
      drag.current = null;
      onHold(null);
    };
  }, [dragging, onHold]);

  /** El precio a la altura del puntero, con la gráfica del tamaño que tenga ahora. */
  const at = (y: number) => {
    const { top, height } = line.current!.parentElement!.getBoundingClientRect();
    return range.hi - ((y - top) / height) * (range.hi - range.lo);
  };
  const inside = (v: number) => Math.min(range.hi, Math.max(range.lo, v));
  const move = (e: React.PointerEvent) => {
    const now = drag.current;
    if (now && !e.buttons) return end(); // se soltó sin que llegara el aviso
    if (!now || !edit || edit.locked || (!now.moved && Math.abs(e.clientY - now.y) < STILL_PX)) return;
    now.moved = true;
    const { below, at: limit } = edit.limit(kind);
    const wanted = inside(at(e.clientY) + now.offset);
    edit.set(kind, below ? Math.min(limit, wanted) : Math.max(limit, wanted));
  };
  const free = edit && !edit.locked;
  const handle = edit && {
    role: "slider", tabIndex: 0, "aria-orientation": "vertical", "aria-label": kind === "tp" ? "Take Profit" : "Stop Loss", "aria-disabled": edit.locked,
    "aria-valuemin": range.lo, "aria-valuemax": range.hi, "aria-valuenow": value, "aria-valuetext": price(value, digits), "aria-describedby": MESSAGE,
    onKeyDown: onKeys(edit, kind),
    onPointerDown: (e: React.PointerEvent) => {
      if (!free || e.button || !e.isPrimary) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      // La que está pegada al borde se coge desde el borde.
      drag.current = { y: e.clientY, offset: inside(value) - at(e.clientY), before: edit.draft, moved: false };
      setDragging(true);
      onHold(range);
    },
  } as const;
  // Siempre: se puede soltar cuando ya no hay nada que editar.
  const release = { onPointerMove: move, onPointerUp: end, onPointerCancel: end, onLostPointerCapture: end };
  return (
    <div ref={line} className={`pl ${kind} ${old ? "old" : ""} ${edit?.changed(kind) ? "chg" : ""}`} style={style}>
      <div className={`hd ${free ? "free" : ""} ${dragging ? "held" : ""}`} {...handle} {...release}>
        <span>{kind.toUpperCase()}</span><span>{money(result)}{result !== null && " USD"}</span>
      </div>
      <b>{price(value, digits)}</b>
    </div>
  );
}
