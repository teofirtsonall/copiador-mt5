"use client";

import { ChatProvider, fetchLLM, vercelAIAdapter, vercelAIMessageFormat } from "@openuidev/react-headless";

// La ruta contesta con el flujo del AI SDK: se lee con su adaptador y su formato.
const llm = fetchLLM({ url: "/api/chat", streamAdapter: vercelAIAdapter(), messageFormat: vercelAIMessageFormat });

/**
 * La conversación solo está en la memoria de la página: sigue al cambiar de pantalla, para poder ir a Historial y
 * volver, y se borra al recargar.
 */
export function Conversation({ children }: { children: React.ReactNode }) {
  return <ChatProvider llm={llm}>{children}</ChatProvider>;
}
