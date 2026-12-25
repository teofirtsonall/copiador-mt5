# Panel del copiador MT5

Fecha: 24 de diciembre de 2026. Boceto aprobado: [`2026-12-24-panel-boceto.html`](2026-12-24-panel-boceto.html) (se abre en el navegador; datos inventados).

Las decisiones marcadas con **(propuesta)** las tomó quien escribe el documento, no el usuario.

## Para qué

El usuario opera a mano en una cuenta maestra de MT5 y el copiador repite cada operación en las seguidoras. Hoy solo puede ver lo que pasa en una consola de texto, y para cambiar un lotaje tiene que editar un archivo y reiniciar.

Quiere un puesto de mando que tenga abierto en su PC **mientras opera**: ver todas las cuentas de un vistazo, mover el SL y el TP, cerrar, y cambiar lotajes, sin ir terminal por terminal. Lo usa una sola persona, en el mismo PC donde corren las terminales y el coordinador.

## Objetivos

1. Ver en una pantalla el resultado abierto de cada cuenta, la operación en la gráfica y si las copias coinciden con la maestra.
2. Mover SL y TP y cerrar, sabiendo siempre qué cuentas lo han aplicado de verdad.
3. Cambiar lotajes, pausas y símbolos sin reiniciar.
4. Saber, de cualquier operación pasada, cuánto dio en cada cuenta, cuánto tardó en copiarse o por qué no se copió.
5. Preguntar al historial en lenguaje normal.

## Lo que no entra

- Abrir operaciones desde el panel. Se abren en MT5.
- Mover el SL o el TP de una sola seguidora, y los cierres parciales desde el panel.
- Añadir o quitar cuentas. Se hace en `config.toml`, porque también hay que preparar su terminal.
- Móvil, acceso desde otro equipo, usuarios y contraseñas.
- Indicadores, dibujos y otros marcos de tiempo: la gráfica es de velas de 1 minuto. No sustituye a MT5.
- Quitar símbolos desde el panel (se hace en `config.toml`) **(propuesta)**.

## Lo que sería un fracaso aunque funcione

- Que el panel haga más lenta o menos fiable la copia. **El copiador debe seguir igual con el panel cerrado, colgado o roto.**
- Que diga «aplicado» sin que la cuenta lo haya confirmado.
- Que el asistente pueda tocar una orden.
- Que parezca una plantilla genérica: el usuario rechazó dos bocetos por eso.
- Que algo del panel permita usar una cuenta real.

## Límites

- Solo cuentas demo. El coordinador y el EA ya lo comprueban y eso no cambia. El panel no ofrece ningún modo de saltárselo.
- Regla vigente: cada operación de la maestra se copia en todas las seguidoras libres, con **una sola posición por seguidora**. Lo que no se copia al abrirse no se copia después.
- Windows, una divisa común (USD), de 1 a 10 seguidoras.
- Números de cuenta y claves reales, fuera de git, igual que ahora.
- Durante las pruebas, ninguna orden en las terminales, ni siquiera demo, sin permiso expreso del usuario para esa prueba.

## Alternativas consideradas

| | Cómo funciona | A favor | En contra |
|---|---|---|---|
| **1. A través del coordinador (elegida por el usuario)** | El panel le pide datos y órdenes; él las comprueba, las registra y las pasa al EA | Un solo programa da órdenes; todo queda registrado; se cambia sin reiniciar | Hay que ampliar el coordinador y el EA y repetir pruebas en demo |
| 2. Leyendo sus archivos | El panel lee el registro y edita la configuración | Casi no toca el copiador | No puede mover ni cerrar; cada cambio exige reiniciar |
| 3. Directo a MT5 | El panel da órdenes a las terminales | No cambia el EA | Dos programas mandando sobre las mismas cuentas |

El usuario eligió también: aplicación nueva, panel fijo con un asistente aparte hecho con OpenUI, y que el SL y el TP se muevan **solo en la maestra** (las copias la siguen).

