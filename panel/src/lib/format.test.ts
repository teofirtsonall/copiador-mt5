import { expect, test } from "vitest";

import { day, exact, listed, lots, money, price, readNumber, since } from "./format";

test("formato y lectura de números", () => {
  expect([14.16, -3.2, 0, -0.004, 1234.5, null].map(money)).toEqual(["+14,16", "−3,20", "0,00", "0,00", "+1.234,50", "–"]);
  expect([price(3644.02, 2), price(1.08534, 5), price(null, 2)]).toEqual(["3.644,02", "1,08534", "–"]);
  expect(lots(0.02)).toBe("0,02");
  expect([0.5, 0.00025, 1e-7, 1234, null].map(exact)).toEqual(["0,50", "0,00025", "0,0000001", "1.234,00", "–"]);
  expect(["3.644,02", "3644.02", "3644,02", " 3644 "].map(readNumber)).toEqual([3644.02, 3644.02, 3644.02, 3644]);
  expect(["", "  ", "hola", "1,2,3"].map(readNumber)).toEqual([NaN, NaN, NaN, NaN]);
});

test("un aviso de otro día lleva la fecha en lugar de la hora", () => {
  const now = new Date(2026, 11, 24, 0, 5).getTime();
  expect(day(new Date(2026, 11, 24, 0, 1).getTime(), now)).toBe("00:01");
  expect(day(new Date(2026, 11, 23, 23, 59).getTime(), now)).toBe("23 dic");
});

test("desde cuándo, con el día si no es hoy", () => {
  const at = new Date(2026, 11, 23, 22, 58).getTime();
  expect(since(at, at + 60_000)).toBe("desde las 22:58");
  expect(since(at, at + 7_200_000)).toBe("desde el 23 dic a las 22:58");
});

test("nombres seguidos", () => {
  expect([listed(["A"]), listed(["A", "B"]), listed(["A", "B", "C"])]).toEqual(["A", "A y B", "A, B y C"]);
});
