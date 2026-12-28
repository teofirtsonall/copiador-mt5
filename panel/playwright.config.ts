import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

import { CONTROL, KEY, PORT } from "./test/e2e-config";

// Nunca el `config.toml` del usuario: el panel se conectaría a su coordinador.
const folder = join(tmpdir(), "copiador-panel-e2e");
const config = join(folder, "config.toml");
mkdirSync(folder, { recursive: true });
writeFileSync(config, `clave_local = "${KEY}"\npuerto = ${PORT}\n`);

// Usa el Chrome ya instalado: no descarga navegadores.
export default defineConfig({
  testDir: "./test",
  // Un solo coordinador simulado, en un puerto fijo.
  workers: 1,
  use: { channel: "chrome", viewport: { width: 1280, height: 720 }, locale: "es-ES", baseURL: "http://127.0.0.1:7801" },
  webServer: {
    command: `npm run build && node test/serve.mjs ${CONTROL}`,
    url: "http://127.0.0.1:7801",
    // Con el puerto ocupado falla y lo dice: podría ser el panel del usuario.
    reuseExistingServer: false,
    timeout: 240_000,
    // Con la clave vacía, Next no lee la de `.env`: ninguna prueba llama a Thesys.
    env: { COPIADOR_CONFIG: config, THESYS_API_KEY: "" },
  },
});
