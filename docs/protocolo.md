# Protocolo del coordinador con el EA y con el panel

TCP en `127.0.0.1`, un objeto JSON por línea (máximo 1 MiB, salvo la respuesta de `history`), en UTF-8. Los ejemplos de `protocol/` son el contrato: las pruebas de Rust los leen, y el EA y el panel deben leer los mismos. Hasta «Panel», todo es entre el EA y el coordinador.

- Los identificadores de cuenta, posición y `magic` viajan como texto.
- `taken_at`, `expires_at` y `at` son `GetTickCount64`. `server_time`, `opened_at` y `since` son milisegundos de la hora del bróker.
- Un precio de SL o TP igual a cero significa "sin valor".
- La versión actual es la 3; `hello` y `welcome` la llevan. Un EA de otra versión se rechaza, y dice cuál tiene y cuál se espera: el EA y el coordinador se actualizan a la vez. La del panel va aparte y es la 2.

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
| `symbols` | Sustituye los símbolos de `welcome` y envía sus datos. Son los configurados, siempre, los de sus copias sin terminar y los de sus posiciones abiertas |
| `closed_since` | Envía en `closed` las posiciones cerradas desde `since`, hora del bróker |
| `chart` | Sustituye los símbolos de los que envía `candles`. Solo se manda a la maestra, como mucho una vez por segundo: lo que miran los paneles, y vacío cuando no queda ninguno |
| `manage` | Cambia (`action: "change"`, con `sl` y `tp`) o cierra (`action: "close"`) la posición `position` y contesta `managed`. Un `sl` o `tp` ausente conserva el que tenga. Pasado `expires_at`, o si falta, no la envía. Tampoco un cambio mientras otro `manage` siga sin resultado; cerrar sí |
| `refused` | Muestra el motivo. El coordinador cierra la conexión |

## Órdenes

`order` es solo para las seguidoras: la maestra las rechaza todas, porque nunca abre. `manage` es solo para la maestra: exige su propio permiso en los parámetros del EA, apagado de fábrica, y que la posición exista, con cualquier `magic`. Su número de petición es independiente del de las órdenes y no figura en `in_flight`. No se repite entre arranques del coordinador: una respuesta de antes no puede pasar por una de ahora.

**Caducidad de `manage`.** `expires_at` son 5 segundos desde que la petición del panel llega al coordinador. El EA lo mira justo antes de enviarla al bróker. Pasado ese momento sin respuesta, el coordinador dice que no se ha podido confirmar y no la repite: desde entonces solo puede ejecutarse si ya estaba en el bróker. Un `managed` con un número desconocido, o de una seguidora, se ignora y sale en la consola.

**Un cambio cada vez.** MT5 exige el SL y el TP en cada petición, así que el EA completa el que falta con el que ve en la cuenta. Si otra petición sigue en el bróker, ese valor puede quedarse viejo y el cambio nuevo desharía el anterior. Por eso el EA no envía un `change` mientras tenga un `manage` sin resultado, sea cambio o cierre, durante 60 segundos como mucho, también si se reinicia por cambiar de gráfico. Contesta «hay otra petición sin resultado», y el usuario ve: «La maestra aún espera la respuesta del bróker a la petición anterior, y otro cambio podría deshacerla. No se ha enviado nada. Espera hasta un minuto para moverla. Cerrarla sí puedes.» `close` se admite siempre. Un SL o un TP que al redondearlo quedaría en cero no se envía: sería quitarlo.

Lo que no se puede evitar, porque el EA solo sabe lo que le enseña su terminal:

- Un cambio que el bróker aplique más de 60 segundos después de enviarlo, cuando ya se dio por perdido (10012). El usuario ha visto «No se ha podido confirmar. Mira el SL que muestra la cuenta antes de repetir.» y el aviso «la maestra contestó tarde al cambio que no se pudo confirmar. Sigue sin saberse si se hizo.» Si después mueve el otro, uno puede deshacer el otro.
- Lo mismo si se quita el EA, se recompila o se cierra MT5 con un cambio en el bróker: al volver no lo recuerda. El usuario ha visto el mismo «No se ha podido confirmar…» y, un minuto después, el aviso «no se sabe si se hizo el cambio pedido en la maestra. Míralo en la cuenta.»
- Un cambio hecho a mano en MT5, por el bróker o el anterior del propio panel, que aún no ha llegado a la terminal cuando el EA lee la posición: el del panel lleva el valor de antes y puede deshacerlo. El usuario ve que lo suyo se hizo, sin más mensaje, y en la cuenta el valor que quedó. Con los del panel, el coordinador lo evita esperando a verlos (véase `move`), 3 segundos como mucho.

