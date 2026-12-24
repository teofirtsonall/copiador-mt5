import "server-only";

import { readFileSync } from "node:fs";
import { parse } from "smol-toml";

import { PanelError } from "./error";

/** Los mismos nombres y el mismo puerto por defecto que `coordinator/src/config.rs`. */
export function readConfig(path = process.env.COPIADOR_CONFIG || "../config.toml"): { port: number; key: string } {
  let text: string;
  try {
    text = readFileSync(/* turbopackIgnore: true */ path, "utf8");
  } catch {
    throw new PanelError("No se pudo leer el archivo de configuración", 503);
  }
  let file: Record<string, unknown>;
  try {
    file = parse(text); // admite BOM y CRLF
  } catch {
    // El error original copia líneas del archivo: no puede salir de aquí.
    throw new PanelError("El archivo de configuración tiene un error de escritura", 503);
  }
  const { puerto: port = 7800, clave_local: key } = file;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new PanelError("puerto: escribe un número entre 1 y 65535 en la configuración", 503);
  }
  if (typeof key !== "string" || !key.trim()) {
    throw new PanelError("clave_local: falta en la configuración", 503);
  }
  return { port, key };
}
