import "server-only";

/**
 * Un fallo que se puede enseñar tal cual: su texto nunca lleva datos del archivo ni la clave.
 *
 * 503: no se llegó a pedir. 504: se pidió y no se sabe qué pasó. 400: el coordinador dijo que no.
 */
export class PanelError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 413 | 503 | 504,
  ) {
    super(message);
  }
}

export function refuse(error: string, status: number): Response {
  return Response.json({ ok: false, error, data: null }, { status });
}

export function failed(error: unknown): Response {
  return error instanceof PanelError ? refuse(error.message, error.status) : refuse("Fallo interno del panel", 500);
}
