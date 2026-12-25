import type { Metadata } from "next";
import localFont from "next/font/local";

import { Conversation } from "@/components/asistente/Conversation";
import { Shell } from "@/components/Shell";
import { LiveProvider } from "@/components/useLive";
import { SettingsProvider } from "@/components/useSettings";

import "../globals.css";

const onest = localFont({ src: "./onest.woff2", weight: "100 900", fallback: ["Segoe UI", "sans-serif"] });

export const metadata: Metadata = { title: "Copiador" };

export default function PanelLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="es">
      <body className={onest.className}>
        <LiveProvider>
          <SettingsProvider>
            <Conversation>
              <Shell>{children}</Shell>
            </Conversation>
          </SettingsProvider>
        </LiveProvider>
      </body>
    </html>
  );
}