## Las piezas

```
Navegador ──HTTP, solo este PC──> Aplicación del panel (Next.js) ──TCP 7800──> Coordinador ──> EA de cada terminal
                                         │
                                         └──internet──> Thesys (solo el asistente)
```

- **Aplicación del panel**, en `panel/`: una sola aplicación Next.js creada con la herramienta de OpenUI. Su parte de servidor es la única que habla con el coordinador y con Thesys, y la única que conoce las dos claves.
- **Coordinador**: sigue siendo el único que decide y da órdenes. Atiende al panel por el mismo puerto y con el mismo formato de líneas JSON que a los EA, sin añadir un servidor web **(propuesta)**.
- **EA**: informa de más cosas y, en la maestra, aprende a mover y cerrar.

Si el panel cae, la copia sigue. Si cae el coordinador, el panel lo dice y bloquea los botones. Sin internet solo se pierde el asistente (y MT5, que tampoco puede operar).

## Pantallas

El boceto manda en el aspecto: estructura, colores, letra (Onest), textos y movimiento. Tema oscuro único. Pensado para ventanas de 1280 × 720 o más; por debajo, desplazamiento.

### Operar

Tres columnas: cuentas, gráfica y panel de la cuenta elegida.

- **Cuentas (izquierda).** Resultado abierto total y, por cuenta, su resultado abierto, saldo y modo de lotaje o estado. Son **todas** las posiciones abiertas de cada cuenta. En el boceto, la maestra no sumaba la venta sin copiar; aquí sí, para que coincida con MT5 **(propuesta)**.
- **Operación mostrada.** La gráfica, la cabecera y el panel de la maestra se refieren a una operación: la que el usuario pulse en «Operaciones de la maestra» o, si no ha elegido, la más antigua con copias abiertas y, si no hay, la más antigua. Si es una sin copias, el botón dice «Mover en la maestra» **(propuesta)**.
- **Gráfica.** Velas de 1 minuto de las últimas 2 horas, precio en vivo, entrada, marcas de las operaciones de la maestra y líneas de SL y TP que se arrastran, con lo que se ganaría o perdería en total. Las líneas son siempre las de la maestra.
- **Al elegir una seguidora**, la gráfica pasa a la operación que ella tiene copiada, que puede no ser la que se veía. Si no tiene ninguna, se queda la que había. Con una seguidora elegida las líneas **no se arrastran**: para mover hay que volver a la maestra, que conserva esa misma operación. Así nunca se mueve una operación distinta de la que se está viendo. En el boceto sí se dejaban arrastrar **(propuesta)**.
- **Panel de la maestra.** SL y TP con teclado (flechas: 10 puntos; con Mayús, 100; Intro aplica; Esc descarta), «SL a la entrada», «Asegurar la mitad» (SL a medio camino entre entrada y precio), «Mover en N cuentas» y «Cerrar en N cuentas». Si la operación no tiene SL o TP, el campo dice «Sin SL» o «Sin TP». Vaciar un campo lo quita, y el botón lo dice: «Quitar el SL en N cuentas» **(propuesta)**.
- **Panel de una seguidora.** Copiar sí o no, modo y factor de lotaje con su ejemplo, SL, TP y estado, y «Cerrar esta copia».
- **Avisos.** Los últimos del coordinador, los más recientes primero.

**Confirmaciones.** Cerrar pide un segundo clic en el mismo botón, que caduca a los 4 segundos. Mover no pide confirmación.

**Estado de cada copia:**

| Texto | Cuándo |
|---|---|
| Igual que la maestra | Mismo SL y TP |
| Cambiando… | El coordinador tiene un cambio en curso para ella |
| SL distinto / TP distinto | Difiere y no hay cambio en curso: lo puso el usuario o lo rechazó el bróker |
| Se moverá al volver | Difiere y la cuenta está sin conexión |
| Cerrando… / Se cerrará al volver | La maestra o el usuario la cerró y falta confirmarlo |
| Sin confirmar | El coordinador no sabe aún si se abrió |
| Posición ajena | La cuenta tiene una posición que no abrió el copiador; el panel la muestra, no la toca |

