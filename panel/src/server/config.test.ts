import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";

import { readConfig } from "./config";

const dir = mkdtempSync(join(tmpdir(), "panel-config-"));
afterAll(() => rmSync(dir, { recursive: true }));

function config(text: string): string {
  const path = join(dir, "config.toml");
  writeFileSync(path, text);
  return path;
}

test("lee el puerto y la clave, con BOM y CRLF, sin confundirlos con los de un apartado", () => {
  const text = '\uFEFF# nota\r\nclave_local = "a#\\"ñ" # la misma\r\npuerto = 7_955\r\n[maestra]\r\npuerto = 1\r\nclave_local = "otra"\r\n';
  expect(readConfig(config(text))).toEqual({ port: 7955, key: 'a#"ñ' });
});

test("sin puerto usa el mismo que el coordinador", () => {
  expect(readConfig(config("clave_local = 'k'"))).toEqual({ port: 7800, key: "k" });
});

test("los errores no enseñan nada del archivo", () => {
  const error = (path: string) => {
    try {
      readConfig(path);
    } catch (e) {
      return `${e} ${(e as Error).stack} ${JSON.stringify(e)} ${(e as Error).cause}`;
    }
    throw new Error("no falló");
  };
  for (const text of ['clave_local = "secreto', 'clave_local = "secreto"\npuerto = "secreto"', 'clave_local = "secreto"\npuerto = 70000', "secreto = 1"]) {
    expect(error(config(text))).not.toContain("secreto");
  }
  expect(error(join(dir, "no-existe.toml"))).toContain("No se pudo leer");
});
