import { expect, test } from "vitest";

import { amountOf, amountText, cellText, knownOps, linksOf, minus, numberOf, turnsOf } from "./answer";

const NOW = new Date(2026, 11, 24, 11, 1);

test("el guion de un importe pasa a signo menos, y el de fechas, periodos y textos se queda", () => {
  const changed = [
    ["Perdió -6,40 USD", "Perdió −6,40 USD"], ["-6,40", "−6,40"], ["(-1.234,50)", "(−1.234,50)"], ["Seguidora 1: -3,20 y -0,5", "Seguidora 1: −3,20 y −0,5"],
    ["Seguidora 1 -6,40", "Seguidora 1 −6,40"], ["un -12 %", "un −12 %"], ["-20 USD", "−20 USD"], ["**-6,40**", "**−6,40**"],
    ["Perdió -6.40.", "Perdió −6.40."], ["unas -3 operaciones", "unas −3 operaciones"], ["-6 pips", "−6 pips"], ["GOLD: -1.234 USD", "GOLD: −1.234 USD"], ["entre -3 y 5 USD", "entre −3 y 5 USD"],
  ];
  for (const [before, after] of changed) expect(minus(before)).toBe(after);
  const kept = [
    "2026-12-24", "24-12-2026", "del 21-12 al 24-12", "2026-12-22 15:20", "SL-TP", "GOLD-5,00", "3.640,00-3.650,00", "3.640,00 -3.650,00", "- 5 operaciones", "Seguidora-1", "−6,40", "–", "10:00-11:30", "la 3 -la última-",
    "entre 10 -20 USD", "del 21 -24 de diciembre", "10.50 -20.50", "el 22.12.2026 -24.12.2026", "lunes -24.12.2026 fue", "10:00 -11:30 horas", "Cuenta-3 operaciones", "MT5-6 pips",
  ];
  for (const text of kept) expect(minus(text), text).toBe(text);
});

test("cada celda, con el formato del panel", () => {
  expect([-6.4, 14.16, 0, "-6.40", "+1.234,50", "-6,40 USD", "Abierta", null].map((v) => cellText(v, "money", NOW))).toEqual(
    ["−6,40", "+14,16", "0,00", "−6,40", "+1.234,50", "−6,40 USD", "Abierta", "Sin dato"]);
  expect(cellText(3644.02, "price", NOW)).toBe("3.644,02");
  // Un saldo no es una ganancia: va sin signo.
  expect([1022.1, 0, -12.5, null].map((v) => cellText(v, "balance", NOW))).toEqual(["1.022,10", "0,00", "−12,50", "Sin dato"]);
  expect(cellText(1.08512, "price", NOW)).toBe("1,08512");
  expect(cellText(0.01, "price", NOW)).toBe("0,01");
  expect([8, "8", null].map((v) => cellText(v, "count", NOW))).toEqual(["8", "8", "Sin dato"]);
  expect([0.33, "0,33 s"].map((v) => cellText(v, "seconds", NOW))).toEqual(["0,33 s", "0,33 s"]);
  expect(["Compra de GOLD", null, 3, "2026-12-22 15:20", "2026-12-24", "2026-12-24 09:05", "2026-13-40", "Seguidora-1", "-6,40"].map((v) => cellText(v, "text", NOW))).toEqual(
    ["Compra de GOLD", "–", "3", "Mar 22, 15:20", "Hoy", "Hoy, 09:05", "2026-13-40", "Seguidora-1", "−6,40"]);
  expect(amountText(null, "money")).toBe("Sin dato");
  // Escritos en español, con la misma regla que el SL y el TP: «3.644» son miles.
  expect(["-1.234", "3.644", "20,5", "0.250", "-1.234.567", ""].map((v) => cellText(v, "money", NOW))).toEqual(["−1.234,00", "+3.644,00", "+20,50", "+0,25", "−1.234.567,00", ""]);
  // Lo que no es ni texto ni número no rompe nada. Una celda que falta queda vacía: «Sin dato» es otra cosa.
  for (const kind of ["text", "money", "count"] as const) expect([true, false, undefined, { a: 1 }, [1], NaN].map((v) => cellText(v, kind, NOW))).toEqual(["Sí", "No", "", "", "", ""]);
  expect(cellText(3, "otra" as "count", NOW)).toBe("3");
});

test("un precio escrito con un punto y tres cifras se lee como los demás de su columna, o se deja como está", () => {
  const price = (value: unknown, others: unknown[] = []) => cellText(value, "price", NOW, [value, ...others]);
  // Pueden ser 1085 o 1,085, y no hay con qué saberlo.
  expect([price("1.085"), price("3.644"), price("1.085", [null, "Abierta", "1.090"])]).toEqual(["1.085", "3.644", "1.085"]);
  expect([price("1.085", [1.0851]), price("1.085", ["1,0851", 1.1]), price("1.085", ["1.08512"])]).toEqual(["1,085", "1,085", "1,085"]);
  expect([price("3.644", [3651.1]), price("3.644", ["3.651,10"])]).toEqual(["3.644,00", "3.644,00"]);
  // Con otros símbolos en la columna, o lejos de los dos, tampoco se sabe.
  expect([price("1.085", [1.0851, 3644.02]), price("1.085", [156.3])]).toEqual(["1.085", "1.085"]);
  // Lo que solo puede leerse de una forma no necesita a los demás.
  expect([price("0.250"), price("1.08512"), price("1.234.567"), price("3.644,02"), price(1.085)]).toEqual(["0,25", "1,08512", "1.234.567,00", "3.644,02", "1,085"]);
  expect(cellText("1.085", "seconds", NOW)).toBe("1.085");
  expect(amountOf("1.085", "price", [1.1])).toBe(1.085);
  expect(amountOf("1.085", "price")).toBeNull();
});

