//! Conexiones TCP y hilos. Todo acaba en una sola cola, que atiende [`Engine`] en orden.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use copier_core::Config;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::Result;
use crate::config::Settings;
use crate::engine::{Engine, Job, Message, SAVE_LIMIT};
use crate::file::{self, Change, SettingsFile};
use crate::history::{Archive, Queries};
use crate::panel::{self, FromPanel, PanelAction, PanelHello, PanelLink, Request, reply};
use crate::protocol::{FromTerminal, ToTerminal, line};

/// Contador de Windows en milisegundos: el mismo que lee el EA.
pub type Clock = Arc<dyn Fn() -> u64 + Send + Sync>;

const MAX_LINE: u64 = 1024 * 1024;
/// Un panel ya admitido: sus peticiones son cortas, y las largas retrasarían al motor.
const MAX_PANEL_LINE: u64 = 16 * 1024;
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
const WRITE_TIMEOUT: Duration = Duration::from_secs(2);
/// Un panel que pide sin parar no puede llenar la cola que comparte con las terminales.
const REQUEST_PAUSE: Duration = Duration::from_millis(10);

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
    /// Recupera el registro y empieza a atender conexiones. `settings` es lo que se leyó de `file`.
    pub fn start(
        mut file: SettingsFile,
        settings: Settings,
        db: &Path,
        listener: TcpListener,
        clock: Clock,
        print: Box<dyn Fn(String) + Send>,
    ) -> Result<Coordinator> {
        // En su propio hilo: una consola bloqueada no puede detener las copias.
        let (lines, printer) = channel();
        let archive = Arc::new(Archive::new(db.into(), &settings));
        let visitors = Visitors { key: settings.key.clone(), archive, clock: clock.clone() };
        let (save, jobs) = channel();
        let engine = Engine::new(settings, db, clock, lines, save)?;
        let printer = thread::spawn(move || printer.into_iter().for_each(print));
        let address = listener.local_addr()?;
        let (tx, rx) = channel();
        let stopped = Arc::new(AtomicBool::new(false));
        let (accept_tx, accept_stopped) = (tx.clone(), stopped.clone());
        thread::spawn(move || accept(listener, accept_tx, &accept_stopped, Arc::new(visitors)));
        let saved = tx.clone();
        let (writing, written) = channel();
        thread::spawn(move || {
            let _writing = writing; // se suelta al terminar
            let path = file.path().to_path_buf();
            write(jobs, &saved, |change| file.apply(change), |patient| file::look(&path, patient));
        });
        let engine = thread::Builder::new().name("motor".into()).spawn(move || run(engine, rx, &written, &stopped, address))?;
        Ok(Coordinator { console: Console(tx), engine, printer })
    }

    pub fn console(&self) -> Console {
        self.console.clone()
    }

    pub fn command(&self, text: &str) -> String {
        self.console.command(text)
    }

    /// Espera a que el cambio esté guardado y aplicado, o dice por qué no.
    pub fn change(&self, change: Change) -> std::result::Result<(), String> {
        let (reply, answer) = channel();
        let _ = self.console.0.send(Message::Change(change, Box::new(move |result| _ = reply.send(result))));
        answer.recv().unwrap_or_else(|_| Err("El coordinador está parado".into()))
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

/// Guarda los cambios de ajustes, de uno en uno, y mira el archivo. Un fallo interno no deja al motor esperando.
fn write(
    jobs: Receiver<Job>,
    saved: &Sender<Message>,
    mut apply: impl FnMut(&Change) -> std::result::Result<Settings, String>,
    look: impl Fn(bool) -> std::result::Result<Config, String>,
) {
    let look = |patient| catch_unwind(AssertUnwindSafe(|| look(patient))).unwrap_or_else(|_| Err("Fallo interno al leer config.toml.".into()));
    for job in jobs {
        let message = match job {
            Job::Save(change) => {
                let result = catch_unwind(AssertUnwindSafe(|| apply(&change))).ok();
                // Si no se guardó, importa lo que haya: el usuario puede haberlo escrito a mano. Ya se insistió.
                let found = if matches!(result, Some(Ok(_))) { None } else { look(false).ok() };
                Message::Saved(result, found)
            }
            Job::Look(account) => Message::Found(account, look(true)),
        };
        if saved.send(message).is_err() {
            return;
        }
    }
}

/// `written` se corta cuando ya no se está guardando nada.
fn run(
    engine: Engine,
    rx: Receiver<Message>,
    written: &Receiver<()>,
    stopped: &AtomicBool,
    address: SocketAddr,
) -> Result<()> {
    let result = engine.run(rx);
    // El puerto se libera después: quien arranque ahora debe leer lo que se está guardando.
    let _ = written.recv_timeout(SAVE_LIMIT);
    stopped.store(true, Ordering::SeqCst);
    let _ = TcpStream::connect(address); // despierta a `accept` para que libere el puerto
    result
}

/// Lo que hace falta para atender el historial de los paneles sin el motor.
struct Visitors {
    key: String,
    archive: Arc<Archive>,
    clock: Clock,
}

fn accept(listener: TcpListener, tx: Sender<Message>, stopped: &AtomicBool, visitors: Arc<Visitors>) {
    for (id, stream) in (0..).zip(listener.incoming()) {
        if stopped.load(Ordering::SeqCst) {
            return;
        }
        match stream {
            Ok(stream) => {
                let (tx, visitors) = (tx.clone(), visitors.clone());
                thread::spawn(move || read(id, stream, &tx, &visitors));
            }
            Err(_) => thread::sleep(Duration::from_millis(100)), // no gira en vacío si falla sin parar
        }
    }
}

fn read(id: u64, stream: TcpStream, tx: &Sender<Message>, visitors: &Visitors) {
    let link = match Link::new(&stream) {
        Ok(link) => link,
        Err(_) => return,
    };
    let mut reader = BufReader::new(stream);
    let Some(first) = next::<Value>(&mut reader) else { return };
    let _ = reader.get_ref().set_read_timeout(None);
    let first = first.unwrap_or_default();
    let hello = if first["type"] == "panel" {
        match serde_json::from_value(first) {
            Ok(FromPanel::Panel(hello)) => {
                drop(link); // tiene la suya
                return read_panel(id, reader, hello, tx, visitors);
            }
            _ => None,
        }
    } else {
        match serde_json::from_value(first) {
            Ok(FromTerminal::Hello(hello)) => Some(hello),
            _ => None,
        }
    };
    let Some(hello) = hello else { return link.refuse("el primer mensaje no es un saludo válido") };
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

fn read_panel(id: u64, mut reader: BufReader<TcpStream>, hello: PanelHello, tx: &Sender<Message>, visitors: &Visitors) {
    let Ok(link) = PanelLink::new(reader.get_ref()) else { return };
    // La clave se mira ya: el motor, que es quien lo rechaza, puede tardar.
    let queries = hello.check(&visitors.key).is_ok().then(|| {
        let tx = tx.clone();
        Queries::start(visitors.archive.clone(), link.clone(), move |text| _ = tx.send(Message::Log(text)))
    });
    let mut alive = tx.send(Message::Panel(id, hello, link.clone())).is_ok();
    while alive && let Some(Ok(line)) = next_line(&mut reader, MAX_PANEL_LINE) {
        if link.is_closing() {
            break;
        }
        match panel::request(&line) {
            Ok(Request { id, action: PanelAction::History { from, to } }) => {
                if let Some(Err(error)) = queries.as_ref().map(|q| q.ask(&id, from, to)) {
                    link.push(&reply(id, Some(error)));
                }
            }
            Ok(request) => alive = tx.send(Message::Request(id, request, (visitors.clock)())).is_ok(),
            Err(id) => link.push(&reply(id, Some(panel::NOT_UNDERSTOOD))),
        }
        thread::sleep(REQUEST_PAUSE);
    }
    if !link.is_closing() {
        link.close(); // si se le rechazó, cierra su hilo, cuando le haya dado tiempo a leerlo
    }
    let _ = tx.send(Message::PanelClosed(id));
}

/// El mensaje siguiente, o `None` si la conexión terminó.
fn next<T: DeserializeOwned>(reader: &mut BufReader<TcpStream>) -> Option<std::result::Result<T, String>> {
    Some(next_line(reader, MAX_LINE)?.and_then(|bytes| serde_json::from_slice(&bytes).map_err(|e| e.to_string())))
}

fn next_line(reader: &mut BufReader<TcpStream>, max: u64) -> Option<std::result::Result<Vec<u8>, String>> {
    let mut bytes = Vec::new();
    match reader.by_ref().take(max).read_until(b'\n', &mut bytes) {
        Ok(_) if bytes.ends_with(b"\n") => Some(Ok(bytes)),
        Ok(n) if n as u64 == max => Some(Err("mensaje demasiado largo".into())),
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

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    #[test]
    fn a_failure_while_saving_is_answered_and_the_next_change_is_saved() {
        let (tx, jobs) = channel();
        let (saved, results) = channel();
        [true, false].into_iter().for_each(|paused| tx.send(Job::Save(Change::Pause { account: None, paused })).unwrap());
        drop(tx);
        let apply = |change: &Change| match change {
            Change::Pause { paused: true, .. } => panic!("fallo de la prueba"),
            _ => Err("el segundo".into()),
        };
        let looks = RefCell::new(Vec::new());
        write(jobs, &saved, apply, |patient| (looks.borrow_mut().push(patient), Err("no se lee".into())).1);
        assert_eq!(looks.into_inner(), [false, false]); // `apply` ya insistió
        let next = || match results.try_recv() {
            Ok(Message::Saved(result, None)) => result.map(|r| r.unwrap_err()),
            _ => panic!("falta una respuesta"),
        };
        assert_eq!((next(), next()), (None, Some("el segundo".to_string())));
    }

    #[test]
    fn stopping_does_not_wait_forever_for_the_disk() {
        let dir = tempfile::tempdir().unwrap();
        let text = "clave_local = 'k'\ndivisa = 'USD'\nmaestra = { cuenta = 1, servidor = 'D' }\nsimbolo = {}\n\
                    [[seguidora]]\ncuenta = 2\nservidor = 'D'\nlotaje = { modo = 'mismo' }\n";
        let (print, _lines) = channel();
        let (save, _changes) = channel();
        let settings = Settings::parse(text).unwrap();
        let engine = Engine::new(settings, &dir.path().join("r.sqlite"), system_clock(), print, save).unwrap();
        let (_, messages) = channel();
        let (_never, written) = channel(); // quien guarda no termina nunca
        let address = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
        let (done, finished) = channel();
        thread::spawn(move || done.send(run(engine, messages, &written, &AtomicBool::default(), address).is_ok()));
        assert_eq!(finished.recv_timeout(SAVE_LIMIT + Duration::from_secs(3)), Ok(true));
    }
}
