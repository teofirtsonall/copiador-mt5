# Protocolo entre el EA y el coordinador

TCP en `127.0.0.1`, un objeto JSON por línea (máximo 1 MiB), en UTF-8. Los ejemplos de `protocol/` son el contrato: las pruebas de Rust los leen y el EA debe leer los mismos.

- Los identificadores de cuenta, posición y `magic` viajan como texto.
- `taken_at`, `expires_at` y `at` son `GetTickCount64`. `server_time`, `opened_at` y `since` son milisegundos de la hora del bróker.
- Un precio de SL o TP igual a cero significa "sin valor".
- La versión actual es la 2; `hello` y `welcome` la llevan.

## Del EA

| Mensaje | Cuándo |
|---|---|
| `hello` | Lo primero, antes de 5 segundos. La respuesta es `welcome` o `refused` |
| `symbols` | Tras `welcome`, cada minuto y cuando cambien, con los símbolos que pidió `welcome` |
| `snapshot` | Tras `welcome`, ante cada cambio y al menos una vez por segundo. `seq` crece siempre dentro de una conexión |
| `received` | Al recibir una orden, antes de comprobarla |
| `result` | Una vez por orden, al conocer su resultado final |
| `closed` | Tras `closed_since`, con las posiciones cerradas enteras desde esa hora |
| `candles` | Tras `chart`, con las velas de cada símbolo pedido |
| `managed` | Una vez por `manage`, con lo que pasó |

**Fotos.** `valid` es verdadero solo si la terminal está conectada al bróker y el historial se pudo leer. Si un símbolo no existe en el bróker, no aparece en `symbols`. `trade_problem` dice por qué la terminal no puede operar, también en la maestra; vacío si puede. Cada posición lleva su precio actual, `current`, y su resultado abierto, `profit` (`POSITION_PROFIT + POSITION_SWAP`). Cada símbolo lleva `digits`, `tick_size` y `tick_value`.

**`closed`.** Solo posiciones cerradas enteras; `done` indica que no quedan más por mandar. `profit` suma `DEAL_PROFIT + DEAL_SWAP + DEAL_COMMISSION + DEAL_FEE` de todas sus operaciones, también las de entrada. `price` y `close_price` son medias por volumen. `opened_at` y `closed_at` son hora del bróker. `closed_by`: `user` (terminal, móvil o web), `sl`, `tp`, `expert`, `stop_out` u `other`. No se contesta hasta llevar 5 segundos de conexión estable con el bróker: antes, MT5 puede dar por bueno un historial vacío. Si a una posición le falta parte del historial, se envían antes las demás; si en 10 segundos sigue incompleta, se omite, y puede faltar aunque `done` sea verdadero.

**`candles`.** Cada vela es `[hora de apertura, apertura, máximo, mínimo, cierre]`, con la hora del bróker en milisegundos. Con `reset: true` van 120; después, las dos últimas. Puede haber varios `reset`, y con menos de 120 velas: mientras MT5 las descarga, tras un corte o al repetirse `chart`. Cada uno sustituye a todas las anteriores. Si pedirlas a MT5 detiene el EA más de 200 ms, deja de enviar las de ese símbolo hasta que cambie la lista de `chart` o se reconecte.

**`managed`.** Repite el `request` de `manage`. `sent`, `retcode` y `reason`, como en `result`; también espera a la siguiente conexión si no la hay, y da 10012 si no se conoce el resultado.

Un número imposible en una foto, en `closed` o en `candles` cierra la conexión.

**`in_flight`.** El `magic` de cada apertura o cierre parcial, desde que `OrderSendAsync` la acepta hasta su resultado final. Si en 60 segundos no hay resultado (5 si el EA se reinició entretanto), el EA la retira y envía `result` con el código 10012, que cuenta como dudoso. Sin ese límite la cuenta quedaría reservada para siempre.

**`history`.** Una entrada por posición pedida en `track`, o ninguna si el historial aún no muestra su apertura. `magic` es el de la operación de **apertura**: un cierre por SL o manual puede llevar otro. `volume_in` y `volume_out` suman todas las entradas y salidas de esa posición, incluidos los cierres contra una posición opuesta.

**`result`.**

- `sent: false` si el EA no la envió: no pasó sus comprobaciones, o `OrderSendAsync` devolvió `false`.
- `sent: true` con el `retcode` de `OnTradeTransaction` en los demás casos. El 10008 no es un resultado final: el EA espera a que esa orden aparezca en el historial.
- `at` es el momento en que se conoció y `reason`, la explicación para el usuario.
- Si no hay conexión en ese momento, se guarda y se envía al reconectar, después de `welcome`.

## Del coordinador

| Mensaje | Qué hace el EA |
|---|---|
| `ack` | Anota que el coordinador vive. Tras 3 segundos sin ninguno, alerta y no envía órdenes |
| `track` | Sustituye su lista: añade a cada foto el historial de `positions` y el de las aperturas con esos `magics`, buscando desde dos días antes de su `since` |
| `order` | Repite sus comprobaciones y la envía con `OrderSendAsync` |
| `alert` | Muestra el texto |
| `symbols` | Sustituye los símbolos de `welcome` y envía sus datos |
| `closed_since` | Envía en `closed` las posiciones cerradas desde `since`, hora del bróker |
| `chart` | Sustituye los símbolos de los que envía `candles` |
| `manage` | Cambia (`action: "change"`, con `sl` y `tp`) o cierra (`action: "close"`) la posición `position` y contesta `managed`. Un `sl` o `tp` ausente conserva el que tenga |
| `refused` | Muestra el motivo. El coordinador cierra la conexión |

## Órdenes

`order` es solo para las seguidoras: la maestra las rechaza todas, porque nunca abre. `manage` es solo para la maestra: exige su propio permiso en los parámetros del EA, apagado de fábrica, y que la posición exista, con cualquier `magic`. Su número de petición es independiente del de las órdenes y no figura en `in_flight`.

Antes de cualquiera, el EA comprueba que la cuenta es demo y es la autorizada en sus parámetros, y que ha recibido un `ack` hace menos de 3 segundos. En `close`, `change` y `reduce`, además, que la posición existe y tiene el `magic` de la orden.

- `open`: no se envía si el EA no lleva 5 segundos de conexión estable con el bróker, con al menos un precio nuevo, si el precio del símbolo lleva más de 5 segundos sin cambiar, ni si hay algo en `in_flight`. Caduca en `expires_at`. No se envía si el precio disponible es peor que `reference` en más de `max_deviation`, si la cuenta tiene posiciones u órdenes, o si ya existe algo con ese `magic`. Una apertura o un recorte que el EA ya envió al bróker no se repite, y no se contesta: decir que no se envió sería falso.
- `close`: cierra la posición entera. Puede repetirse.
- `change`: valores finales; un campo ausente conserva el que tenga la posición.
- `reduce`: cierra lo que sobre hasta dejar `remaining`. No se envía si hay algo en `in_flight`.

Un mensaje no válido o un cambio de cuenta en la terminal cierran la conexión. El EA reintenta cada segundo, o a los 10 segundos si recibió `refused`.