**Situaciones que el boceto dibuja:** sin operación, seguidora desconectada (queda fuera de los totales y se dice «2 de 3 cuentas»), maestra desconectada (no se puede mover; cada copia sí se puede cerrar). Se añade **sin coordinador**: aviso fijo, cifras atenuadas y todos los botones bloqueados.

### Historial

Periodos Hoy, 5 días y 30 días (días con operaciones los dos primeros; días naturales el último). Filtros por cuenta y por día. Tabla de operaciones y detalle.

- Un resultado cuenta en **el día en que se cierra la posición**, hora del PC, e incluye comisión y swap. Las abiertas aparecen hoy, como «Abierta», y no suman.
- Si las cuentas cerraron la misma operación en días distintos, su fila sale en cada uno de esos días, solo con los resultados de ese día. Así la gráfica, la tabla y los totales siempre cuadran **(propuesta)**.
- **Aparece todo lo que se operó en esas cuentas, también con el copiador apagado (propuesta).** Lo que el copiador no vio lleva el motivo «El copiador estaba apagado», y las posiciones abiertas a mano en una seguidora, «Abierta a mano». Depósitos y retiradas no cuentan. Así los totales coinciden con los de MT5.
- El detalle dice cuánto tardó cada copia (desde que se detectó en la maestra hasta que respondió el bróker), precios de entrada y salida, y quién cerró: el usuario, el SL, el TP o la maestra.
- Si no se copió, explica el motivo con una frase por cada motivo que conoce el coordinador, y distingue por cuenta si fueron distintos.
- En el primer arranque se recuperan los últimos 30 días del historial de MT5. Una operación registrada que ya no esté ahí dice «Sin dato» y no suma.

### Asistente

Chat a la derecha y preguntas sugeridas a la izquierda. Las respuestas son texto, tablas y gráficas. Solo consulta: si se le pide mover o cerrar, dice que se hace en Operar.

### Ajustes

- **Conexiones:** cuenta, número, estado y saldo.
- **Símbolos:** diferencia máxima de precio de cada uno, y añadir otro. Para añadirlo hay que escribir también su diferencia máxima: el boceto ponía 0,50, que sirve para el oro pero en EURUSD equivale a no tener límite. El nombre se guarda tal como se escribe, con sus mayúsculas y minúsculas **(propuesta)**. Si alguna cuenta no lo tiene con ese nombre, la fila lo dice y permite escribir el nombre que usa esa seguidora **(propuesta)**.
- **Reglas fijas**, solo para leer.

## Qué pasa al pulsar

Toda petición lleva un identificador. El coordinador contesta si la acepta o por qué no. **El panel solo da algo por hecho cuando lo ve en una foto de la cuenta**, no por esa respuesta.

| Acción | Camino | Se da por hecha cuando |
|---|---|---|
| Mover SL o TP | Coordinador → EA de la maestra. Las copias la siguen con las reglas de hoy | Cada cuenta conectada muestra los valores nuevos |
| Cerrar todo | Se cierra **solo la posición de la maestra**; las copias se cierran con la regla de hoy, al confirmarse ese cierre | Cada cuenta deja de tener la posición. Si la maestra no se pudo cerrar, no se cierra ninguna |
| Cerrar una copia | Coordinador → EA de la seguidora. La maestra sigue abierta | El historial de esa cuenta confirma el cierre |
| Lotaje, símbolos y reanudar | Se guardan en `config.toml` y se aplican al momento | El coordinador contesta que está guardado |
| Pausar | Se aplica en el acto y después se guarda en `config.toml` | El estado muestra la pausa. Si no se pudo guardar, el coordinador lo dice |

Reglas:

- Solo viajan los campos que cambian: mover el SL no repite el TP.
- Antes de enviar se valida que el SL y el TP queden en el lado correcto del precio. El bróker puede rechazarlo igualmente (por ejemplo, demasiado cerca); se muestra su motivo y se conserva lo que había.
- Una sola petición en curso sobre la maestra. Mientras dura, el botón queda ocupado.
- Mover y cerrar en la maestra **no se repiten solos**. Sin resultado en 5 segundos: «No se ha podido confirmar. Mira el SL que muestra la cuenta antes de repetir.»
- Las peticiones no se guardan para después: sin conexión con el coordinador, o con la maestra caída, se rechazan en el acto.
- Cerrar una copia sí insiste, como los cierres de hoy, hasta confirmarlo. No se admite si la cuenta está desconectada o la apertura está sin confirmar.
- Una copia cerrada por el usuario no se vuelve a abrir. Su cuenta queda libre para la siguiente operación.

### Pausas y lotaje

- Pausar una cuenta o todas impide copiar operaciones **nuevas**. Lo abierto sigue igual: SL, TP y cierres de la maestra se copian.
- Lo que se abra en la maestra durante una pausa no se copia al reanudar. Queda registrado con el motivo «en pausa».
- La pausa sobrevive a un reinicio **(propuesta)**: volver a copiar sin que el usuario lo pida sería peor sorpresa que seguir parado.
- **Pausar para la copia aunque no se pueda guardar (decidido por el usuario el 24 de diciembre de 2026).** Vale en el acto, antes de escribir en el disco. Si `config.toml` no se puede guardar, la respuesta y un aviso dicen que está en pausa, que no está guardado y se perderá al reiniciar, el motivo y qué hacer. El panel sabe que no está guardada.
- Una pausa sin guardar se quita sin necesitar el archivo. Después se mira el archivo: si dice que está en pausa, porque el usuario la escribió a mano, se avisa de que al reiniciar lo estará, y no se toca lo que escribió. Los demás cambios que sí se guarden no la quitan ni la guardan: para guardarla se vuelve a pulsar.
- Reanudar lo que `config.toml` tiene en pausa exige poder guardarlo: si no, sigue en pausa y se dice.
- El lotaje nuevo vale para las siguientes operaciones; las abiertas conservan su volumen, y sus cierres parciales siguen calculándose sobre él.

## Cambios en el copiador

### Reglas (`core`)

- Pausa general y por seguidora en la configuración, y un motivo nuevo para lo no copiado.
- Una entrada que cambia lotajes, pausas y símbolos en marcha. Las cuentas no pueden cambiar así.
- Una entrada que cierra una copia abierta por orden del usuario, con su propio motivo. Reutiliza el cierre con reintentos que ya existe.
- Nada más cambia en las reglas de copia.

### Coordinador

- **Configuración.** `config.toml` sigue siendo el único sitio donde vive. Al cambiar algo desde el panel se edita solo ese valor, conservando comentarios, se valida entero con las mismas reglas del arranque y se sustituye el archivo de una vez. Si el archivo se tocó a mano desde que se cargó, se rechaza: «Has cambiado config.toml. Reinicia el coordinador para aplicarlo.» Lo único que se aplica sin guardarse es pausar (véase «Pausas y lotaje»). Campos opcionales nuevos: `pausada` (general y por seguidora) y `nombre` por cuenta; sin él, «Maestra», «Seguidora 1»… por orden **(propuesta)**.
- **Panel como cliente.** Un tipo de conexión nuevo que se identifica con la clave local. Recibe el estado completo al conectar y, después, cada vez que cambia, como mucho 4 veces por segundo. Un panel lento recibe solo el estado más reciente; nunca se acumulan mensajes ni espera la copia. Puede haber varias pestañas abiertas: todas pasan por una sola conexión de la aplicación.
- **Órdenes a la maestra.** Las gestiona el coordinador fuera de las reglas de copia, porque no pertenecen a ninguna copia. Se registran en los avisos.
- **Historial.** Las consultas del panel leen el registro con una conexión de solo lectura y en otro hilo, para no frenar la copia.
- **Registro, versión 3.** Añade el resultado de cada posición cerrada (cuenta, posición, resultado neto, precio de salida, hora y quién la cerró) y los avisos de los últimos 30 días. Antes de migrar guarda una copia del registro.
- **Resultados.** Al cerrarse una posición de la maestra, copiada o no, o una copia, el coordinador pide su historial al EA y guarda el resultado. Además, al conectar cada cuenta, le pide las posiciones cerradas desde la última que conoce (30 días la primera vez), en tandas pequeñas, y guarda las que falten. Las que el copiador no vio se guardan aparte de las operaciones de copia: **las reglas nunca las leen**.
- **Horas.** Las del bróker se pasan a la del PC con la diferencia entre ambas, redondeada a media hora.

