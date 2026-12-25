/** Lo que se enseña cuando el asistente no puede contestar. Los códigos y los textos son fijos: por ellos se reconoce cada caso. */
export const CHAT_ERRORS = {
  missing_key: "Falta la clave de Thesys: sin ella el asistente no puede contestar.",
  bad_key: "Thesys no admite la clave del asistente.",
  quota: "Se ha agotado el cupo de Thesys, o hay demasiadas peticiones seguidas. Prueba más tarde; el resto del panel sigue funcionando.",
  offline: "No se ha podido llegar a Thesys. Comprueba la conexión a internet y prueba otra vez; el resto del panel sigue funcionando.",
  bad_request: "No se entiende la petición.",
  too_long: "La conversación es demasiado larga. Empieza otra.",
  failed: "El asistente no ha podido contestar. Prueba otra vez.",
} as const;

export type ChatError = keyof typeof CHAT_ERRORS;

/** Lo que contesta cualquier consulta sin el coordinador. Está dicho para el modelo; la pantalla lo reconoce y lo cuenta a su manera. */
export const COORDINATOR_DOWN = "No hay conexión con el coordinador del copiador, así que ahora no se puede saber. No significa que no haya operaciones ni posiciones.";

/** Lo que da la red de Node cuando no se llega al otro lado. */
const UNREACHED = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ENETUNREACH", "ENETDOWN", "EHOSTUNREACH", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"]);

/**
 * Qué falló, sin el texto del Gateway: puede llevar parte de la clave. Rechaza con un código HTTP o, ya
 * empezada la respuesta, con un mensaje `{ type, code }`, donde `code` es ese mismo código.
 */
export function chatError(error: unknown): ChatError {
  const { statusCode, code, cause } = (error ?? {}) as { statusCode?: unknown; code?: unknown; cause?: unknown };
  const status = Number(statusCode ?? code);
  if (status === 429) return "quota";
  if (status === 401 || status === 403) return "bad_key";
  if (UNREACHED.has(String(code))) return "offline";
  return cause ? chatError(cause) : "failed";
}

/** El caso que cuenta ese texto. Lo que no sea nuestro, como un fallo del navegador, no se enseña tal cual. */
export const errorNamed = (text: string): ChatError => (Object.keys(CHAT_ERRORS) as ChatError[]).find((code) => CHAT_ERRORS[code] === text) ?? "failed";
