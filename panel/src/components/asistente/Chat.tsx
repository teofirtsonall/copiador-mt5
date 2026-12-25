"use client";

import { library, ThemeProvider } from "@openuidev/intelligent-ui-library";
import { AgentInterface, fetchLLM, useThemeModePreference, vercelAIAdapter, vercelAIMessageFormat } from "@openuidev/react-ui";

// La ruta contesta con el flujo del AI SDK: se lee con su adaptador y su formato.
const llm = fetchLLM({ url: "/api/chat", streamAdapter: vercelAIAdapter(), messageFormat: vercelAIMessageFormat });

/** Sin `storage`, las conversaciones solo están en la memoria de la página: se borran al recargar. */
export function Chat() {
  const { mode } = useThemeModePreference();
  return (
    <ThemeProvider mode={mode}>
      <AgentInterface llm={llm} componentLibrary={library} theme={{ mode }} agentName="Asistente" logoUrl="/openui-logo.svg" />
    </ThemeProvider>
  );
}
