import { expect, test } from "vitest";

import { read } from "@/components/asistente/reading";

import { partsOf, unwrapped } from "./program";

const TABLE = `root = Answer([a, b])
a = Text("Dos (de ocho]. Con \\"comillas\\", ]]> y root = X( dentro.")
b = Table([Column("Cuenta"), Column("Copia")], [["Maestra", true], ["Seguidora 1", null]])`;
const OPEN = "]]>openui:content?thesys=true\n";
const END = "\n]]>openui:end\n";

/** Como llega el programa, y lo que se tiene que leer antes y después. */
const WHOLE: [string, string, string, string][] = [
  ["solo", TABLE, "", ""],
  ["envuelto", OPEN + TABLE + END, "", ""],
  ["frase y bloque", `Aquí tienes:\n\`\`\`openui-lang\n${TABLE}\n\`\`\``, "Aquí tienes:", ""],
  ["bloque sin nombre de lenguaje", `Aquí tienes:\n\n\`\`\`\n${TABLE}\n\`\`\`\n`, "Aquí tienes:", ""],
  ["bloque en la misma línea", `Aquí tienes:\n\`\`\`${TABLE}\`\`\``, "Aquí tienes:", ""],
  ["bloque dentro de lo envuelto", `${OPEN}Aquí tienes:\n\`\`\`openui\n${TABLE}\n\`\`\`${END}`, "Aquí tienes:", ""],
  ["frase y envoltura", `Aquí tienes los datos.\n${OPEN}${TABLE}${END}`, "Aquí tienes los datos.", ""],
  ["envoltura pegada a la frase", `Aquí tienes los datos.${OPEN}${TABLE}${END}`, "Aquí tienes los datos.", ""],
  ["programa en la misma línea", `Aquí tienes: ${TABLE}`, "Aquí tienes:", ""],
  ["texto después", `${TABLE}\n\nEspero que te sirva.\nHasta luego.`, "", "Espero que te sirva.\nHasta luego."],
  ["texto después del bloque", `Mira:\n\`\`\`\n${TABLE}\n\`\`\`\nEspero que te sirva.`, "Mira:", "Espero que te sirva."],
  ["texto después de lo envuelto", `${OPEN}${TABLE}${END}Espero que te sirva.`, "", "Espero que te sirva."],
  ["la raíz al final", `Mira:\n${TABLE.split("\n").toReversed().join("\n")}`, "Mira:", ""],
  ["con comentarios", `// La tabla\n${TABLE.replace("\nb =", " // sin \"cerrar\n\nb =")}`, "", ""],
  ["CRLF", `Mira:\r\n${TABLE.replaceAll("\n", "\r\n")}\r\n`, "Mira:", ""],
  ["repetido tras un corte", `${OPEN}${TABLE.slice(0, 40)}${OPEN}${TABLE}${END}`, "", ""],
];

test("lo dicho antes y después del programa se lee, y el programa se dibuja entero", () => {
  for (const [name, text, before, after] of WHOLE) {
    const answer = read(text);
    expect([answer.before, answer.after, answer.drawn, answer.whole], name).toEqual([before, after, true, true]);
  }
});

const CODE = /root|Answer|Text|Table|Column|\]\]|```|openui|^[ab]\b|[=[\]"/]/m;

test("cortada en cualquier punto, nunca se ve código, y si falta algo se sabe", () => {
  for (const [name, text] of WHOLE) {
    for (let i = 1; i < text.length; i++) {
      const cut = text.slice(0, i);
      const { before, after, drawn, whole, program } = read(cut);
      expect(`${before}\n${after}`, `${name}: ${JSON.stringify(cut.slice(-40))}`).not.toMatch(CODE);
      // Entera, solo si ya estaba todo el programa. Una frase sin nada detrás se da por buena: no hay cómo saberlo.
      if (whole && (drawn || program)) expect(program.replace(/\/\/.*/g, ""), `${name}: ${JSON.stringify(cut.slice(-40))}`).toContain('["Seguidora 1", null]])');
    }
  }
});

test("lo que no es un programa es texto", () => {
  for (const text of ["Resultado = +20,50 USD esta semana.", "Vas bien.\n\nx = 5 operaciones", "Resultado = 20", "SL = entrada, y TP = 3.650,00", "Listo", "La raíz (root) no se toca."]) {
    expect(partsOf(text), text).toEqual({ before: text, program: "", after: "", broken: false });
    expect(read(text)).toMatchObject({ drawn: false, whole: true });
  }
  // Un bloque de otra cosa no se enseña, y se dice.
  expect(read('Mira:\n```json\n{"a": 1}\n```\nFin.')).toMatchObject({ before: "Mira:\n\nFin.", drawn: false, whole: false });
  expect(read("Aquí tienes:\n```openui-lang\n")).toMatchObject({ before: "Aquí tienes:", whole: false });
  expect(read(`Aquí tienes:\n${OPEN}`)).toMatchObject({ before: "Aquí tienes:", whole: false });
});

