import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // Next lo resuelve por su cuenta; aquí todo es servidor.
      "server-only": "next/dist/compiled/server-only/empty.js",
    },
  },
  test: { include: ["src/**/*.test.ts", "src/**/*.test.tsx"], passWithNoTests: true },
});
