# Panel del copiador MT5

Aplicación web local. Solo escucha en `http://127.0.0.1:7801`.

    npm install
    npm run build && npm run start   # uso normal
    npm run dev                      # al programar
    npm test                         # cálculos y servidor
    npm run e2e                      # pantallas, con el Chrome instalado y un coordinador simulado

El puerto y la clave local salen de `../config.toml`. `npm run e2e` compila y arranca el panel con su propia configuración, y falla si el 7801 está ocupado: cierra antes el panel. Con `CAPTURAS=carpeta` guarda además cada pantalla.

Para probar sin tocar el coordinador de verdad, `COPIADOR_CONFIG` da la ruta de otro archivo.

El asistente necesita una clave gratuita de Thesys: `npm run generate:apiKey` la guarda en `.env`, que git ignora.

Para quien programe: antes de tocar el asistente, leer la guía de [OpenUI](https://raw.githubusercontent.com/thesysdev/skills/refs/heads/main/skills/openui/SKILL.md).
