const NONE = "–";
const plain = (digits: number) =>
  new Intl.NumberFormat("es-ES", { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: "always" });
const TWO = plain(2);
const EXACT = new Intl.NumberFormat("es-ES", { minimumFractionDigits: 2, maximumFractionDigits: 8, useGrouping: "always" });
const HOUR = new Intl.DateTimeFormat("es-ES", { hour: "2-digit", minute: "2-digit" });
const DATE = new Intl.DateTimeFormat("es-ES", { day: "numeric", month: "short" });
const LIST = new Intl.ListFormat("es-ES");

/** Con signo: el color no es lo único que distingue una pérdida. */
export function money(n: number | null): string {
  if (n === null) return NONE;
  if (Math.abs(n) < 0.005) return "0,00";
  return (n < 0 ? "−" : "+") + TWO.format(Math.abs(n));
}

export const price = (n: number | null, digits: number): string => (n === null ? NONE : plain(digits).format(n));

/** Lotes, factores y saldos: sin signo. */
export const lots = (n: number | null): string => price(n, 2);

/** Con todos sus decimales: redondear una diferencia de EURUSD a dos la dejaría en cero. */
export const exact = (n: number | null): string => (n === null ? NONE : EXACT.format(n));

/** Con coma, los puntos son de miles; sin ella, el punto es el decimal. */
export function readNumber(s: string): number {
  const text = s.trim();
  if (!text) return NaN;
  return Number(text.includes(",") ? text.replaceAll(".", "").replace(",", ".") : text);
}

export const hour = (at: number): string => HOUR.format(at);

/** La hora, o la fecha si no es del mismo día que `now`. */
export const day = (at: number, now: number): string =>
  new Date(at).toDateString() === new Date(now).toDateString() ? hour(at) : DATE.format(at);

/** Desde cuándo, con el día si no es hoy. */
export const since = (at: number, now: number): string => {
  const text = day(at, now);
  return text === hour(at) ? `desde las ${text}` : `desde el ${text} a las ${hour(at)}`;
};

/** Un texto del coordinador puede venir sin punto. */
export const sentence = (text: string): string => (/[.…]$/.test(text) ? text : `${text}.`);

export const listed = (names: string[]): string => LIST.format(names);
