"use client";

import type { PromptOptions } from "@openuidev/lang-core";
import { createLibrary, defineComponent } from "@openuidev/react-lang";
import { z } from "zod";

import type { Kind } from "@/lib/answer";

import { ASKED, Bars, DayChart, listOf, NoDays, Prose, ReadOnly, Table } from "./pieces";

// Las piezas con las que el modelo compone su respuesta: las del boceto y ninguna más. No hay enlaces, botones ni
// formularios, así que nada de lo que escriba puede parecer que actúa. Al cambiarlas, `npm run generate`.

const amount = z.enum(["money", "balance", "price", "count", "seconds"]);
const values = z.array(z.number().nullable());

type ColumnProps = { title: string; kind?: Kind };
type SeriesProps = { name?: string; values?: unknown };
/** Mientras llega, o si está mal, una pieza puede faltar: deja su hueco, para que las demás no cambien de sitio. */
const propsOf = <T,>(piece: unknown): T => ((piece as { props?: T } | null)?.props ?? {}) as T;

const text = defineComponent({
  name: "Text",
  description: "Un párrafo corto. Admite **negrita**, y nada más de Markdown. Los días, escritos como «el martes 22»; nunca una ref.",
  props: z.object({ text: z.string() }),
  component: ({ props }) => <Prose text={props.text} />,
});

const column = defineComponent({
  name: "Column",
  description: "Una columna de Table. kind dice cómo se escriben sus números: money, un resultado en USD, con signo y color; balance, un saldo en USD, que no es ganancia; price, un precio; count, una cantidad o unos lotes; seconds, segundos. Sin kind es texto.",
  props: z.object({ title: z.string(), kind: z.enum(["text", ...amount.options]).optional() }),
  component: () => null,
});

const table = defineComponent({
  name: "Table",
  description: "Una tabla. Una lista por fila, con una celda por columna: los números sin formato (-6.4, no \"-6,40\"), los días y las horas como los da la consulta (\"2026-12-22 15:20\") true o false para sí o no, y null si no hay dato. Ninguna fila puede tener más ni menos celdas que columnas. Si las filas son operaciones, refs lleva la ref de cada una, en el mismo orden: con ella la pantalla pone el enlace a Historial.",
  props: z.object({
    columns: z.array(column.ref),
    rows: z.array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))),
    refs: z.array(z.string().nullable()).optional(),
  }),
  component: ({ props }) => <Table columns={listOf(props.columns).map(propsOf<ColumnProps>)} rows={listOf(props.rows)} refs={props.refs} />,
});

const bars = defineComponent({
  name: "Bars",
  description: "Barras horizontales para comparar unas pocas cosas, como lo que lleva cada cuenta. labels, los nombres tal como los da la consulta; values, un número sin formato por nombre, o null si no hay dato. kind, money si no se dice otra cosa.",
  props: z.object({ labels: z.array(z.string()), values, kind: amount.optional() }),
  component: ({ props }) => <Bars labels={listOf(props.labels)} values={listOf(props.values)} kind={props.kind} />,
});

const series = defineComponent({
  name: "Series",
  description: "Una serie de DayChart: el nombre de la cuenta, o «Total», y su resultado en USD cada día, en el mismo orden que days; null si no hay dato.",
  props: z.object({ name: z.string(), values }),
  component: () => null,
});

const dayChart = defineComponent({
  name: "DayChart",
  description: "Resultados día a día, en USD. days, los días como los da la consulta (\"2026-12-22\"). Como mucho tres series.",
  props: z.object({ days: z.array(z.string()), series: z.array(series.ref) }),
  component: ({ props }) => (listOf(props.days).length ? <DayChart days={props.days} series={listOf(props.series).map(propsOf<SeriesProps>).map((s) => ({ name: s.name ?? "", values: listOf(s.values) }))} /> : <NoDays />),
});

const readOnly = defineComponent({
  name: "ReadOnly",
  description: "Cuando te piden hacer o cambiar algo. Dice que solo consultas y dónde se hace, con su enlace: no lo repitas en un Text. asked, lo que han pedido: breakeven (llevar el SL a la entrada), move (mover el SL o el TP), close, pause (pausar o reanudar), lots, symbols, open (abrir una operación) u other.",
  props: z.object({ asked: z.enum(ASKED) }),
  component: ({ props }) => <ReadOnly asked={props.asked} />,
});

const answer = defineComponent({
  name: "Answer",
  description: "La respuesta entera, de arriba abajo. Primero, un Text que conteste a la pregunta.",
  props: z.object({ children: z.array(z.union([text.ref, table.ref, bars.ref, dayChart.ref, readOnly.ref])) }),
  component: ({ props, renderNode }) => <div className="out">{renderNode(props.children)}</div>,
});

export const library = createLibrary({ id: "copiador", root: "Answer", components: [answer, text, table, column, bars, dayChart, series, readOnly] });

export const promptOptions: PromptOptions = {
  examples: [
    `«¿Cómo va cada cuenta esta semana?», tras consultar resultados:

root = Answer([intro, chart])
intro = Text("La maestra gana y la Seguidora 1 pierde, contando solo operaciones cerradas. Queda 1 abierta, que no suma.")
chart = Bars(["Maestra", "Seguidora 1"], [7.12, -3.4])`,
    `«¿Qué operaciones no se copiaron?», tras consultar operaciones con copiadas: false:

root = Answer([intro, list])
intro = Text("Dos. En ninguna había sitio: cada seguidora ya tenía otra abierta, no respondía o no podía operar.")
list = Table([Column("Operación"), Column("Cuándo"), Column("Resultado en la maestra", "money")], [["Venta de GOLD", "2026-03-12 16:08", "Abierta"], ["Compra de GOLD", "2026-03-10 09:31", -2.7]], ["hkwzpt", "bnxrgd"])`,
    `«¿Y día a día?»:

root = Answer([intro, chart])
intro = Text("El mejor día fue el martes 10.")
chart = DayChart(["2026-03-09", "2026-03-10"], [Series("Maestra", [-1.1, 5.3]), Series("Seguidora 1", [null, 2.65])])`,
    `«Cierra la operación», sin consultar nada:

root = Answer([no])
no = ReadOnly("close")`,
  ],
};
