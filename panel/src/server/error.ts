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
    /** En un 504, el de la petición: su resultado aún puede llegar a las pestañas. */
    readonly id?: string,
  ) {
    super(message);
  }
}

export function refuse(error: string, status: number, id?: string): Response {
  return Response.json({ id, ok: false, error, data: null }, { status });
}

/** Lo que se dice de un fallo que nadie esperaba. En la consola queda solo su clase: su texto puede llevar la clave o una cuenta. */
export function unexpected(error: unknown): string {
  const text = "Fallo interno del panel";
  console.error(`${text}: ${error instanceof Error ? error.constructor.name : typeof error}`);
  return text;
}

export function failed(error: unknown): Response {
  return error instanceof PanelError ? refuse(error.message, error.status, error.id) : refuse(unexpected(error), 500);
}
