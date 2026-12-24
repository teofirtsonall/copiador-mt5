# Protocolo entre el EA y el coordinador

TCP en `127.0.0.1`, un objeto JSON por línea (máximo 1 MiB), en UTF-8. Los ejemplos de `protocol/` son el contrato: las pruebas de Rust los leen y el EA debe leer los mismos.

- Los identificadores de cuenta, posición y `magic` viajan como texto.
- `taken_at`, `expires_at` y `at` son `GetTickCount64`. `server_time`, `opened_at` y `since` son milisegundos de la hora del bróker.
- Un precio de SL o TP igual a cero significa "sin valor".

## Del EA

| Mensaje | Cuándo |
|---|---|
| `hello` | Lo primero, antes de 5 segundos. La respuesta es `welcome` o `refused` |
| `symbols` | Tras `welcome`, cada minuto y cuando cambien, con los símbolos que pidió `welcome` |
| `snapshot` | Tras `welcome`, ante cada cambio y al menos una vez por segundo. `seq` crece siempre dentro de una conexión |
| `received` | Al recibir una orden, antes de comprobarla |
| `result` | Una vez por orden, al conocer su resultado final |

**Fotos.** `valid` es verdadero solo si la terminal está conectada al bróker y el historial se pudo leer. Si un símbolo no existe en el bróker, no aparece en `symbols`.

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
| `refused` | Muestra el motivo. El coordinador cierra la conexión |

## Órdenes

Antes de cualquiera, el EA comprueba que la cuenta es demo y es la autorizada en sus parámetros, y que ha recibido un `ack` hace menos de 3 segundos. En `close`, `change` y `reduce`, además, que la posición existe y tiene el `magic` de la orden.

- `open`: no se envía si el EA no lleva 5 segundos de conexión estable con el bróker, con al menos un precio nuevo, si el precio del símbolo lleva más de 5 segundos sin cambiar, ni si hay algo en `in_flight`. Caduca en `expires_at`. No se envía si el precio disponible es peor que `reference` en más de `max_deviation`, si la cuenta tiene posiciones u órdenes, o si ya existe algo con ese `magic`. Una apertura o un recorte que el EA ya envió al bróker no se repite, y no se contesta: decir que no se envió sería falso.
- `close`: cierra la posición entera. Puede repetirse.
- `change`: valores finales; un campo ausente conserva el que tenga la posición.
- `reduce`: cierra lo que sobre hasta dejar `remaining`. No se envía si hay algo en `in_flight`.

Un mensaje no válido o un cambio de cuenta en la terminal cierran la conexión. El EA reintenta cada segundo, o a los 10 segundos si recibió `refused`.
