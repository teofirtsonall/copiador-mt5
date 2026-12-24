# Copiador MT5

Copia cada operación de una cuenta maestra de MetaTrader 5 en todas las cuentas seguidoras. Cada seguidora tiene como máximo una posición: si está ocupada, esa operación no se copia en ella y se avisa.

**Estado:** las reglas, el coordinador y el EA están hechos y probados con un MT5 simulado. En cuentas demo, con una maestra y dos seguidoras, pasó 50 ciclos completos y 12 cierres bruscos del coordinador sin copias duplicadas, perdidas ni sin cerrar. Los cortes de internet, los cierres de terminal y los reinicios del PC se probaron en demo solo con la versión anterior, que copiaba en una sola seguidora.

## Pruebas automáticas

    cargo test

Para probar más secuencias aleatorias: `PROPTEST_CASES=5000 cargo test --release -p copier-core --test random`

## Coordinador

1. Copiar `config.example.toml` como `config.toml` y poner tus cuentas demo.
2. `cargo run --release`

Comandos en su consola: `estado`, `terminar <operación> <seguidora>` y `salir`. El registro queda en `%LOCALAPPDATA%\copiador-mt5\registro.sqlite`. Los mensajes con el EA están en `docs/protocolo.md`.

## EA `CopyAgent`

En **cada** terminal, maestra y seguidoras:

1. Copiar `ea/CopyAgent.mq5` y `ea/Json.mqh` a `MQL5/Experts` y compilar `CopyAgent.mq5` en MetaEditor.
2. Herramientas > Opciones > Asesores Expertos: añadir `127.0.0.1` a WebRequest.
3. Ponerlo en un solo gráfico, con su papel, el número de cuenta y la misma clave local que en `config.toml`.
4. Solo en las seguidoras: activar el trading algorítmico y el parámetro que autoriza copiar órdenes.

Si algo falta, el gráfico y la pestaña Expertos dicen qué es. La maestra nunca abre posiciones; solo mueve o cierra las suyas desde el panel si activas en ella el trading algorítmico y «Maestra: autorizo mover y cerrar desde el panel».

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