En los tres casos el panel muestra lo que tiene la cuenta en cuanto llega una foto, y las copias siguen eso.

Antes de cualquiera, el EA comprueba que la cuenta es la autorizada en sus parámetros, que es demo o tiene además la autorización para cuentas reales (`InpReal`), y que ha recibido un `ack` hace menos de 3 segundos. En `close`, `change` y `reduce`, además, que la posición existe y tiene el `magic` de la orden.

- `open`: no se envía si el EA no lleva 5 segundos de conexión estable con el bróker, con al menos un precio nuevo, si el precio del símbolo lleva más de 5 segundos sin cambiar, ni si hay algo en `in_flight`. Caduca en `expires_at`. No se envía si el precio disponible es peor que `reference` en más de `max_deviation`, si la cuenta tiene posiciones u órdenes, o si ya existe algo con ese `magic`. Una apertura o un recorte que el EA ya envió al bróker no se repite, y no se contesta: decir que no se envió sería falso.
- `close`: cierra la posición entera. Puede repetirse.
- `change`: valores finales; un campo ausente conserva el que tenga la posición.
- `reduce`: cierra lo que sobre hasta dejar `remaining`. No se envía si hay algo en `in_flight`.

Un mensaje no válido o un cambio de cuenta en la terminal cierran la conexión. El EA reintenta cada segundo, o a los 10 segundos si recibió `refused`.

## Panel

La aplicación del panel se conecta al mismo puerto. Se distingue por el `type` de su primera línea; el límite de línea y los 5 segundos para saludar son los mismos. Después del saludo, una línea de más de 16 KiB corta la conexión. Puede haber varias conexiones, hasta 8. Ejemplos en `protocol/from_panel.jsonl` y `protocol/to_panel.jsonl`.

**La copia nunca espera al panel.** El estado se construye después de las reglas y las órdenes, solo si hay alguien, y cada conexión tiene su propio hilo de escritura. Si el panel va lento, recibe solo el estado más reciente. Si acumula 256 mensajes sin salir, o no lee nada durante 2 segundos con la conexión llena, se le corta. Las peticiones se leen de una en una, con 10 ms entre ellas.

| Del panel | Qué hace |
|---|---|
| `panel` | Lo primero: versión, clave local y `read_only`. Si no vale, la respuesta es `refused` y se cierra |
| `request` | Pide una `action`, con un `id` de hasta 100 letras que se repite en la respuesta |

Con `read_only: true` solo se admite `history`. `chart` admite 8 símbolos como máximo y sin caracteres de control, y sustituye a la lista anterior de esa conexión.

Un campo que falta, que sobra o que es `null` sin deber serlo hace que no se entienda la petición. Salvo en `chart` y `history`, un `id` que ya se usó se rechaza, también desde otra conexión: cada proceso del panel debe usar los suyos. El coordinador recuerda los 10.000 últimos desde que arrancó.

| Acción | Qué hace |
|---|---|
| `move` | Cambia el `sl`, el `tp` o los dos de una posición de la maestra; cero lo quita. Se compara con su última foto, que debe ser reciente: solo viaja lo que cambia, y si no cambia nada se rechaza. Un valor en el lado equivocado del precio, o que no es múltiplo de `tick_size`, también |
| `close` | Cierra una posición de la maestra. Las copias se cierran después con sus reglas |
| `close_copy` | Cierra la copia de esa operación en una seguidora, e insiste hasta conseguirlo. No depende de la maestra |
| `pause`, `lot`, `symbol` | Cambian un ajuste. Se contesta cuando está guardado y aplicado, o por qué no |

A la maestra se le manda una sola petición a la vez, y la siguiente espera a una foto posterior a la respuesta. `move` espera además:

- Mientras una petición anterior siga sin respuesta, sea cambio o cierre, se rechaza con el mismo texto que cuando lo dice el EA. Deja de esperarla cuando avisa de que no se sabe, 65 segundos después de caducar.
- Tras un `move` hecho, el siguiente de esa posición espera a que la foto enseñe los valores pedidos, 3 segundos como mucho: si el bróker los redondeó o el usuario los movió a mano, no los enseñará nunca. Mientras, «Espera a que termine el cambio anterior.»

