import { NextRequest } from "next/server";
import { describe, expect, test } from "vitest";

import * as interceptor from "@/proxy";

import { allowed } from "./guard";

const HOST = "127.0.0.1:7801";
const read = { host: HOST, origin: null, secFetchSite: "same-origin", path: "/api/live", method: "GET" };
const post = { ...read, origin: `http://${HOST}`, path: "/api/action", method: "POST" };

test("admite lo que pide el propio panel", () => {
  expect(allowed(read)).toBe(true);
  expect(allowed(post)).toBe(true);
  expect(allowed({ ...read, secFetchSite: null })).toBe(true);
  expect(allowed({ ...post, host: "localhost:7801", origin: "http://localhost:7801" })).toBe(true);
});

describe("rechaza Host ajeno, Origin ajeno, Sec-Fetch-Site cross-site y same-site, y POST sin Origin; también en lecturas", () => {
  for (const path of ["/", "/api/live", "/api/history", "/api/chat", "/_next/static/a.js"]) {
    test(path, () => {
      const get = { ...read, path };
      for (const host of [null, "evil.test", "evil.test:7801", "127.0.0.1", "127.0.0.1:7800", `${HOST}.evil.test`]) {
        expect(allowed({ ...get, host }), `${host}`).toBe(false);
      }
      for (const origin of ["null", "", "http://evil.test", "https://127.0.0.1:7801", "http://localhost:7801", "http://127.0.0.1:3000"]) {
        expect(allowed({ ...get, origin }), origin).toBe(false);
        expect(allowed({ ...post, path, origin }), origin).toBe(false);
      }
      for (const secFetchSite of ["cross-site", "same-site", "otra"]) {
        expect(allowed({ ...get, secFetchSite }), secFetchSite).toBe(false);
        expect(allowed({ ...post, path, secFetchSite }), secFetchSite).toBe(false);
      }
      for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
        expect(allowed({ ...post, path, method, origin: null }), method).toBe(false);
      }
    });
  }
});

test("permite abrir la página escribiendo la dirección (Sec-Fetch-Site none)", () => {
  expect(allowed({ ...read, path: "/", secFetchSite: "none" })).toBe(true);
  expect(allowed({ ...read, path: "/historial", secFetchSite: "none" })).toBe(true);
  expect(allowed({ ...read, secFetchSite: "none" })).toBe(false); // en la API, solo una extensión
});

test("el interceptor cubre todas las rutas y corta con 403", () => {
  expect(Object.keys(interceptor)).toEqual(["proxy"]); // sin `config.matcher`, Next lo aplica a todo
  const ask = (path: string, headers: Record<string, string>, method = "GET") =>
    interceptor.proxy(new NextRequest(`http://${HOST}${path}`, { method, headers }));
  for (const path of ["/", "/api/live", "/api/frontend-token"]) {
    expect(ask(path, { host: HOST })).toBeUndefined();
    expect(ask(path, { host: "evil.test" })?.status).toBe(403);
    expect(ask(path, { host: HOST, "sec-fetch-site": "cross-site" })?.status).toBe(403);
  }
  expect(ask("/api/chat", { host: HOST }, "POST")?.status).toBe(403);
});