test("lo último de un texto terminado no se borra", () => {
  for (const text of ["Todo va bien.\ngracias", "Las que faltan:\nninguna", "Usa `SL`", "`SL` y `TP`"]) {
    expect(partsOf(text), text).toEqual({ before: text, program: "", after: "", broken: false });
  }
  expect(read(`${TABLE}\ngracias`)).toMatchObject({ after: "gracias", drawn: true, whole: true });
  expect(read(`Usa \`SL\`:\n${TABLE}\nO \`TP\``)).toMatchObject({ before: "Usa `SL`:", after: "O `TP`", whole: true });
  // Si puede ser un nombre del programa a medias, es que se cortó.
  expect(read('root = Answer([intro, chart])\nintro = Text("Hola")\ncha')).toMatchObject({ after: "", whole: false });
  expect(read('intro = Text("Hola")\nchart = Text("Dos")\nroo')).toMatchObject({ after: "", whole: false });
});

test("los restos de código tras una sentencia no se leen", () => {
  for (const rest of [";", " ;", " # fin", "; # fin", ";\n"]) {
    expect(read(`${TABLE}${rest}`), rest).toMatchObject({ before: "", after: "", drawn: true, whole: true });
    expect(read(`${TABLE}${rest}\nAdiós.`), rest).toMatchObject({ after: "Adiós.", whole: true });
  }
});

test("se quitan las marcas del Gateway, y solo esas", () => {
  expect(unwrapped(`${OPEN}root = 1${END}`)).toBe("root = 1");
  expect(unwrapped(`Hola.${OPEN}root = 1${END}Adiós.`)).toBe("Hola.\nroot = 1\nAdiós.");
  expect(unwrapped("]]> esto se queda\ny esto\n]]>openui:contento")).toBe("]]> esto se queda\ny esto\n]]>openui:contento");
});

test("una respuesta a la que le falta una parte no pasa por entera", () => {
  const good = ['root = Text("Hola")', 'x = Answer([Text("Hola")])', 'root = Answer([Bars(["a", "b"], ["20,5", null])])', 'root = Answer([Table([Column("A")], [])])',
    'root = Answer([DayChart(["2026-12-21"], [Series("a", [null])])])', 'root = Answer([Text("Nada"), DayChart([], [])])', 'root = Answer([DayChart([], [Series("a", [])])])', 'root = Answer([Table([Column("A"), Column("B")], [["x", false], ["y", null]])])'];
  for (const text of good) expect(read(text), text).toMatchObject({ drawn: true, whole: true });
  const partial = [
    'root = Answer([Text("a"), b])', 'root = Answer([Text("a")])\nb = Text("suelto")', 'root = Answer([Text("a"), Bars("a", [1])])', 'root = Answer([Text("a"), Nada()])',
    'root = Answer([Table([Column("A"), Column("B")], [["x"]])])', 'root = Answer([Table([Column("A")], [["x", 1]])])', 'root = Answer([Table([Column("A")], [["x"], null])])',
    'root = Answer([Table([Column("A")], [[{a: 1}]])])', 'root = Answer([Bars(["a", "b"], [1])])', 'root = Answer([Bars(["a"], [1, 2])])',
    'root = Answer([DayChart(["2026-12-21", "2026-12-22"], [Series("a", [1])])])', 'root = Answer([Text("a"), Series("a", [1])])',
  ];
  for (const text of partial) expect(read(text), text).toMatchObject({ drawn: true, whole: false });
  for (const text of ["root = Nada(", "root = Answer([])", 'root = Column("x")', "root = 5", 'root = Answer([a])']) expect(read(text), text).toMatchObject({ drawn: false, whole: false });
});