`close` no espera a ninguna de las dos. No se guarda nada para después: si no está conectada, no manda fotos o no tiene permiso, se rechaza en el acto.

| Al panel | Cuándo |
|---|---|
| `state` | Al conectar, cuando algo cambia y, aunque nada cambie, al menos cada 2 s. Como mucho, cada 250 ms |
| `candles` | Tras `chart`: todas las que haya, hasta 120, con `reset: true`, y después las nuevas |
| `reply` | Una vez por petición: si se acepta, y en `history`, los datos. Si no se entiende, `ok` es falso y la conexión sigue; sin un `id` legible, va vacío |
| `outcome` | Una vez tras cada `move` o `close` aceptado, solo a quien lo pidió: lo que respondió la maestra, o que no se sabe si pasan 5 segundos. Aceptado quiere decir enviado; hecho está cuando lo enseña una foto. `master_order` es lo que se está haciendo |

- `at` es la hora en que se construyó el estado. Si pasan 6 s sin ninguno, el panel da la conexión por caída y vuelve a conectar: el coordinador puede estar parado con la conexión abierta.
- Todas las horas son del PC, en milisegundos desde 1970. Mientras no se conoce la hora del bróker, `opened_at` es `null` y las velas esperan.
- **Cuentas.** `up` dice si responde. Si no, se ven su saldo y sus posiciones de la última foto válida, y `down_since` dice desde cuándo; es `null` si aún no se sabe si responde. `balance` es `null` hasta la primera foto. En las posiciones, un `sl` o `tp` igual a cero significa «sin valor», y `symbol` es el nombre en esa cuenta.
- **Resultados.** `results` crece cada vez que se guardan resultados de cierres que no estaban, y vuelve a cero al arrancar el coordinador: si cambia, hay que volver a pedir el historial. En cada cuenta, `recovered` es falso hasta que se guarda todo lo que cerró sin verlo el coordinador antes de su primera conexión desde que arrancó, para lo que hace falta la hora del bróker; también si aún no se ha conectado. Mientras lo sea, al historial puede faltarle algo de ella, y no se puede decir que no hay operaciones.
- **Símbolos.** Los configurados y los de posiciones abiertas que no lo están (`configured: false`). `digits`, `tick_size` y `tick_value` son `null` si no se conocen o no son posibles; un `tick_value` de 0 tampoco lo es. `missing_in` son las cuentas que han mandado sus símbolos y no lo tienen.
- **Pausas.** `paused` es la general y, en cada cuenta, la suya: una seguidora no copia operaciones nuevas si está puesta cualquiera de las dos. Lo abierto se sigue igual. Al reanudar, las operaciones se copian desde la primera foto de la maestra hecha después: lo que ya sale en ella pudo abrirse en pausa. Lo que aparezca más tarde tampoco se copia si, por su hora, se abrió antes de reanudar. Pausar vale en el acto, también si después no se puede guardar en `config.toml`: entonces `pause_unsaved` es verdadero, y al reiniciar el coordinador se perderá la pausa. También lo es en el caso contrario: ya se reanudó, pero el archivo dice que está en pausa, porque no se pudo quitar o porque el usuario la escribió a mano. El coordinador compara al guardar y al reanudar; un cambio a mano posterior no lo ve. Volver a pedir la misma pausa intenta guardarla otra vez.
- **Avisos.** Los 20 últimos, el más reciente primero, con nombres y sin números de cuenta. La consola sigue usando números. «Compra de GOLD copiada en las 2 seguidoras.» sale solo aquí, cuando ninguna seguidora tiene la apertura pendiente de respuesta, y nombra las cuentas si no fueron todas. Una copia que se confirma más tarde tiene su propio aviso.
- **Avisos de lo pedido en la maestra.** Uno por cada `move` o `close` enviado, cuando se sabe cómo acabó: «Compra de GOLD: se hizo el cambio pedido en la maestra.», o «no se hizo» y por qué. Si a los 5 segundos no se sabe, el aviso espera a la respuesta tardía; si no llega en 65 segundos más, dice que no se sabe, y si se cierra antes el coordinador, también. Si lo matan en seco, el aviso de las que aún esperaban, hasta 65 segundos después de caducar, se pierde: la pestaña ya ha visto que no se pudo confirmar. Solo hay un segundo aviso cuando la respuesta llega aún más tarde y aclara lo que pasó. Lo que no llega a enviarse solo se contesta.

