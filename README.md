# Copiador MT5

Copia cada operación de una cuenta maestra de MetaTrader 5 en todas las cuentas seguidoras. Cada seguidora tiene como máximo una posición: si está ocupada, esa operación no se copia en ella y se avisa.

**Estado:** las reglas, el coordinador y el EA están hechos y probados con un MT5 simulado. En cuentas demo, con una maestra y dos seguidoras, pasó 50 ciclos completos y 12 cierres bruscos del coordinador sin copias duplicadas, perdidas ni sin cerrar. Los cortes de internet, los cierres de terminal y los reinicios del PC se probaron en demo solo con una versión anterior, que copiaba en una sola seguidora.

Esas pruebas son de antes del panel. La versión con panel se probó en las mismas tres cuentas demo el 27-12-2026: véase «Probado en demo».

## Pruebas automáticas

    cargo test

Para probar más secuencias aleatorias: `PROPTEST_CASES=5000 cargo test --release -p copier-core --test random`

## Coordinador

1. Copiar `config.example.toml` como `config.toml` y poner tus cuentas.
2. `cargo run --release`

Comandos en su consola: `estado`, `terminar <operación> <seguidora>` y `salir`. El registro queda en `%LOCALAPPDATA%\copiador-mt5\registro.sqlite`. Los mensajes con el EA están en `docs/protocolo.md`.

## Panel

