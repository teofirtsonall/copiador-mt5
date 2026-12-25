import { createParser, type ElementNode } from "@openuidev/lang-core";

import { type Parts, partsOf } from "@/lib/program";

import { library } from "./library";

const parser = createParser(library.toJSONSchema(), library.root);

const isElement = (value: unknown): value is ElementNode => (value as ElementNode | null)?.type === "element";
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
/** Si no se escribe con un solo dato, la celda saldría vacía. */
const plain = (value: unknown): boolean => value === null || ["string", "boolean"].includes(typeof value) || Number.isFinite(value);
const fits = (list: unknown, size: number): boolean => Array.isArray(list) && list.length === size && list.every(plain);

/** Se ve algo de ella. */
function shows({ typeName, props }: ElementNode): boolean {
  if (typeName === "Answer") return listOf(props.children).some((child) => isElement(child) && shows(child));
  if (typeName === "Text") return props.text !== "";
  return typeName === "DayChart" ? listOf(props.days).length > 0 : typeName !== "Column" && typeName !== "Series";
}

/** Tiene todo lo que dice tener: el intérprete no compara las celdas con las columnas, ni los valores con los nombres. */
function full({ typeName, props, hasDynamicProps }: ElementNode): boolean {
  if (typeName === "Answer") return listOf(props.children).every((child) => isElement(child) && shows(child) && full(child));
  if (hasDynamicProps) return true; // se calcula al dibujar
  if (typeName === "Table") return listOf(props.columns).every(isElement) && listOf(props.rows).every((row) => fits(row, listOf(props.columns).length));
  if (typeName === "Bars") return fits(props.values, listOf(props.labels).length);
  if (typeName === "DayChart") return listOf(props.series).every((s) => isElement(s) && fits(s.props.values, listOf(props.days).length));
  return true;
}

export type Reading = Parts & {
  /** El programa dibuja algo. */
  drawn: boolean;
  /** No le falta nada, hasta donde se puede saber. */
  whole: boolean;
};

/** Lo que se puede enseñar de una respuesta. */
export function read(content: string): Reading {
  const parts = partsOf(content);
  if (!parts.program) return { ...parts, drawn: false, whole: !parts.broken };
  const { root, meta } = parser.parse(parts.program);
  const drawn = root !== null && shows(root);
  // Sin `root` se dibuja la primera respuesta que haya: no falta nada.
  const right = !meta.incomplete && !meta.unresolved.length && !meta.orphaned.length && meta.errors.every((e) => e.code === "no-root");
  return { ...parts, drawn, whole: drawn && right && full(root) && !parts.broken };
}
