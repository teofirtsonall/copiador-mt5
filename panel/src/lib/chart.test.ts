import { expect, test } from "vitest";

import type { Candle } from "@/lib/types";

import { operation } from "../../test/history";
import { candles, position } from "../../test/scenes";
import { markPlace, scale, ticks, timeLabels, trails } from "./chart";
import { hour } from "./format";

const flat = (lo: number, hi: number): Candle => [0, lo, hi, lo, hi];

test("la escala incluye los niveles que caben en 4 veces el rango de las velas", () => {
  const near = scale([flat(100, 110)], [95, 130])!;
  expect(near.lo).toBeLessThan(95);
  expect(near.hi).toBeGreaterThan(130);
  const far = scale([flat(100, 110)], [141, 90])!; // 141 no cabe; 90, sí
  expect([far.lo < 90, far.hi < 141, far.hi > 110]).toEqual([true, true, true]);
  // Una sola vela sin movimiento, solo niveles o nada.
  const still = scale([flat(5, 5)], [])!;
  expect(still.hi).toBeGreaterThan(still.lo);
  expect(scale([], [90, 100])!.lo).toBeLessThan(90);
  expect(scale([], [])).toBeNull();
});

test("marcas de precio redondas, sin repetir y nunca más finas que el símbolo", () => {
  expect(ticks({ lo: 3630, hi: 3663 }, 2)).toEqual([3635, 3640, 3645, 3650, 3655, 3660]);
  expect(ticks({ lo: 1.08001, hi: 1.08019 }, 5).length).toBeGreaterThan(2);
  expect(ticks({ lo: 5, hi: 5.015 }, 2)).toEqual([5.01]);
});

test("una hora cada 15 minutos, también con huecos, sin montarse", () => {
  const start = new Date(2026, 11, 24, 9, 52).getTime();
  const at = (minutes: number): Candle => [start + minutes * 60_000, 1, 1, 1, 1];
  const list = Array.from({ length: 70 }, (_, i) => at(i));
  expect(timeLabels(list, 78).map((l) => [l.index, hour(l.at)])).toEqual([
    [8, "10:00"], [23, "10:15"], [38, "10:30"], [53, "10:45"], [68, "11:00"],
  ]);
  // Sin la vela de las 10:00 vale la siguiente. Tras un corte, la marca que quedaría encima se quita.
  const holes = [...list.slice(0, 8), ...list.slice(9, 15), at(300), at(301)];
  expect(timeLabels(holes, 78).map((l) => hour(l.at))).toEqual(["10:01"]);
});

test("la marca va en la vela en que se abrió, y solo si está en la gráfica", () => {
  const list = candles(3649.5);
  const place = (opened_at: number | null) => markPlace(list, position({ opened_at }));
  expect(place(list[50][0] + 30_000)).toBe(50);
  expect(place(list[69][0] + 500)).toBe(69);
  expect(place(list[69][0] + 40_000_000)).toBe(69); // vela aún sin llegar
  expect(place(list[0][0] - 1)).toBeNull();
  expect(place(null)).toBeNull();
  expect(markPlace([], position({}))).toBeNull();
});

test("una cerrada va de la vela en que se abrió a la vela en que se cerró", () => {
  const list = candles(3649.5);
  const at = (minute: number) => list[0][0] + minute * 60_000 + 20_000;
  const op = (position: string, opened_at: number, closed_at: number | null, copied?: string) =>
    operation({ position, opened_at, closed_at, profits: [9.2, 9.2, 4.6], price: 3640, close_price: 3650, copied });
  const seen = (ops: ReturnType<typeof op>[], master = "1001", symbol = "GOLD") => trails(list, ops, master, symbol);
  expect(seen([op("a", at(5), at(20)), op("b", at(8), at(30), "SlaveNotFree")])).toMatchObject([
    { id: "b", from: 8, to: 30, copied: false }, { id: "a", from: 5, to: 20, copied: true, price: 3640, enters: 3640, close_price: 3650, profit: 9.2 },
  ]);
  // Abierta media hora antes de la primera vela y cerrada media hora después: entra a mitad de camino.
  const [cut] = seen([op("c", list[0][0] - 1_800_000, list[0][0] + 1_800_000)]);
  expect(cut).toMatchObject({ from: null, enters: 3645, price: 3640, to: 30 });
  // Ni las abiertas, ni las que cerraron antes de la gráfica, ni las de otra maestra u otro símbolo.
  expect(seen([op("d", at(5), null), op("e", at(-60), at(-30))])).toEqual([]);
  expect(seen([op("a", at(5), at(20))], "1000")).toEqual([]);
  expect(seen([op("a", at(5), at(20))], "1001", "EURUSD")).toEqual([]);
  expect(trails([], [op("a", at(5), at(20))], "1001", "GOLD")).toEqual([]);
});