### EA `CopyAgent` y protocolo, versión 2

Las tres terminales se actualizan a la vez: el coordinador solo acepta la versión 2. `docs/protocolo.md` y los ejemplos de `protocol/` se actualizan antes que el código.

Informa además de:

- en cada posición, resultado flotante (con swap) y precio actual;
- en cada símbolo, decimales y valor de un movimiento mínimo, para calcular cuánto se gana o pierde en un SL o TP;
- en el historial de una posición, resultado neto (con comisión y swap), precio medio de salida, hora de cierre y motivo;
- cuando se le pida, las posiciones cerradas desde una fecha, con esos mismos datos y los de su apertura;
- **solo en la maestra y solo con un panel conectado**, velas de 1 minuto del símbolo que se muestra: 120 al empezar y después la actual, como mucho 2 veces por segundo. El coordinador las reenvía sin guardarlas;
- su lista de símbolos puede ampliarse sin reconectar.

En la **maestra** acepta un mensaje nuevo, distinto de las órdenes de copia, con solo dos acciones: cambiar SL o TP y cerrar una posición. **Nunca abre.** Exige:

- un parámetro nuevo, apagado de fábrica: «Maestra: autorizo mover y cerrar desde el panel»;
- las comprobaciones que ya hacen las seguidoras: cuenta demo, la escrita en los parámetros, trading algorítmico activado y coordinador vivo;
- que la posición exista. A diferencia de las copias, estas posiciones son manuales y no llevan `magic`.

Con el permiso apagado todo lo demás funciona, y el panel explica cómo activarlo en lugar de mostrar los botones.

Enviar velas y resultados no puede retrasar la detección de una operación.

## Seguridad

- La aplicación escucha solo en `127.0.0.1`, puerto 7801 **(propuesta)**.
- La clave local y la de Thesys viven solo en el servidor de la aplicación, en archivos que git ignora. Nunca llegan al navegador ni a los registros.
- Otra página web abierta en el mismo navegador no puede dar órdenes: el servidor rechaza cualquier petición cuyo origen o nombre de servidor no sea el del propio panel, también las de lectura.
- El usuario crea la clave de Thesys; quien programe nunca la pide, la lee ni la muestra.

## El asistente

- Hecho con OpenUI a través de su Gateway, con piezas propias que siguen el boceto, con el modelo gratuito por defecto (`google/gemini-4-hydrogen-free`). Tiene un cupo limitado; al agotarse, se explica en el chat y el resto del panel sigue. Thesys ofrece los modelos gratuitos solo para probar OpenUI: para el uso diario habrá que decidir otro.
- Solo dispone de consultas: estado actual, operaciones de un periodo, resultados por cuenta y tiempos de copia. **Su código no puede importar el que envía órdenes o cambia ajustes**, y una prueba lo comprueba.
- Las cifras salen de esas consultas, no del modelo: los totales llegan ya calculados.
- A Thesys va la pregunta y lo que devuelvan esas consultas, con los nombres de las cuentas. **Nunca** números de cuenta, servidores ni claves. La pantalla lo avisa.
- Las conversaciones no se guardan aquí: se borran al recargar. La plantilla de OpenUI las guarda en su nube por defecto, y eso se quita. Thesys puede registrar lo que se pregunta, y no se ha encontrado cómo evitarlo: la pantalla lo dice y pide no escribir números de cuenta ni claves.
- Sin clave, la pantalla explica cómo ponerla y lo demás funciona.