const op = (ref: string | undefined, abierta: string) => ({ ...(ref ? { ref } : {}), abierta, simbolo: "GOLD", sentido: "compra", cuentas: [] });
const call = (id: string, name: string) => ({ id: `m${id}`, role: "assistant" as const, content: "", toolCalls: [{ id, type: "function" as const, function: { name, arguments: "{}" } }] });
const result = (id: string, output: unknown) => ({ id: `r${id}`, role: "tool" as const, toolCallId: id, content: JSON.stringify(output) });
const user = (id: string, content: string) => ({ id, role: "user" as const, content });
const said = (id: string, content: string) => ({ id, role: "assistant" as const, content });

test("cada pregunta, con sus consultas y su respuesta: lo dicho antes de consultar no es la respuesta", () => {
  const turns = turnsOf([
    user("u1", "Hola"), { ...call("c1", "operaciones"), content: "Voy a mirarlo" }, result("c1", { operaciones: [op("bcdfgh", "2026-12-22 15:20")] }), said("a1", "root = 1"),
    user("u2", "¿Y hoy?"), call("c2", "resultados"), user("u3", "Otra"), call("c3", "operaciones"), { ...result("c3", {}), content: "mal" },
  ]);
  expect(turns.map(({ id, question, content, queries }) => [id, question, content, queries.map((q) => q.name)])).toEqual([
    ["u1", "Hola", "root = 1", ["operaciones"]], ["u2", "¿Y hoy?", "", []], ["u3", "Otra", "", ["operaciones"]],
  ]);
  expect([...knownOps(turns).keys()]).toEqual(["bcdfgh"]);
});

test("los números de una gráfica, aunque lleguen escritos", () => {
  expect([20.5, "20,5", "-1.234", "−3", null, undefined, true, "Abierta", {}, Infinity].map(numberOf)).toEqual([20.5, 20.5, -1234, -3, null, null, null, null, null, null]);
});

test("los enlaces salen de lo consultado, no de lo que escriba el modelo", () => {
  const turn = (content: string, ops: object[], name = "operaciones") => turnsOf([user("u", "¿?"), call("c", name), result("c", { operaciones: ops }), said("a", content)])[0];
  const see = (content: string, ops: object[], name?: string) => {
    const one = turn(content, ops, name);
    return linksOf(one, knownOps([one]), NOW);
  };
  const [tuesday, today, noon] = [op("bcdfgh", "2026-12-22 15:20"), op("jkmnpq", "2026-12-24 10:51"), op("rstvwx", "2026-12-22 14:55")];
  const button = (ref: string, text: string) => ({ href: `/historial?ver=${ref}`, text });
  // Las que cita, en su orden; una inventada no lleva a ninguna parte.
  expect(see('Table([], [], ["jkmnpq", "bcdfgh", "zzzzzz"])', [tuesday, today])).toEqual({
    inRows: false, links: [button("jkmnpq", "Ver la de hoy en Historial"), button("bcdfgh", "Ver la del martes en Historial")],
  });
  // Dos del mismo día se distinguen por la hora; de hace una semana o más, por la fecha.
  expect(see('["bcdfgh", "rstvwx"]', [tuesday, noon]).links.map((l) => l.text)).toEqual(["Ver la del martes, 15:20, en Historial", "Ver la del martes, 14:55, en Historial"]);
  expect(see('["bcdfgh"]', [op("bcdfgh", "2026-12-17 10:00")]).links[0].text).toBe("Ver la del 17 de diciembre en Historial");
  // Sin citar ninguna: si eran pocas, esas; si no, la pantalla entera.
  expect(see("root = Text()", [tuesday]).links).toEqual([button("bcdfgh", "Ver la del martes en Historial")]);
  const many = [tuesday, today, noon, op("bbbbbb", "2026-12-21 10:04")];
  expect(see("root = Text()", many)).toEqual({ inRows: false, links: [{ href: "/historial", text: "Abrir Historial" }] });
  // Con más de tres, cada fila lleva el suyo.
  expect(see('["bcdfgh", "jkmnpq", "rstvwx", "bbbbbb"]', many)).toEqual({ inRows: true, links: [] });
  // Las de hace más de 30 días no llevan referencia: Historial no las enseña.
  expect(see("root = Text()", [op(undefined, "2026-10-01 10:00")]).links).toEqual([]);
  expect(see("root = Text()", [], "resultados").links).toEqual([]);
  // Si manda a Operar sin usar su componente, el botón lo pone la pantalla.
  expect(see('root = Text("Eso se hace en Operar")', [], "resultados").links).toEqual([{ href: "/", text: "Ir a Operar" }]);
  expect(see('ReadOnly("move") Text("En Operar")', [], "resultados").links).toEqual([]);
});
