import { expect, test } from "vitest";

import { amountText, cellText, knownOps, linksOf, minus, turnsOf } from "./answer";

const NOW = new Date(2026, 11, 24, 11, 1);

test("el guion de un importe pasa a signo menos, y el de fechas, periodos y textos se queda", () => {
  const changed = [
    ["Perdió -6,40 USD", "Perdió −6,40 USD"], ["-6,40", "−6,40"], ["(-1.234,50)", "(−1.234,50)"], ["Seguidora 1: -3,20 y -0,5", "Seguidora 1: −3,20 y −0,5"],
    ["Seguidora 1 -6,40", "Seguidora 1 −6,40"], ["un -12 %", "un −12 %"], ["-20 USD", "−20 USD"], ["**-6,40**", "**−6,40**"],
  ];
  for (const [before, after] of changed) expect(minus(before)).toBe(after);
  const kept = [
    "2026-12-24", "24-12-2026", "del 21-12 al 24-12", "2026-12-22 15:20", "SL-TP", "GOLD-5,00", "3.640,00-3.650,00", "3.640,00 -3.650,00", "- 5 operaciones", "Seguidora-1", "−6,40", "–", "10:00-11:30", "la 3 -la última-",
  ];
  for (const text of kept) expect(minus(text), text).toBe(text);
});

test("cada celda, con el formato del panel", () => {
  expect([-6.4, 14.16, 0, "-6.40", "+1.234,50", "-6,40 USD", "Abierta", null].map((v) => cellText(v, "money", NOW))).toEqual(
    ["−6,40", "+14,16", "0,00", "−6,40", "+1.234,50", "−6,40 USD", "Abierta", "Sin dato"]);
  expect(cellText(3644.02, "price", NOW)).toBe("3.644,02");
  expect(cellText(1.08512, "price", NOW)).toBe("1,08512");
  expect(cellText(0.01, "price", NOW)).toBe("0,01");
  expect([8, "8", null].map((v) => cellText(v, "count", NOW))).toEqual(["8", "8", "Sin dato"]);
  expect([0.33, "0,33 s"].map((v) => cellText(v, "seconds", NOW))).toEqual(["0,33 s", "0,33 s"]);
  expect(["Compra de GOLD", null, 3, "2026-12-22 15:20", "2026-12-24", "2026-12-24 09:05", "2026-13-40", "Seguidora-1", "-6,40"].map((v) => cellText(v, "text", NOW))).toEqual(
    ["Compra de GOLD", "–", "3", "Mar 22, 15:20", "Hoy", "Hoy, 09:05", "2026-13-40", "Seguidora-1", "−6,40"]);
  expect(amountText(null, "money")).toBe("Sin dato");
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

test("las líneas con que el Gateway envuelve cada respuesta no son parte de ella", () => {
  const content = (text: string) => turnsOf([user("u", "Hola"), said("a", text)])[0].content;
  expect(content(']]>openui:content?thesys=true\nroot = Text("a ]]> b")\n]]>openui:end\n')).toBe('root = Text("a ]]> b")');
  // También mientras llegan.
  for (const text of ["]]>openui:con", "]]>openui:content?thesys=true\n", ""]) expect(content(text)).toBe("");
  expect(content("Vas bien.")).toBe("Vas bien.");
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