Una página web, solo en este PC, para ver las cuentas mientras operas. Necesita [Node.js](https://nodejs.org), versión LTS.

La primera vez y después de cada actualización, con el panel cerrado y en la carpeta `panel`:

    set DO_NOT_TRACK=1
    npm install
    npm run build

La primera línea, para el Símbolo del sistema (en PowerShell es `$env:DO_NOT_TRACK=1`), evita que una pieza del asistente envíe datos de la instalación a sus autores.

**Abrirlo:** doble clic en `scripts/Panel.bat`. Se puede copiar a cualquier carpeta, por ejemplo junto al arranque del coordinador; si mueves el proyecto, cambia la ruta que lleva escrita. Abre el navegador en `http://127.0.0.1:7801` y, si el panel ya estaba abierto, solo hace eso. Da igual abrir antes el panel o el coordinador.

**Cerrarlo:** cierra la ventana negra de `Panel.bat`. Cerrar la pestaña del navegador no lo para. La copia sigue igual con el panel abierto o cerrado.

El panel lee el puerto y la clave local de `config.toml`: si los cambias, reinicia el coordinador y el panel. No se puede abrir desde otro equipo ni desde el móvil.

**Al instalarlo por primera vez**, la gráfica se queda en «Esperando las velas…» hasta que el mercado esté abierto y lleguen precios unos segundos: antes no se sabe la diferencia entre la hora del bróker y la del PC. Después queda guardada.

**Probado en demo** (27-12-2026, mercado abierto, 62 operaciones de 0,01 lotes de GOLD con el panel abierto):

- las copias abren, mueven el SL y el TP y cierran igual que la maestra; el copiador tarda como mucho 16 ms, con un límite de 50;
- el resultado de cada copia es igual al céntimo que en MT5;
- mover el SL, mover el TP, cerrar todo y cerrar una sola copia desde el panel: 10 veces cada uno, sin fallos;
- pausar todo o una seguidora, cambiar el lotaje y añadir un símbolo; el coordinador lo recuerda al reiniciar;
- una seguidora con la terminal cerrada recibe el SL nuevo al volver, y un cambio pedido justo al cerrar el panel llega igual a las tres cuentas;
- el asistente da las mismas cifras que el registro y no mueve nada. Solo se le hicieron dos preguntas.

Enseña lo que pasa y permite mover, cerrar, pausar y cambiar ajustes:

- **Operar:** resultado abierto de cada cuenta, la gráfica con el SL y el TP, y si cada copia está igual que la maestra. Con botones para mover el SL y el TP de la maestra, que las copias siguen; cerrarla con todas sus copias, o cerrar una sola copia; para pausar la copia, entera o en una seguidora; y para cambiar el lotaje de cada una. Solo dice que algo está hecho cuando lo enseña la cuenta.
- **Historial:** qué ganó cada cuenta, cuánto tardó cada copia o por qué no se copió. Al principio recupera de MT5 los últimos 30 días.
- **Asistente:** contesta preguntas sobre tus cuentas y su historial, como «¿Qué operaciones no se copiaron esta semana y por qué?». Necesita una clave; véase abajo.
- **Ajustes:** número, conexión y saldo de cada cuenta, los símbolos que se copian y en qué cuenta falta alguno. Ahí se cambia la diferencia máxima de cada símbolo, se añaden otros y se escribe cómo se llaman en cada seguidora.

Pausas, lotajes y símbolos valen para las operaciones siguientes, sin reiniciar nada, y se guardan en `config.toml`. Lo abierto sigue igual: en pausa, las copias abiertas siguen a la maestra, también al cerrar. Lo que abras en pausa no se copia al reanudar. Si no se puede guardar, pausar vale igual hasta que se reinicie el coordinador, y el panel lo avisa.

Quitar un símbolo, o añadir y quitar cuentas, se hace en `config.toml` y reiniciando el coordinador. Si cambias ese archivo a mano con el coordinador en marcha, hasta reiniciarlo el panel no podrá guardar ajustes. Abrir operaciones se hace siempre en MT5.

### El asistente

**Qué hace.** Consulta el estado de las cuentas, las operaciones, los resultados y los tiempos de copia de los días que le pidas, hasta 31 de una vez, y contesta con texto, tablas y gráficas. Las cifras las calcula el panel, no el modelo, pero al redactar se puede equivocar: ante la duda vale lo que diga Historial. Bajo una respuesta puede haber botones para ver esas operaciones en Historial.

**Qué no hace.** Solo consulta: no puede abrir, mover, cerrar, pausar ni cambiar ajustes. Si se lo pides, te dice en qué pantalla se hace.

**La clave.** Usa los modelos de Thesys, un servicio de internet. Sin clave, o sin internet, lo demás funciona igual. Para ponerla:

1. Crea una clave en [console.thesys.dev/keys/create](https://console.thesys.dev/keys/create).
2. En `panel/.env` (créalo si no existe; sin `.txt` al final) escribe una línea con tu clave detrás del igual: `THESYS_API_KEY=`
3. Cierra la ventana negra del panel y vuelve a abrirlo.

Git ignora ese archivo, y la clave no sale del servidor del panel salvo hacia Thesys.

**Qué se envía a Thesys.** La conversación, con lo que escribas tal cual, y lo que contesten las consultas: nombres de las cuentas, si están conectadas, saldos, símbolos, precios, SL, TP, lotes, resultados y horas; por qué no se copió o quién cerró una operación; las pausas y los lotajes; y, por cada operación, una referencia al azar que solo entiende este panel. De las consultas nunca salen números de cuenta, identificadores de posición, servidores ni claves. No los escribas tú: Thesys puede registrar lo que se pregunta, y no hemos encontrado cómo evitarlo. En este PC no se guarda la conversación: se borra al recargar la página.

**El modelo.** Va fijo en el panel y es uno gratuito, con un cupo limitado: al agotarse, el asistente lo dice. Thesys ofrece los [modelos gratuitos](https://www.openui.com/docs/gateway/models) solo para probar OpenUI, no para un uso continuado, y puede retirarlos.

## EA `CopyAgent`

En **cada** terminal, maestra y seguidoras:

1. Copiar `ea/CopyAgent.mq5` y `ea/Json.mqh` a `MQL5/Experts` y compilar `CopyAgent.mq5` en MetaEditor.
2. Herramientas > Opciones > Asesores Expertos: añadir `127.0.0.1` a WebRequest.
3. Ponerlo en un solo gráfico, con su papel, el número de cuenta y la misma clave local que en `config.toml`.
4. En las seguidoras: activar el trading algorítmico y el parámetro que autoriza copiar órdenes.
5. En la maestra, solo si quieres mover y cerrar desde el panel: activar el trading algorítmico y poner en `true` el parámetro «Maestra: autorizo mover y cerrar desde el panel» (`InpManage`), con F7 sobre su gráfico. Sin él se copia igual.

6. **Cuenta real:** está bloqueada hasta que se autoriza en dos sitios, y cada cuenta por separado: `real = true` bajo su `cuenta` en `config.toml`, y el parámetro «Autorizo usar esta cuenta REAL» (`InpReal`) en su terminal. En una seguidora real, el copiador abre y cierra con dinero de verdad.

Si algo falta, el gráfico y la pestaña Expertos dicen qué es. El EA de la maestra nunca abre posiciones.

El EA y el coordinador deben ser de la misma versión: al actualizar uno, compila y pon también el otro en todas las terminales, y después cierra y abre cada terminal. Si no coinciden, el coordinador rechaza la conexión, lo dice en su consola y no se copia nada.

Antes de actualizar, sin operaciones abiertas y con el coordinador parado, guarda `coordinator.exe`, `config.toml`, el registro y los archivos del EA. Al abrir un registro anterior, el coordinador lo convierte y deja una copia en `registro-v2.sqlite`; la versión vieja no puede leer el convertido. Para volver atrás hay que reponerlo todo junto.

Para probarlo sin MT5 (compila el mismo EA con un bróker simulado; necesita Visual Studio y Python):

```
cargo build
python ea/pruebas/probar.py target/debug/coordinator.exe target/ea
```

## Medir la conexión con MT5

1. En la terminal: Herramientas > Opciones > Asesores Expertos, permitir WebRequest y añadir `127.0.0.1`.
2. Copiar `ea/TransportProbe.mq5` a la carpeta `MQL5/Experts` de la terminal y compilarlo en MetaEditor.
3. En esta carpeta: `cargo run --release --bin transport_probe`
4. Arrastrar `TransportProbe` a un gráfico. No necesita permiso para operar.

El programa muestra los tiempos y si el percentil 95 está dentro de 50 ms. Guarda sus datos en `%LOCALAPPDATA%\copiador-mt5`, que debe estar en un SSD.
