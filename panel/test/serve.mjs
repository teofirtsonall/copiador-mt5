// El panel ya compilado, para las pruebas de pantalla. `/stop` y `/start` en el puerto de control
// lo paran y lo arrancan de verdad.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";

let panel;
const start = async () => {
  panel = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", "7801"], { stdio: "inherit" });
  while (panel.exitCode === null && !(await fetch("http://127.0.0.1:7801").catch(() => null))) await new Promise((r) => setTimeout(r, 100));
};
const stop = async () => {
  if (panel.exitCode !== null || panel.signalCode !== null) return;
  panel.kill();
  await once(panel, "exit");
};
process.on("exit", () => panel?.kill());

await start();
if (panel.exitCode !== null) process.exit(1);
createServer(async (request, response) => {
  await stop();
  if (request.url === "/start") await start();
  response.end();
}).listen(Number(process.argv[2]), "127.0.0.1");
