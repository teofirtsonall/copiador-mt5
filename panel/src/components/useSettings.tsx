"use client";

import { createContext, use, useEffect, useState } from "react";

import { stale } from "@/lib/live";
import { post } from "@/lib/post";
import { answered, type Change, follow, forgotten, place, reconnected, type Setting, ticking } from "@/lib/setting";

import { LiveContext } from "./useLive";

const CLOCK_MS = 200;

export type Settings = {
  of: (key: string) => Setting | undefined;
  /** Si se puede pedir ahora. Es lo mismo que mira `ask`: un botón que no lo use promete algo que no se hará. */
  can: (key: string) => boolean;
  /** Sustituye a lo que se contaba de esa clave. */
  ask: (key: string, change: Change) => void;
  /** Quita lo que se decía de lo anterior, si ya terminó. */
  forget: (key: string) => void;
};

export const SettingsContext = createContext<Settings>({ of: () => undefined, can: () => false, ask: () => {}, forget: () => {} });
export const useSettings = () => use(SettingsContext);

/** Los ajustes que se han pedido, por encima de las pantallas: lo que se conteste no se pierde al cambiar de una a otra. */
export function SettingsProvider({ children }: { children: React.ReactNode }) {
  const { live } = use(LiveContext);
  const { state } = live;
  const [settings, setSettings] = useState<Record<string, Setting>>({});
  const [clock, setClock] = useState(0);

  if (state) {
    const next = Object.entries(settings).map(([key, setting]) => [key, follow(setting, state, Math.max(clock, setting.since))] as const);
    if (next.some(([key, setting]) => setting !== settings[key])) setSettings(Object.fromEntries(next));
  }
  const waiting = Object.values(settings).some(ticking);
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setClock(Date.now()), CLOCK_MS);
    return () => clearInterval(timer);
  }, [waiting]);

  const cut = stale(live);
  useEffect(() => {
    if (!cut) return;
    const at = Date.now();
    return () => setSettings((all) => Object.fromEntries(Object.entries(all).map(([key, setting]) => [key, reconnected(setting, at)])));
  }, [cut]);

  const can = (key: string) => state !== null && !cut && !settings[key]?.busy;
  const ask = async (key: string, change: Change) => {
    if (!state || !can(key)) return;
    setSettings((all) => ({ ...all, [key]: place(state, change, Date.now()) }));
    const reply = await post(change);
    // Puede haber otra más nueva: esta respuesta no es suya.
    setSettings((all) => (all[key]?.change === change ? { ...all, [key]: answered(all[key], reply, Date.now()) } : all));
  };
  const forget = (key: string) => setSettings((all) => (all[key] ? { ...all, [key]: forgotten(all[key]) } : all));

  return <SettingsContext value={{ of: (key) => settings[key], can, ask, forget }}>{children}</SettingsContext>;
}
