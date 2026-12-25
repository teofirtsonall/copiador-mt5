import { createParser } from "@openuidev/lang-core";
import { expect, test } from "vitest";

import spec from "@/generated/spec.json";

import { library } from "./library";

const parser = createParser(spec.schema as Parameters<typeof createParser>[0], spec.root);

test("los ejemplos que ve el modelo son válidos, y el archivo generado es el de esta biblioteca", () => {
  const examples = spec.promptOptions.examples.map((text) => text.slice(text.indexOf("root = ")));
  expect(examples.length).toBeGreaterThan(2);
  for (const program of examples) {
    const { root, meta } = parser.parse(program);
    expect([root?.typeName, meta.incomplete, meta.errors, meta.unresolved, meta.orphaned], program).toEqual(["Answer", false, [], [], []]);
  }
  expect(spec.schema).toEqual(JSON.parse(JSON.stringify(library.toJSONSchema())));
});

test("el modelo no tiene con qué poner enlaces, botones ni formularios", () => {
  expect(Object.keys(spec.components).sort()).toEqual(["Answer", "Bars", "Column", "DayChart", "ReadOnly", "Series", "Table", "Text"]);
});
