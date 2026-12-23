//! Conexiones TCP y hilos. Todo acaba en una sola cola, que atiende [`Engine`] en orden.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use crate::Result;
use crate::config::Settings;
use crate::engine::{Engine, Message};
use crate::protocol::{FromTerminal, ToTerminal, line};

/// Contador de Windows en milisegundos: el mismo que lee el EA.
pub type Clock = Arc<dyn Fn() -> u64 + Send + Sync>;

const MAX_LINE: u64 = 1024 * 1024;
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
const WRITE_TIMEOUT: Duration = Duration::from_secs(2);

#[link(name = "kernel32")]
unsafe extern "system" {
    safe fn GetTickCount64() -> u64;
}

pub fn system_clock() -> Clock {
    Arc::new(|| GetTickCount64())
}

pub struct Coordinator {
    console: Console,
    engine: JoinHandle<Result<()>>,
    printer: JoinHandle<()>,
}

/// Envía comandos del usuario desde cualquier hilo.
#[derive(Clone)]
pub struct Console(Sender<Message>);

impl Console {
    pub fn command(&self, text: &str) -> String {
        let (reply, answer) = channel();
        let _ = self.0.send(Message::Command(text.to_string(), reply));
        answer.recv().unwrap_or_else(|_| "El coordinador está parado".into())
    }
}

impl Coordinator {
    /// Recupera el registro y empieza a atender conexiones.
    pub fn start(
        settings: Settings,
        db: &Path,
        listener: TcpListener,
        clock: Clock,
        print: Box<dyn Fn(String) + Send>,
    ) -> Result<Coordinator> {
        // En su propio hilo: una consola bloqueada no puede detener las copias.
        let (lines, printer) = channel();
        let engine = Engine::new(settings, db, clock, lines)?;
        let printer = thread::spawn(move || printer.into_iter().for_each(print));
        let address = listener.local_addr()?;
        let (tx, rx) = channel();
        let stopped = Arc::new(AtomicBool::new(false));
        let (accept_tx, accept_stopped) = (tx.clone(), stopped.clone());
        thread::spawn(move || accept(listener, accept_tx, &accept_stopped));
        let engine = thread::spawn(move || run(engine, rx, &stopped, address));
        Ok(Coordinator { console: Console(tx), engine, printer })
    }

    pub fn console(&self) -> Console {
        self.console.clone()
    }

    pub fn command(&self, text: &str) -> String {
        self.console.command(text)
    }

    pub fn stop(self) -> Result<()> {
        self.command("salir");
        self.wait()
    }

    /// Espera a que termine, por el comando `salir` o por un error.
    pub fn wait(self) -> Result<()> {
        let result = self.engine.join().unwrap_or_else(|_| Err("fallo interno del coordinador".into()));
        let _ = self.printer.join(); // que no se pierdan las últimas líneas
        result
    }
}

fn run(engine: Engine, rx: Receiver<Message>, stopped: &AtomicBool, address: SocketAddr) -> Result<()> {
    let result = engine.run(rx);
    stopped.store(true, Ordering::SeqCst);
    let _ = TcpStream::connect(address); // despierta a `accept` para que libere el puerto
    result
}

fn accept(listener: TcpListener, tx: Sender<Message>, stopped: &AtomicBool) {
    for (id, stream) in (0..).zip(listener.incoming()) {
        if stopped.load(Ordering::SeqCst) {
            return;
        }
        match stream {
            Ok(stream) => {
                let tx = tx.clone();
                thread::spawn(move || read(id, stream, &tx));
            }
            Err(_) => thread::sleep(Duration::from_millis(100)), // no gira en vacío si falla sin parar
        }
    }
}

fn read(id: u64, stream: TcpStream, tx: &Sender<Message>) {
    let link = match Link::new(&stream) {
        Ok(link) => link,
        Err(_) => return,
    };
    let mut reader = BufReader::new(stream);
    let hello = match next(&mut reader) {
        Some(Ok(FromTerminal::Hello(hello))) => hello,
        Some(_) => return link.refuse("el primer mensaje no es un saludo válido"),
        None => return,
    };
    let _ = reader.get_ref().set_read_timeout(None);
    if tx.send(Message::Hello(id, hello, link.clone())).is_err() {
        return;
    }
    while let Some(message) = next(&mut reader) {
        if link.is_closing() || tx.send(Message::Terminal(id, message)).is_err() {
            break;
        }
    }
    let _ = tx.send(Message::Closed(id));
}

/// La línea siguiente, o `None` si la conexión terminó.
fn next(reader: &mut BufReader<TcpStream>) -> Option<std::result::Result<FromTerminal, String>> {
    let mut bytes = Vec::new();
    match reader.by_ref().take(MAX_LINE).read_until(b'\n', &mut bytes) {
        Ok(_) if bytes.ends_with(b"\n") => Some(serde_json::from_slice(&bytes).map_err(|e| e.to_string())),
        Ok(n) if n as u64 == MAX_LINE => Some(Err("mensaje demasiado largo".into())),
        _ => None,
    }
}

/// El lado de escritura de una conexión. Escribe en su propio hilo: una terminal
/// atascada no detiene a las demás.
#[derive(Clone)]
pub struct Link {
    lines: Sender<Option<String>>,
    stream: Arc<TcpStream>,
    closing: Arc<AtomicBool>,
}

impl Link {
    fn new(stream: &TcpStream) -> std::io::Result<Link> {
        stream.set_nodelay(true)?;
        stream.set_read_timeout(Some(HELLO_TIMEOUT))?;
        stream.set_write_timeout(Some(WRITE_TIMEOUT))?;
        let (lines, rx) = channel::<Option<String>>();
        let mut writer = stream.try_clone()?;
        thread::spawn(move || {
            for line in rx {
                match line {
                    Some(line) if writer.write_all(line.as_bytes()).is_ok() => {}
                    Some(_) => return writer.shutdown(Shutdown::Both).unwrap_or_default(),
                    None => {
                        let _ = writer.shutdown(Shutdown::Write);
                        thread::sleep(WRITE_TIMEOUT);
                        return writer.shutdown(Shutdown::Both).unwrap_or_default();
                    }
                }
            }
        });
        Ok(Link { lines, stream: Arc::new(stream.try_clone()?), closing: Arc::default() })
    }

    /// Falso si la conexión ya no existe, y entonces el mensaje no salió.
    pub fn send(&self, message: &ToTerminal) -> bool {
        self.lines.send(Some(line(message))).is_ok()
    }

    /// Explica el motivo y cierra, dejando tiempo a que la terminal lo lea.
    pub fn refuse(&self, reason: &str) {
        self.closing.store(true, Ordering::SeqCst);
        self.send(&ToTerminal::Refused { reason: reason.into() });
        let _ = self.lines.send(None);
    }

    pub fn close(&self) {
        let _ = self.stream.shutdown(Shutdown::Both);
    }

    fn is_closing(&self) -> bool {
        self.closing.load(Ordering::SeqCst)
    }
}
