import { defineConfig } from "@playwright/test";

// Usa el Chrome ya instalado: no descarga navegadores.
export default defineConfig({
  testDir: "./test",
  use: { channel: "chrome", viewport: { width: 1280, height: 720 }, locale: "es-ES" },
});
