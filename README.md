# Copiador MT5

Reparte cada operación de una cuenta maestra de MetaTrader 5 a una única cuenta seguidora libre.

**Estado:** las reglas (`core`) y el coordinador están hechos y probados con terminales simuladas. Falta el EA definitivo, así que todavía no copia operaciones.

## Pruebas automáticas

    cargo test

Para probar más secuencias aleatorias: `PROPTEST_CASES=5000 cargo test --release -p copier-core --test random`

## Coordinador

1. Copiar `config.example.toml` como `config.toml` y poner tus cuentas demo.
2. `cargo run --release`

Comandos en su consola: `estado`, `terminar <operación>` y `salir`. El registro queda en `%LOCALAPPDATA%\copiador-mt5\registro.sqlite`. Los mensajes con el EA están en `docs/protocolo.md`.

## Medir la conexión con MT5

1. En la terminal: Herramientas > Opciones > Asesores Expertos, permitir WebRequest y añadir `127.0.0.1`.
2. Copiar `ea/TransportProbe.mq5` a la carpeta `MQL5/Experts` de la terminal y compilarlo en MetaEditor.
3. En esta carpeta: `cargo run --release --bin transport_probe`
4. Arrastrar `TransportProbe` a un gráfico. No necesita permiso para operar.

El programa muestra los tiempos y si el percentil 95 está dentro de 50 ms. Guarda sus datos en `%LOCALAPPDATA%\copiador-mt5`, que debe estar en un SSD.
