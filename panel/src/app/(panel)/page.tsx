"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";

import { Desk } from "@/components/operar/Desk";
import { useLive } from "@/components/useLive";
import { NOTHING_CHOSEN, settle } from "@/lib/choice";

const LOADING = <main className="cols" aria-busy><div className="box" /><div className="ce"><div className="box" /><div className="two"><div className="box" /><div className="box" /></div></div><div className="box" /></main>;

export default function Page() {
  return <Suspense fallback={LOADING}><Operar /></Suspense>;
}

function Operar() {
  // Desde el historial se llega con una operación ya elegida.
  const asked = useSearchParams().get("operacion");
  const [choice, setChoice] = useState({ ...NOTHING_CHOSEN, trade: asked });
  const live = useLive(choice.symbol);
  const { state } = live;
  if (!state) return LOADING;
  const settled = settle(state, choice);
  if (settled.choice !== choice) setChoice(settled.choice);
  return <Desk live={live} state={state} settled={settled} onChoose={setChoice} />;
}
