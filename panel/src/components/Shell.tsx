"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { use } from "react";

import { listed } from "@/lib/format";
import { banner } from "@/lib/live";

import { PauseBanners, PauseButton } from "./Pause";
import { LiveContext } from "./useLive";

const SCREENS = [{ href: "/", name: "Operar" }, { href: "/historial", name: "Historial" }, { href: "/asistente", name: "Asistente" }, { href: "/ajustes", name: "Ajustes" }];

export function Shell({ children }: { children: React.ReactNode }) {
  const { live } = use(LiveContext);
  const path = usePathname();
  const warning = banner(live);
  const { state } = live;
  const own = state?.accounts.filter((a) => a.paused).map((a) => a.name) ?? [];
  // Con muchas no cabrían sus nombres.
  const resting = own.length > 2 ? `${own.length} seguidoras` : listed(own);
  return (
    <div className="shell">
      <header className="top">
        <b>Copiador</b>
        <nav aria-label="Pantallas">
          {SCREENS.map(({ href, name }) => (
            <Link key={href} href={href} aria-current={path === href ? "page" : undefined}>{name}</Link>
          ))}
        </nav>
        <span className={state?.paused || resting.length ? "wa" : "mu"}>
          {state && !warning && (state.paused ? "Copia en pausa" : resting.length ? `Copia en marcha, menos en ${resting}` : "Copia en marcha")}
        </span>
        {state && <PauseButton state={state} />}
      </header>
      <div className="notes">
        {warning && <p className="ban" role="alert">{warning}</p>}
        <PauseBanners state={state} cut={warning !== null} />
      </div>
      {children}
    </div>
  );
}
