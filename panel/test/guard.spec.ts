import { get } from "node:http";
import { expect, test } from "@playwright/test";

/** Sin navegador: él no deja escribir `Host`. */
const status = (path: string, host: string) =>
  new Promise<number | undefined>((resolve, reject) => {
    const request = get({ host: "127.0.0.1", port: 7801, path, headers: { host } }, (response) => {
      resolve(response.statusCode);
      request.destroy(); // `/api/live` no acaba nunca
    }).on("error", reject);
  });

test("con otro nombre de servidor no responde nada: página, API ni archivos", async ({ request }) => {
  const html = await (await request.get("/")).text();
  const script = html.match(/\/_next\/static\/[^"]+\.js/)![0];
  const font = html.match(/\/_next\/static\/[^"]+\.woff2/)![0];
  const icon = html.match(/\/icon[^"?]*\.svg/)![0];
  for (const path of ["/", "/asistente", "/api/live", "/api/chat", script, font, icon]) {
    expect(await status(path, "127.0.0.1:7801"), path).toBe(200);
    for (const host of ["malo.example", "malo.example:7801", "127.0.0.1"]) expect(await status(path, host), `${host}${path}`).toBe(403);
  }
});