**`copies`.** Una entrada por seguidora para cada posición abierta de la maestra, y una por cada copia sin terminar. `position` es la de la copia, si se conoce, y `reason`, el nombre del motivo; es `null` si no hay motivo.

| `status` | Cuándo |
|---|---|
| `same` | Mismo SL y TP que la maestra, o el redondeo del bróker que el copiador dio por aplicado |
| `changing`, `moves_on_return` | El copiador aún tiene que cambiarlo o hay un cambio sin confirmar; el segundo, si la seguidora no responde |
| `sl_differs`, `tp_differs` | Difiere y no hay cambio pendiente: lo puso el usuario o lo rechazó el bróker. Si difieren los dos, `sl_differs` |
| `closing`, `closes_on_return` | Falta confirmar su cierre; el segundo, si la seguidora no responde |
| `unconfirmed` | No se sabe si se abrió, o estaba abierta y su cuenta o la maestra ya no la muestran, sin que el historial confirme el cierre |
| `not_copied` | No se copió, o la copia ya terminó |

### Historial

`history` pide las operaciones de `[from, to)`, en hora del PC y de 366 días como mucho. La atiende un hilo de cada conexión, que lee el registro con su propia conexión de solo lectura: contesta aunque el motor esté parado, y ni la copia ni las demás peticiones lo esperan. Por eso su `reply` puede llegar después que el de una petición posterior. Caben 8 consultas en espera; las siguientes se rechazan, igual que un periodo no válido. La respuesta puede pasar de 1 MiB.

`data` es una lista, la abierta más recientemente primero. Entra una operación si:

- alguna cuenta la cerró en el periodo, o alguna copia sigue sin terminar, sea cual sea el periodo;
- se abrió en el periodo y no se copió en ninguna, o no se conoce ningún cierre suyo.

Así, una misma operación puede salir en varios periodos, siempre con todos sus lados: cada resultado cuenta en el día de su `closed_at`.

| Campo | Qué es |
|---|---|
| `kind` | `master`, o `foreign` si solo existe en una seguidora: se abrió a mano o con otro programa |
| `account`, `position` | Dónde se abrió. `symbol` es el nombre en esa cuenta |
| `opened_at` | Si aún no se conoce ni el resultado ni la hora del bróker, cuándo la vio el copiador |
| `sides` | Una entrada por cuenta: primero la maestra y después las seguidoras, en el orden de la configuración |

| `status` | Cuándo |
|---|---|
| `closed` | Hay resultado. Es el único con `close_price`, `closed_at`, `profit` y `closed_by` |
| `open` | No hay resultado y la copia no ha terminado; en la maestra, alguna de sus copias, y no se sabe que ella cerrara |
| `no_data` | No hay resultado y ya terminó: no suma. Se ve unos instantes tras cada cierre. En la maestra, también si no se copió, o si todas sus copias cerraron antes: puede seguir abierta, el registro no lo distingue, pero `state` la muestra |
| `not_copied` | No se abrió en esa cuenta. `reason` dice por qué; `Paused`, si se abrió con el copiado en pausa o justo al reanudarlo |

- `profit` va en la divisa de la cuenta, con comisión y swap, redondeado a céntimos.
- `closed_by`: `user`, `sl`, `tp`, `stop_out`, `master` (la copia se cerró porque cerró la maestra), `panel` (un EA cerró en la maestra, o el usuario mandó cerrar esa copia) u `other`.
- `delay_ms` va desde que se detectó en la maestra hasta que respondió el bróker. Es `null` en la maestra, en lo no copiado y si no se midió.
- `reason` es el último motivo registrado de esa copia, también si se cerró (`ClosedByMaster`, `ClosedInSlave`, `ClosedByUser`…), u `Off` si el copiador no vio la operación.
- Solo salen las cuentas de la configuración actual. Un motivo común a todas se repite en cada seguidora. Si el copiador vio la operación y no hay nada registrado de una seguidora, es que entonces no participaba, y no sale. Cada resultado sale una sola vez: si una seguidora pasó a ser la maestra con una copia abierta, esa posición sale solo como copia. Si la maestra ya no es la misma, las operaciones de la anterior salen solo con sus copias: `account` puede no estar en `sides`.
