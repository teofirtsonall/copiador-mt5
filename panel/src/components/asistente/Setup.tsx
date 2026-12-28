import { CHAT_ERRORS } from "@/assistant/errors";

/** Cómo poner la clave. `file`: dónde la busca este panel. */
export function Setup({ code, file }: { code: "missing_key" | "bad_key"; file: string }) {
  return (
    <div className="ban setup" role={code === "bad_key" ? "alert" : undefined}>
      <p><b>{CHAT_ERRORS[code]}</b> {code === "bad_key" ? "Puede estar mal copiada o anulada. Para poner otra:" : "El resto del panel funciona igual. Para ponerla:"}</p>
      <ol>
        <li>Entra en <a href="https://console.thesys.dev/keys/create" target="_blank" rel="noreferrer">console.thesys.dev/keys/create</a> y crea una clave.</li>
        <li>
          Abre con el Bloc de notas el archivo <code>{file}</code> y deja en él esta línea, con tu clave detrás del igual:
          <code className="ln">THESYS_API_KEY=</code>
          Si el archivo no existe, créalo; debe llamarse <code>.env</code>, sin «.txt» al final.
        </li>
        <li>Guárdalo, cierra la ventana negra de <code>Panel.bat</code> y vuelve a abrir el panel.</li>
      </ol>
    </div>
  );
}
