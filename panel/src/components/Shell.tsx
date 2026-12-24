"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { use } from "react";

import { banner } from "@/lib/live";

import { LiveContext } from "./useLive";

/** Solo las pantallas que ya existen. */
const SCREENS = [{ href: "/", name: "Operar" }, { href: "/historial", name: "Historial" }, { href: "/ajustes", name: "Ajustes" }];

export function Shell({ children }: { children: React.ReactNode }) {
  const { live } = use(LiveContext);
  const path = usePathname();
  const warning = banner(live);
  return (
    <div className="shell">
      <header className="top">
        <b>Copiador</b>
        <nav aria-label="Pantallas">
          {SCREENS.map(({ href, name }) => (
            <Link key={href} href={href} aria-current={path === href ? "page" : undefined}>{name}</Link>
          ))}
        </nav>
        <span className={live.state?.paused ? "wa" : "mu"}>
          {live.state && !warning && (live.state.paused ? "Copia en pausa" : "Copia en marcha")}
        </span>
      </header>
      {warning && <p className="ban" role="alert">{warning}</p>}
      {children}
    </div>
  );
}
