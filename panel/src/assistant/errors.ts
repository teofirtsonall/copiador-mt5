/** Lo que se enseña cuando el asistente no puede contestar. Los códigos y los textos son fijos: por ellos se reconoce cada caso. */
export const CHAT_ERRORS = {
  missing_key: "Falta la clave de Thesys: sin ella el asistente no puede contestar.",
  bad_key: "Thesys no admite la clave del asistente.",
  quota: "Se ha agotado el cupo de Thesys, o hay demasiadas peticiones seguidas. Prueba más tarde; el resto del panel sigue funcionando.",
  bad_request: "No se entiende la petición.",
  too_long: "La conversación es demasiado larga. Empieza otra.",
  failed: "El asistente no ha podido contestar. Prueba otra vez.",
} as const;

export type ChatError = keyof typeof CHAT_ERRORS;

/**
 * Qué falló, sin el texto del Gateway: puede llevar parte de la clave. Rechaza con un código HTTP o, ya
 * empezada la respuesta, con un mensaje `{ type, code }`, donde `code` es ese mismo código.
 */
export function chatError(error: unknown): ChatError {
  const { statusCode, code } = (error ?? {}) as { statusCode?: unknown; code?: unknown };
  const status = Number(statusCode ?? code);
  if (status === 429) return "quota";
  return status === 401 || status === 403 ? "bad_key" : "failed";
}
