// Lo que manda el modelo es, si todo va bien, un programa en OpenUI Lang. A veces lo acompaña de frases, lo mete en
// un bloque de código o se corta. Aquí se separa lo que se lee de lo que se dibuja: el código no se enseña nunca.

export type Parts = {
  before: string;
  /** Las sentencias, sin nada más. */
  program: string;
  after: string;
  /** Traía código que no se puede leer, o se cortó antes de empezar. */
  broken: boolean;
};

/** Las líneas con que el Gateway envuelve cada respuesta. Si la repite, abre otra vez. */
const OPEN = /\r?\n?\]\]>openui:content(?!\w)(?:\?[^\n]*)?\n?/g;
const END = /\r?\n?\]\]>openui:end(?!\w)(?:\?[^\n]*)?\n?/g;
const MARKS = ["]]>openui:content", "]]>openui:end"];

/** Sin la marca que haya quedado a medias al final. */
function whole(text: string): string {
  const cut = text.lastIndexOf("]]>");
  return cut >= 0 && MARKS.some((mark) => mark.startsWith(text.slice(cut))) ? text.slice(0, cut) : text;
}

/** Lo que puede quedar en la línea al acabar una sentencia. */
const REST = /[ \t]*;?[ \t]*(?:#[^\n]*)?/y;
const COMMENT = /[ \t]*\/\/[^\n]*/y;
/** La apertura puede llevar un lenguaje; `root` no lo es si le sigue un igual. */
const FENCE = /[ \t]*```(?:[ \t]*[\w.+-]+(?![\w.+-]|[ \t]*=))?/y;
const CLOSING = /[ \t]*```/y;
/** `x = Algo(`, `x = [`, `x = {`, y `root =` con lo que sea. */
const STATEMENT = /[ \t]*(?:[$A-Za-z_]\w*[ \t]*=\s*(?=[A-Z@]\w*[ \t]*\(|[[{])|root[ \t]*=(?!=)[ \t]*)/y;
/** `x = 5` también puede ser una frase: solo es código si hay un programa. */
const VALUE = /[ \t]*[$A-Za-z_]\w*[ \t]*=[ \t]*(?:"(?:\\.|[^"\\\n])*"|-?\d+(?:\.\d+)?|[a-z_]\w*)[ \t]*(?=\r?\n|$)/y;
/** Lo que, dentro de una línea, ya no es una frase. */
const INSIDE = /```|(?<![\w$])root[ \t]*=[ \t]*(?:[A-Z]\w*[ \t]*\(|\[)/;
/** Una sentencia que se cortó al empezar. */
const STUMP = /(?:^|(?<=\n))[ \t]*[$A-Za-z_]\w*[ \t]*=[ \t]*(?:"[^\n]*|[A-Z@]\w*)?$|(?<![^\s`])root[ \t]*(?:=[ \t]*\w*)?$|(?:^|(?<=\n))(?:ro|roo|[a-z])[ \t]*$/;
const WORD = /(?<=\n)[ \t]*([a-z_]\w*)[ \t]*$/;

/** Esa última palabra es una sentencia que se cortó, y no texto: falta `root`, o puede ser un nombre usado y sin definir. */
function isStump(word: string, program: string): boolean {
  const names = program.replace(/"(?:\\.|[^"\\])*"/g, "");
  const defined = new Set([...names.matchAll(/^[ \t]*([$\w]+)[ \t]*=/gm)].map((m) => m[1]));
  return !defined.has("root") || (names.match(/[$A-Za-z_]\w*/g) ?? []).some((name) => !defined.has(name) && name.startsWith(word));
}

const at = (pattern: RegExp, text: string, from: number): number => {
  pattern.lastIndex = from;
  return pattern.test(text) ? pattern.lastIndex : -1;
};