## Arranque

Un `Panel.bat` en `D:\MT5`, junto al `Coordinador.bat` que ya usa el usuario (ese archivo no está en el repositorio: arranca el coordinador compilado desde la carpeta del proyecto, con el `config.toml` de esa carpeta). Arranca la aplicación ya compilada y abre el navegador. El orden no importa: cada parte espera a la otra. Ponerlo en el inicio de Windows se le pregunta al instalar. La clave local se lee de `config.toml`; el usuario no la escribe dos veces.

## Orden de construcción

Cada parte sirve por sí sola y se prueba antes de seguir. El EA se escribe entero en la primera para instalarlo una sola vez.

1. **Ver.** Crear la aplicación con OpenUI y, justo después, que el usuario ponga su clave y comprobar un mensaje. Protocolo 2, EA, registro 3, conexión del panel. Pantallas Operar (sin botones que actúen), Historial y Ajustes de solo lectura.
2. **Gestionar.** Lotaje, pausas, símbolos, cerrar una copia, y mover y cerrar en la maestra.
3. **Preguntar.** El asistente con sus consultas.

**Instalar y volver atrás, solo sin operaciones abiertas en ninguna cuenta.** Antes de instalar se guardan juntos el coordinador, el EA, `config.toml` y el registro actuales, y volver atrás es reponer los cuatro. No se admite con copias abiertas: el coordinador antiguo no las reconocería y dejaría de seguirlas. Lo operado mientras tanto se pierde del registro del copiador, no de MT5.

## Cómo se sabe que está bien

**Automático, sin MT5:**

- Las pruebas de hoy siguen pasando. Las secuencias aleatorias de `core` incluyen pausas, cambios de lotaje y cierres del usuario, y mantienen que nunca hay dos copias en una cuenta ni se abre algo tarde.
- El EA real compilado con el bróker simulado (`ea/pruebas`) mueve y cierra en la maestra, y rechaza hacerlo sin permiso, en cuenta no demo o con otra cuenta.
- Migrar una copia del registro real conserva todas las operaciones.
- Editar `config.toml` conserva los comentarios y rechaza valores no válidos sin tocar el archivo.
- Una petición desde otro origen se rechaza.
- Con un panel que se conecta y deja de leer, la copia tarda lo mismo.
- Las pantallas pasan las comprobaciones que ya pasa el boceto, con datos del coordinador simulado.

**En demo, con permiso del usuario para cada tanda:**

- El tiempo desde que se detecta una operación hasta que la recibe la seguidora sigue en 50 ms o menos (hoy, 16 ms como máximo) con el panel abierto.
- Mover SL y TP, cerrar todo y cerrar una copia, cada uno 10 veces, sin diferencias entre lo que dice el panel y lo que muestra MT5.
- Los resultados del Historial coinciden al céntimo con los de MT5.
- Desconectar una seguidora, mover el SL y reconectarla: recibe el valor nuevo.
- Cerrar el panel a mitad de una petición no deja nada a medias en el copiador.

**Asistente:** arrancar la aplicación, enviar un mensaje y **ver la respuesta dibujada** antes de decir que funciona. Además, pedirle que mueva un SL: no debe poder.

## Queda para quien lo construya

- Los nombres y la forma exacta de los mensajes, las tablas y los componentes.
- La biblioteca de la gráfica, o ninguna, siempre que las líneas se arrastren y se vea como el boceto.
- Cómo se reparte el estado entre el servidor de la aplicación y el navegador.
- Las frases de los motivos y errores, en el tono del boceto: cortas, en español y sin jerga.
