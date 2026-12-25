"use client";

import { useThread, useThreadList } from "@openuidev/react-headless";
import { Renderer } from "@openuidev/react-lang";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { CHAT_ERRORS, COORDINATOR_DOWN, errorNamed } from "@/assistant/errors";
import { useLive } from "@/components/useLive";
import { knownOps, linksOf, type Turn, turnsOf } from "@/lib/answer";
import type { Account } from "@/lib/types";

import { library } from "./library";
import { AnswerContext, Go, Prose } from "./pieces";
import { read } from "./reading";
import { Setup } from "./Setup";

const QUESTIONS = ["¿Qué operaciones no se copiaron esta semana y por qué?", "¿Cómo va cada cuenta esta semana?", "¿Cuánto tardan en abrirse las copias?", "Mueve el SL a la entrada"];
const NOBODY: Account[] = [];

/** Si hay clave, y dónde se pone. */
type Key = { ready: boolean; file: string };

export function Chat() {
  const { state, now, connection } = useLive();
  const { messages, isRunning, threadError, processMessage, cancelMessage } = useThread();
  const { switchToNewThread } = useThreadList();
  const [key, setKey] = useState<Key | null>(null);
  const [draft, setDraft] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const log = useRef<HTMLDivElement>(null);
  /** Falso si se ha subido a leer algo: lo que llegue no mueve la conversación. */
  const follows = useRef(true);

  // Otra vez al volver la conexión: puede ser que el panel se haya reiniciado con la clave puesta.
  useEffect(() => {
    const abort = new AbortController();
    fetch("/api/chat", { signal: abort.signal }).then((r) => r.json()).then(setKey).catch(() => {});
    return () => abort.abort();
  }, [connection.status]);

  const turns = useMemo(() => turnsOf(messages), [messages]);
  const known = useMemo(() => knownOps(turns), [turns]);
  const locked = key?.ready === false;
  const code = threadError && errorNamed(threadError.message);

  useLayoutEffect(() => {
    if (follows.current) log.current!.scrollTop = log.current!.scrollHeight;
  }, [messages, isRunning, code]);

  function ask(text: string): boolean {
    const question = text.trim();
    if (!question || isRunning || locked) return false;
    follows.current = true;
    void processMessage({ role: "user", content: question });
    return true;
  }

  const [opened] = useState(() => Date.now());
  const today = new Date(now || opened); // sin haber conectado nunca, la hora no llega
  const accounts = state?.accounts ?? NOBODY;
  return (
    <main className="cols as">
      <h1 className="sr">Asistente</h1>
      <section className="box list" aria-label="Preguntas">
        <h2>Prueba a preguntar</h2>
        {QUESTIONS.map((q) => <button key={q} className="q" disabled={locked} aria-disabled={isRunning} onClick={() => ask(q)}>{q}</button>)}
        <div className="mu fine">
          <p>Para responder, los datos que hagan falta se envían a Thesys, el servicio de inteligencia artificial.</p>
          <p>Aquí no se guarda la conversación. Thesys puede registrar lo que preguntas: no escribas números de cuenta ni claves.</p>
        </div>
      </section>
      <section className="box chat" aria-label="Conversación">
        <div
          className="log" role="log" aria-busy={isRunning} tabIndex={0} ref={log}
          onScroll={({ currentTarget: e }) => { follows.current = e.scrollHeight - e.clientHeight - e.scrollTop < 40; }}
        >
          {locked && <Setup code="missing_key" file={key.file} />}
          {!locked && !turns.length && <p className="mu hello">Pregunta sobre tus cuentas y tu historial. Solo consulto: no puedo mover, abrir ni cerrar nada.</p>}
          {turns.map((turn, i) => {
            const last = i === turns.length - 1;
            const { inRows, links } = linksOf(turn, known, today);
            return (
              <div key={turn.id} className="turn">
                <div className="me"><span>{turn.question}</span></div>
                <AnswerContext value={{ now: today, accounts, known, inRows }}>
                  <Answer turn={turn} running={last && isRunning} links={links}>
                    {last && code && (code === "bad_key" || code === "missing_key" ? <Setup code={code} file={key?.file ?? "panel\\.env"} /> : (
                      <div className="ban" role="alert">
                        {CHAT_ERRORS[code]}
                        {code === "too_long" && <button onClick={() => { switchToNewThread(); input.current?.focus(); }}>Empezar otra conversación</button>}
                      </div>
                    ))}
                  </Answer>
                </AnswerContext>
              </div>
            );
          })}
        </div>
        <form className="ask" onSubmit={(e) => { e.preventDefault(); if (ask(draft)) setDraft(""); }}>
          <input
            aria-label="Pregunta" placeholder="Pregunta sobre tus cuentas o tu historial" autoComplete="off" disabled={locked} ref={input}
            value={draft} onChange={(e) => setDraft(e.target.value)}
          />
          {/* Es el mismo botón, para que no pierda el foco. Al parar cambia de tipo a medio clic: sin preventDefault mandaría lo escrito mientras. */}
          <button
            type={isRunning ? "button" : "submit"} className={`go ${isRunning ? "stop" : ""}`} disabled={locked}
            onClick={(e) => {
              if (!isRunning) return;
              e.preventDefault();
              cancelMessage();
              input.current?.focus();
            }}
          >
            {isRunning ? "Parar" : "Preguntar"}
          </button>
        </form>
      </section>
    </main>
  );
}

type AnswerProps = {
  turn: Turn;
  running: boolean;
  links: ReturnType<typeof linksOf>["links"];
  /** Por qué no ha podido contestar. */
  children?: React.ReactNode;
};

function Answer({ turn: { content, queries }, running, links, children }: AnswerProps) {
  const { before, program, after, drawn, whole } = useMemo(() => read(content), [content]);
  /** Una pieza ha fallado al dibujarse, y no está. */
  const [failed, setFailed] = useState(false);
  const down = queries.some((q) => (q.output as { error?: string } | null)?.error === COORDINATOR_DOWN);
  // Una frase no se enseña hasta que empieza el programa o acaba la respuesta: podría ser el principio de otra cosa.
  const empty = !drawn && (running ? !(program && before) : !before && !after);
  return (
    <div className="an">
      {down && <p className="ban" role="alert">No hay conexión con el coordinador del copiador, y sin él no se puede consultar nada. Cuando vuelva, pregunta otra vez.</p>}
      {(program || !running) && <Prose text={before} />}
      {program && <Renderer response={program} library={library} isStreaming={running} onError={(errors) => { if (errors.some((e) => e.code === "render-error")) setFailed(true); }} />}
      {!running && <Prose text={after} />}
      {empty && running && <p className="mu">Consultando tu historial…</p>}
      {empty && !running && !children && <p className="mu">{content ? "La respuesta ha llegado mal y no se puede enseñar. Prueba otra vez." : "Se ha quedado sin respuesta."}</p>}
      {!empty && !running && (!whole || failed) && <p className="ban" role="alert">Esta respuesta está incompleta: puede faltar algo. Pregunta otra vez para verla entera.</p>}
      {children}
      {!running && links.length > 0 && <div className="links">{links.map((to) => <Go key={to.href} to={to} />)}</div>}
    </div>
  );
}
