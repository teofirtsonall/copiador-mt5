import "server-only";

const HOSTS = ["127.0.0.1:7801", "localhost:7801"];

/**
 * Solo pasa lo que pide el propio panel. Cualquier web abierta en el mismo navegador
 * puede mandar peticiones a 127.0.0.1, y un nombre ajeno puede apuntar ahí.
 */
export function allowed(req: {
  host: string | null;
  origin: string | null;
  secFetchSite: string | null;
  path: string;
  method: string;
}): boolean {
  if (!req.host || !HOSTS.includes(req.host)) return false;
  const reads = req.method === "GET" || req.method === "HEAD";
  if (req.origin === null ? !reads : req.origin !== `http://${req.host}`) return false;
  // Sin cabecera no es un navegador actual. `none` es escribir la dirección: vale para
  // abrir una página, y en la API solo lo mandaría una extensión.
  const api = req.path === "/api" || req.path.startsWith("/api/");
  return [null, "same-origin", ...(api ? [] : ["none"])].includes(req.secFetchSite);
}
