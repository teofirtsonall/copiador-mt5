//! Uso: coordinator [config.toml]

use std::io::BufRead;
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::ExitCode;

use coordinator::config::Settings;
use coordinator::{Coordinator, Result, system_clock};

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("No se puede continuar: {error}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<()> {
    let path = std::env::args().nth(1).unwrap_or_else(|| "config.toml".into());
    let text = std::fs::read_to_string(&path).map_err(|e| format!("no se pudo leer {path}: {e}"))?;
    let settings = Settings::parse(&text).map_err(|e| format!("{path}: {e}"))?;
    let port = settings.port;
    // El puerto va primero: impide que dos coordinadores usen el mismo registro.
    let listener = TcpListener::bind(("127.0.0.1", port))
        .map_err(|e| format!("el puerto {port} no está disponible, ¿hay otro coordinador abierto? ({e})"))?;

    let data = PathBuf::from(std::env::var_os("LOCALAPPDATA").ok_or("falta LOCALAPPDATA")?).join("copiador-mt5");
    std::fs::create_dir_all(&data)?;
    let db = data.join("registro.sqlite");
    let coordinator = Coordinator::start(settings, &db, listener, system_clock(), Box::new(|line| println!("{line}")))?;
    println!("Coordinador en marcha en 127.0.0.1:{port}. Registro en {}", db.display());
    println!("Comandos: estado | terminar <operación> | salir");

    let console = coordinator.console();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(|l| l.ok()) {
            println!("{}", console.command(&line));
        }
    });
    coordinator.wait()
}