/** Dónde acaba la expresión que empieza ahí: al cerrar su último paréntesis. Sin ninguno, con la línea. */
function endOf(text: string, from: number): number {
  let [depth, quote] = [0, ""];
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#" || (c === "/" && text[i + 1] === "/")) {
      const line = text.indexOf("\n", i);
      if (line < 0) break;
      i = line - 1;
    } else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c) && --depth <= 0) return i + 1;
    else if (c === "\n" && !depth) return i;
  }
  return text.length;
}

function scan(text: string): Parts {
  const pieces: { kind: "code" | "value" | "text"; text: string }[] = [];
  let [fenced, fences, broken] = [false, false, false];
  for (let i = 0; i < text.length;) {
    const start = i;
    if ((i = at(fenced ? CLOSING : FENCE, text, start)) >= 0) {
      fenced = !fenced;
      fences = true;
    } else if ((i = at(COMMENT, text, start)) >= 0) {
      continue;
    } else if ((i = at(STATEMENT, text, start)) >= 0) {
      i = endOf(text, i);
      pieces.push({ kind: "code", text: text.slice(start, i).trim() });
      i = at(REST, text, i);
    } else if ((i = at(VALUE, text, start)) >= 0) {
      pieces.push({ kind: "value", text: text.slice(start, i) });
    } else {
      const line = text.indexOf("\n", start);
      i = line < 0 ? text.length : line + 1;
      const inside = INSIDE.exec(text.slice(start, i));
      if (inside?.index) i = start + inside.index;
      const said = text.slice(start, i);
      if (!fenced) pieces.push({ kind: "text", text: said });
      else if (said.trim() && !said.trimStart().startsWith("#")) broken = true; // un bloque de otra cosa
    }
  }
  const real = pieces.some((p) => p.kind === "code");
  const first = pieces.findIndex((p) => p.kind === "code" || (real && p.kind === "value"));
  const isText = (p: { kind: string }) => p.kind === "text" || (!real && p.kind === "value");
  const join = (list: typeof pieces) => list.filter(isText).map((p) => p.text).join("");
  let [before, after] = [join(real ? pieces.slice(0, first) : pieces), real ? join(pieces.slice(first)) : ""];
  const program = pieces.filter((p) => !isText(p)).map((p) => p.text.trim()).join("\n");
  // Solo lo último puede estar a medias.
  const tail = real ? after : before;
  const kept = tail.replace(STUMP, "").replace(WORD, (all, word: string) => (real && isStump(word, program) ? "" : all));
  if (kept !== tail) broken = true;
  if (real) after = kept;
  else before = kept;
  return { before: clean(before, /`$/), program, after: clean(after, /^`/), broken: broken || (fences && !real) };
}

/** Sin las comillas de código que rodeaban al programa, ni el principio de una marca o de un comentario. `edge`: la que da al programa, si está suelta. */
const clean = (text: string, edge: RegExp): string => {
  const bare = text.trim().replace(/^``+|``+$/g, "");
  const said = (bare.split("`").length % 2 ? bare : bare.replace(edge, "")).replace(/(?:^|\s)\/$/, "");
  return (said.includes("[") ? said : said.replace(/\]{1,2}$/, "")).trim();
};

const lines = (...texts: string[]): string => texts.filter(Boolean).join("\n");

/** De los intentos repetidos vale el último; de los demás, solo lo que decían. */
function attempts(text: string): { said: string; last: string } {
  const sections = whole(text).split(OPEN);
  return { said: lines(...sections.slice(0, -1).map(scan).flatMap((p) => [p.before, p.after])), last: sections.at(-1)! };
}

export function partsOf(text: string): Parts {
  const { said, last } = attempts(text);
  const parts = scan(last.replace(END, "\n"));
  const unfinished = !parts.program && last !== whole(text) && last.search(END) < 0;
  return { ...parts, before: lines(said, parts.before), broken: parts.broken || unfinished };
}

/** Lo que se le devuelve al modelo de lo que dijo: sin las marcas del Gateway ni los intentos que se cortaron. */
export function unwrapped(text: string): string {
  const { said, last } = attempts(text);
  return lines(said, last.replace(END, "\n").trim());
}
