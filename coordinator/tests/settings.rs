//! Los ajustes cambian con el coordinador en marcha y se guardan en `config.toml`, sin tocar lo demás.

#[allow(dead_code)] // cada archivo de pruebas usa una parte
mod common;
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::net::TcpListener;
use std::os::windows::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::thread::{self, sleep};
use std::time::{Duration, Instant};

use common::*;
use coordinator::config::{Settings, multiplier};
use coordinator::file::{Change, SettingsFile};
use copier_core::*;

const EDITED: &str = "Has cambiado config.toml. Reinicia el coordinador para aplicarlo.";

/// El ejemplo del proyecto, que está lleno de comentarios.
fn example() -> String {
    include_str!("../../config.example.toml").replace("\r\n", "\n").replace("cambia-este-texto", "clave-secreta")
}

/// Un archivo suelto, sin coordinador.
struct Lone {
    dir: tempfile::TempDir,
    file: SettingsFile,
}

impl Lone {
    fn new(text: &str) -> Lone {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("config.toml"), text).unwrap();
        let (file, _) = SettingsFile::open(&dir.path().join("config.toml")).unwrap();
        Lone { dir, file }
    }

    fn path(&self) -> PathBuf {
        self.dir.path().join("config.toml")
    }

    fn text(&self) -> String {
        fs::read_to_string(self.path()).unwrap()
    }

    /// Aplica el cambio y comprueba que lo devuelto es lo que se leerá al arrancar.
    fn apply(&mut self, change: Change) -> String {
        let settings = self.file.apply(&change).unwrap_or_else(|e| panic!("{change:?}: {e}"));
        assert_eq!(settings.rules, Settings::parse(&self.text()).unwrap().rules);
        assert!(!self.dir.path().join("config.toml.nuevo").exists());
        self.text()
    }
}

fn pause(account: impl Into<Option<u64>>, paused: bool) -> Change {
    Change::Pause { account: account.into().map(AccountId), paused }
}

fn lot(account: u64, lot: LotMode) -> Change {
    Change::Lot { account: AccountId(account), lot }
}

fn symbol(name: &str, max_deviation: f64, aliases: &[(u64, &str)]) -> Change {
    let aliases = aliases.iter().map(|(a, name)| (AccountId(*a), name.to_string())).collect();
    Change::Symbol { name: name.into(), max_deviation, aliases }
}

/// Los comentarios del archivo, en orden.
fn comments(text: &str) -> Vec<&str> {
    text.lines().filter_map(|l| Some(l.split_once('#')?.1.trim())).collect()
}

/// Impide sustituir ese archivo mientras exista lo que devuelve, como un antivirus o un disco lento.
fn hold(path: PathBuf) -> File {
    const READ_AND_WRITE: u32 = 3; // pero no borrar
    OpenOptions::new().read(true).share_mode(READ_AND_WRITE).open(path).unwrap()
}

/// Los avisos guardados que hablan de eso.
fn notices(office: &Office, about: &str) -> Vec<String> {
    office.coordinator.as_ref().unwrap().command("estado"); // los anteriores ya están guardados
    let db = office.db();
    let mut query = db.prepare("SELECT text FROM notice WHERE instr(text, ?1) ORDER BY id").unwrap();
    query.query_map([about], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
}

fn volume(terminal: &Terminal) -> Option<f64> {
    terminal.with(|t| t.positions.first().map(|p| p.volume))
}

// --- El archivo ---

#[test]
fn only_the_changed_value_moves() {
    let first = "servidor = \"Broker-Demo\"\nlotaje = { modo = \"mismo\" }\n";
    let cases = [
        (pause(None, true), "deben usarla\n", "deben usarla\npausada = true\n"),
        (pause(A, true), first, &*format!("{first}pausada = true\n")),
        (pause(B, true), "si el nombre cambia\n", "si el nombre cambia\npausada = true\n"),
        (lot(A, multiplier(2.0)), "{ modo = \"mismo\" }", "{ modo = \"multiplicador\", factor = 2.0 }"),
        (lot(A, LotMode::Proportional), "\"mismo\"", "\"proporcional\""),
        (lot(B, multiplier(0.25)), "factor = 0.5 }", "factor = 0.25 }"),
        (lot(B, LotMode::Same), "{ modo = \"multiplicador\", factor = 0.5 } #", "{ modo = \"mismo\" } #"),
        (symbol("XAUUSD", 0.5, &[(B, "XAUUSD.a")]), "= 0.30 #", "= 0.5 #"),
        (symbol("XAUUSD", 0.3, &[(B, "GOLD")]), "\"XAUUSD.a\" }  ", "\"GOLD\" }  "),
        (symbol("XAUUSD", 0.3, &[]), "{ XAUUSD = \"XAUUSD.a\" }", "{}"),
        (
            symbol("XAUUSD", 0.3, &[(A, "ORO"), (B, "XAUUSD.a")]),
            first,
            &*format!("{first}simbolos = {{ XAUUSD = \"ORO\" }}\n"),
        ),
        (
            symbol("US30.cash", 25.0, &[(B, "#DJ")]),
            "\"XAUUSD.a\" }",
            "\"XAUUSD.a\", \"US30.cash\" = \"#DJ\" }",
        ),
        (
            symbol("EURUSD", 0.00015, &[]),
            "unidades de precio\n",
            "unidades de precio\n\n[simbolo.EURUSD]\ndesviacion_maxima = 0.00015\n",
        ),
    ];
    for (change, from, to) in cases {
        let mut expected = example();
        assert_eq!(expected.matches(from).count(), 1, "{from}");
        expected = expected.replace(from, to);
        if let Change::Symbol { name, .. } = &change
            && name == "US30.cash"
        {
            expected += "\n[simbolo.\"US30.cash\"]\ndesviacion_maxima = 25.0\n";
        }
        assert_eq!(Lone::new(&example()).apply(change.clone()), expected, "{change:?}");
    }
}

#[test]
fn changes_add_up_and_a_pause_leaves_no_trace_when_it_ends() {
    let mut lone = Lone::new(&example());
    lone.apply(pause(None, true));
    lone.apply(pause(A, true));
    lone.apply(pause(None, false));
    // Una versión anterior no conoce `pausada`: sin pausas, puede volver a leer el archivo.
    assert_eq!(lone.apply(pause(A, false)), example());
    // Si el usuario escribió algo en esa línea, se conserva.
    let noted = example().replace("[maestra]", "pausada = true # hasta el lunes\n\n[maestra]");
    let resumed = Lone::new(&noted).apply(pause(None, false));
    assert_eq!(resumed, noted.replace("true # hasta", "false # hasta"));
}

#[test]
fn a_file_from_notepad_is_kept() {
    let crlf = |text: &str| text.replace('\n', "\r\n");
    // Una línea suelta sin `\r`, como la que deja otro editor.
    let mixed = |text: &str| crlf(text).replace("[maestra]\r\n", "[maestra]\n").replace("0.30 #", "0.30\t#");
    let forms: [&dyn Fn(&str) -> String; 5] = [
        &|text| format!("\u{feff}{}", crlf(text)),
        &|text| format!("\u{feff}{}", crlf(text).trim_end()), // sin salto final
        &|text| text.trim_end().into(),
        &|text| crlf(text) + "\r\n\r\n# fin",
        &|text| mixed(text),
    ];
    for (number, form) in forms.into_iter().enumerate() {
        let mut lone = Lone::new(&form(&example()));
        let changed = |from: &str, to: &str| form(&example().replace(from, to));
        let slower = changed("factor = 0.5 }", "factor = 0.25 }");
        assert_eq!(lone.apply(lot(B, multiplier(0.25))), slower, "forma {number}");
        let paused = form(&example().replace("factor = 0.5 }", "factor = 0.25 }").replace("deben usarla\n", "deben usarla\npausada = true\n"));
        assert_eq!(lone.apply(pause(None, true)), paused, "forma {number}");
        assert_eq!(lone.apply(pause(None, false)), slower, "forma {number}");
    }
    // Lo que se añade al final de un archivo sin salto de línea.
    let mut lone = Lone::new(crlf(&example()).trim_end());
    let added = "\r\n\r\n[simbolo.EURUSD]\r\ndesviacion_maxima = 0.001";
    assert_eq!(lone.apply(symbol("EURUSD", 0.001, &[])), crlf(&example()).trim_end().to_string() + added);
}

#[test]
fn the_same_settings_written_in_another_way_can_be_changed() {
    let start = "clave_local = 'k'\ndivisa = 'USD'\nmaestra = { cuenta = 1001, servidor = 'D' }\n";
    let inline = format!(
        "{start}seguidora = [\n  {{ cuenta = 2001, servidor = 'D', lotaje = {{ modo = 'mismo' }} }}, # la primera\n]\n\
         simbolo = {{ GOLD = {{ desviacion_maxima = 1 }} }}\n"
    );
    let tables = format!(
        "{start}[simbolo]\nGOLD.desviacion_maxima = 1\n[[seguidora]]\ncuenta = 2001\nservidor = 'D'\n\
         [seguidora.lotaje]\nmodo = 'mismo' # igual\n[seguidora.simbolos]\n# ninguno\n"
    );
    let dotted = format!(
        "{start}simbolo.GOLD.desviacion_maxima = 1\n[[seguidora]]\ncuenta = 2001\nservidor = 'D'\nlotaje.modo = 'mismo'\n"
    );
    for text in [inline, tables, dotted] {
        let mut lone = Lone::new(&text);
        lone.apply(pause(A, true));
        lone.apply(lot(A, multiplier(0.5)));
        lone.apply(symbol("GOLD", 2.0, &[(A, "XAU")]));
        lone.apply(symbol("EURUSD", 0.001, &[(A, "EURUSD.a")]));
        let changed = lone.apply(pause(None, true));
        for comment in text.lines().filter_map(|l| Some(l.split_once('#')?.1)) {
            assert!(changed.contains(comment), "{changed}");
        }
        lone.apply(symbol("EURUSD", 0.001, &[]));
        lone.apply(symbol("GOLD", 1.0, &[]));
        lone.apply(lot(A, LotMode::Same));
        lone.apply(pause(A, false));
        lone.apply(pause(None, false));
    }
}

#[test]
fn removing_a_value_keeps_the_comments_around_it() {
    let file = |slave: &str| {
        format!(
            "clave_local = 'k'\ndivisa = 'USD'\nmaestra = {{ cuenta = 1001, servidor = 'D' }}\n\
             [[seguidora]]\ncuenta = 2001\nservidor = 'D'\n{slave}\n# fin\n[simbolo.GOLD]\ndesviacion_maxima = 1\n"
        )
    };
    let (same, no_alias) = (lot(A, LotMode::Same), symbol("GOLD", 1.0, &[]));
    let lots = "lotaje = { modo = 'mismo' }\n";
    // Cómo está escrita la seguidora y, si se puede, cómo queda.
    let cases = [
        (
            &same,
            "[seguidora.lotaje]\n# modo\nmodo = 'multiplicador' # m\n\n# sobre el factor\nfactor = 0.5 # la mitad\n".to_string(),
            "[seguidora.lotaje]\n# modo\nmodo = \"mismo\" # m\n\n# sobre el factor\n# la mitad\n".to_string(),
        ),
        (
            &same,
            "[seguidora.lotaje] # lote\n# sobre el factor\nfactor = 0.5 # la mitad\n# modo\nmodo = 'multiplicador' # m\n".into(),
            "[seguidora.lotaje] # lote\n# sobre el factor\n# la mitad\n# modo\nmodo = \"mismo\" # m\n".into(),
        ),
        (
            &same,
            "lotaje.modo = 'multiplicador'\n# sobre el factor\nlotaje.factor = 0.5 # la mitad\n".into(),
            "lotaje.modo = \"mismo\"\n# sobre el factor\n# la mitad\n".into(),
        ),
        (
            &same,
            "lotaje = {\n  modo = 'multiplicador', # m\n  # sobre el factor\n  factor = 0.5 # la mitad\n}\n".into(),
            "lotaje = {\n  modo = \"mismo\" # m\n  # sobre el factor\n   # la mitad\n}\n".into(),
        ),
        (
            &same,
            "lotaje = {\n  modo = 'multiplicador', # m\n  # sobre el factor\n  factor = 0.5, # la mitad\n}\n".into(),
            "lotaje = {\n  modo = \"mismo\", # m\n  # sobre el factor\n   # la mitad\n}\n".into(),
        ),
        (
            &same,
            "lotaje = { # abre\n  factor = 0.5, # la mitad\n  modo = 'multiplicador' }\n".into(),
            "lotaje = { # abre\n   # la mitad\n  modo = \"mismo\" }\n".into(),
        ),
        (
            &no_alias,
            format!("{lots}[seguidora.simbolos] # otros nombres\n# el oro\nGOLD = 'XAU' # raro\n"),
            format!("{lots}[seguidora.simbolos] # otros nombres\n# el oro\n# raro\n"),
        ),
        (
            &no_alias,
            format!("{lots}simbolos = {{\n  # el oro\n  GOLD = 'XAU', # raro\n}}\n"),
            format!("{lots}simbolos = {{\n  # el oro\n   # raro\n}}\n"),
        ),
        // No queda dónde ponerlos: no se toca.
        (&no_alias, format!("{lots}# el oro\nsimbolos.GOLD = 'XAU' # raro\n"), String::new()),
        (&no_alias, format!("{lots}simbolos.GOLD = 'XAU'\n"), lots.into()),
    ];
    for (change, before, after) in cases {
        let mut lone = Lone::new(&file(&before));
        if after.is_empty() {
            let error = lone.file.apply(change).unwrap_err();
            assert!(error.contains("no sabe cambiar"), "{error}");
            assert_eq!(lone.text(), file(&before));
            continue;
        }
        let changed = lone.apply(change.clone());
        assert_eq!(comments(&changed), comments(&file(&before)), "{changed}");
        assert_eq!(changed, file(&after));
    }
}

#[test]
fn a_long_file_is_changed_at_once() {
    let long = example() + &(0..20_000).map(|n| format!("# nota {n}\n")).collect::<String>();
    let mut lone = Lone::new(&long);
    let started = Instant::now();
    assert_eq!(lone.apply(lot(B, multiplier(0.25))), long.replace("factor = 0.5 }", "factor = 0.25 }"));
    assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
}

#[test]
fn a_file_edited_by_hand_is_not_overwritten() {
    let mut lone = Lone::new(&example());
    let edited = example().replace("7800", "7801");
    fs::write(lone.path(), &edited).unwrap();
    assert_eq!(lone.file.apply(&lot(A, multiplier(2.0))).unwrap_err(), EDITED);
    // Tampoco se da por bueno repetir lo que ya había: el archivo dice otra cosa.
    assert_eq!(lone.file.apply(&lot(A, LotMode::Same)).unwrap_err(), EDITED);
    let error = lone.file.apply(&pause(None, true)).unwrap_err();
    assert!(error.starts_with(EDITED) && error.contains("NO está en pausa"), "{error}");
    assert_eq!(lone.text(), edited);
    // Con el contenido de antes vuelve a poderse, también tras un cambio propio.
    fs::write(lone.path(), example()).unwrap();
    lone.apply(pause(None, true));
    lone.apply(pause(A, true));
    // Borrado también es cambiado, y no vuelve a aparecer.
    fs::remove_file(lone.path()).unwrap();
    assert_eq!(lone.file.apply(&lot(A, multiplier(2.0))).unwrap_err(), EDITED);
    assert!(!lone.path().exists());
}

#[test]
fn a_hand_edit_while_saving_is_not_overwritten() {
    let mut lone = Lone::new(&example());
    let (path, edited) = (lone.path(), example().replace("7800", "7801"));
    let held = hold(path.clone());
    let saving = thread::spawn(move || (lone.file.apply(&lot(A, multiplier(2.0))), lone.dir));
    sleep(Duration::from_millis(200));
    fs::write(&path, &edited).unwrap();
    drop(held);
    let (result, dir) = saving.join().unwrap();
    assert_eq!((result.unwrap_err().as_str(), fs::read_to_string(&path).unwrap()), (EDITED, edited));
    assert!(!dir.path().join("config.toml.nuevo").exists()); // lleva la clave
}

#[test]
fn a_leftover_from_a_crash_does_no_harm() {
    let mut lone = Lone::new(&example());
    fs::write(lone.dir.path().join("config.toml.nuevo"), "x".repeat(100_000)).unwrap();
    assert_eq!(lone.apply(lot(B, multiplier(0.25))), example().replace("factor = 0.5 }", "factor = 0.25 }"));
    // Si no se puede escribir en él, se dice cuál es: no es config.toml.
    fs::create_dir(lone.dir.path().join("config.toml.nuevo")).unwrap();
    let error = lone.file.apply(&pause(None, true)).unwrap_err();
    assert!(error.contains("config.toml.nuevo") && error.contains("NO está en pausa"), "{error}");
}

#[test]
fn invalid_values_leave_the_file_alone() {
    let mut lone = Lone::new(&example());
    let bad_factors = [0.0, 101.0, 100.01, -1.0, f64::NAN, f64::INFINITY, 1e-9].map(|f| (lot(A, multiplier(f)), "factor"));
    let deviations = [0.0, -0.3, f64::NAN, f64::INFINITY, 1e-9, 1e7];
    let bad_deviations = deviations.map(|d| (symbol("XAUUSD", d, &[]), "diferencia máxima"));
    let long = "X".repeat(32);
    let names = ["", " ", " GOLD", "GOLD ", "GO\nLD", "GO\u{0}LD", "GO\u{85}LD", &long];
    let bad_names = names.map(|n| (symbol(n, 0.3, &[]), "nombre"));
    let bad_aliases = names.map(|n| (symbol("XAUUSD", 0.3, &[(A, n)]), "nombre"));
    let bad_accounts = [
        lot(MASTER, LotMode::Same),
        lot(9, LotMode::Same),
        pause(MASTER, true),
        pause(9, false),
        symbol("XAUUSD", 0.3, &[(MASTER, "GOLD")]),
        symbol("XAUUSD", 0.3, &[(9, "GOLD")]),
    ]
    .map(|change| (change, "seguidora"));
    let cases = bad_factors.into_iter().chain(bad_deviations).chain(bad_names).chain(bad_aliases).chain(bad_accounts);
    for (change, expected) in cases {
        let error = lone.file.apply(&change).unwrap_err();
        assert!(error.contains(expected) && !error.contains(char::is_control), "{change:?}: {error}");
        assert_eq!(lone.text(), example(), "{change:?}");
    }
    // Los límites sí valen, y lo raro pero posible llega entero.
    lone.apply(lot(A, multiplier(100.0)));
    lone.apply(lot(A, multiplier(0.00000001)));
    let odd = ["X".repeat(31), "a \"b\" 'c' \\ #=[]".into(), "Índice.€".into()];
    odd.iter().for_each(|name| _ = lone.apply(symbol(name, 0.00000001, &[(A, name)])));
}

#[test]
fn no_error_shows_the_key_or_the_lines_of_the_file() {
    let key = "clave_local = \"clave-secreta\"";
    let cases = [
        (key, "clave_local = \"clave-secreta", "línea 6"), // sin cerrar
        (key, "clave_local = clave-secreta", "línea 6"),
        (key, "clave_local = 'clave-secreta' sobra", "línea 6"),
        (key, "clave_local = [\"clave-secreta\"]", "línea 6"),
        (key, "clave_local = { clave-secreta = 1 }", "línea 6"),
        (key, "clave_local = 987654321", "línea 6"),
        (key, "\"clave-secreta\"", "línea 6"),
        ("puerto = 7800\nclave_local = \"clave-secreta\"", "clave_local = \"clave-secreta\"\nclave_local = \"clave-secreta\"", "línea 6"),
        ("puerto = 7800", "puerto = \"clave-secreta\"", "línea 5"),
        ("puerto = 7800", "puerto 7800 # clave-secreta", "línea 5"),
        ("puerto = 7800", "clave-secreta = 7800", "línea 5"),
        ("puerto = 7800", "\"clave-secreta expected one of x\" = 7800", "línea 5"),
        ("\"mismo\"", "\"clave-secreta\"", "desconocido"),
        ("modo = \"mismo\"", "modo = \"mismo\", clave-secreta = 1", "sobra"),
        ("divisa = \"USD\"", "", "divisa"),
        ("servidor = \"Otro-Demo\"", "", "servidor"),
    ];
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config.toml");
    for (from, to, expected) in cases {
        for text in [example(), example().replace('\n', "\r\n")] {
            let (from, to) = if text.contains('\r') { (from.replace('\n', "\r\n"), to.replace('\n', "\r\n")) } else { (from.into(), to.into()) };
            assert!(text.contains(&from), "{from}");
            fs::write(&path, text.replacen(&from, &to, 1)).unwrap();
            let error = SettingsFile::open(&path).err().unwrap_or_else(|| panic!("{to}")).to_string();
            let leaked = error.contains("secreta") || error.contains("987654321") || error.contains('\n') || error.contains("todas las cuentas");
            assert!(!leaked && error.contains(expected), "{to:?}: {error}");
        }
    }
    let missing = SettingsFile::open(&dir.path().join("otro.toml")).err().unwrap().to_string();
    assert!(missing.contains("no se pudo leer") && missing.contains("otro.toml"), "{missing}");
}

// --- El coordinador ---

#[test]
fn a_lot_change_applies_without_restarting_and_survives_one() {
    let mut office = Office::open();
    let [master, a, b] = office.staffed();
    master.open(1, 0.4);
    eventually("se copia con el de antes", || (volume(&a), volume(&b)) == (Some(0.4), Some(0.4)));
    eventually("se confirma", || office.state(1) == "Open");
    office.change(lot(A, multiplier(0.5))).unwrap();
    assert_eq!(notices(&office, "lote"), ["Seguidora 1: lote × 0,50."]);
    assert!(office.logged("Cuenta 2001: lote × 0,50."));
    // Lo abierto conserva su volumen, y sus cierres parciales se calculan sobre él.
    master.with(|t| t.reduce(1, 0.2));
    eventually("a la mitad", || (volume(&a), volume(&b)) == (Some(0.2), Some(0.2)));
    master.close(1);
    eventually("se cierra", || office.state(1) == "Closed");
    sleep(Duration::from_millis(200));
    master.open(2, 0.4);
    eventually("solo cambia la primera", || (volume(&a), volume(&b)) == (Some(0.2), Some(0.4)));
    office.change(symbol("NAS100", 1_234_567.0 / 1_000.0, &[])).unwrap();
    office.change(symbol("NAS100", 1_000_000.0, &[])).unwrap();
    let expected = ["NAS100 añadido: diferencia máxima 1.234,567.", "NAS100: diferencia máxima 1.000.000,00."];
    assert_eq!(notices(&office, "NAS100"), expected);
    // Repetirlo no hace nada.
    office.change(lot(A, multiplier(0.5))).unwrap();
    assert_eq!(notices(&office, "lote").len(), 1);
    master.close(2);
    eventually("se cierra", || office.state(2) == "Closed");

    office.stop();
    [master, a, b].into_iter().for_each(Terminal::disconnect);
    office.restart(print_to).unwrap();
    let [master, a, b] = office.staffed();
    master.open(3, 0.4);
    eventually("sigue tras reiniciar", || (volume(&a), volume(&b)) == (Some(0.2), Some(0.4)));
}

#[test]
fn a_pause_survives_a_restart() {
    let mut office = Office::open();
    let [master, a, b] = office.staffed();
    master.open(1, 0.5);
    eventually("se copia", || office.state(1) == "Open");
    office.change(pause(None, true)).unwrap();
    office.change(pause(None, true)).unwrap();
    // Lo abierto se sigue.
    master.with(|t| t.positions[0].sl = 3595.0);
    eventually("se mueve", || [&a, &b].iter().all(|x| x.with(|t| t.positions[0].sl == 3595.0)));
    master.close(1);
    eventually("se cierra", || office.state(1) == "Closed");
    office.stop();
    [master, a, b].into_iter().for_each(Terminal::disconnect);
    office.restart(print_to).unwrap();
    let [master, a, b] = office.staffed();
    master.open(2, 0.5);
    eventually("no se copia", || office.state(2) == "Discarded" && office.logged("en pausa"));
    // Se quita la general, pero no la de la segunda.
    office.change(pause(B, true)).unwrap();
    office.change(pause(None, false)).unwrap();
    sleep(Duration::from_millis(1_000)); // la siguiente se abre claramente después
    master.open(3, 0.5);
    eventually("solo en la primera", || office.state_in(A, 3) == "Open" && office.state_in(B, 3) == "Discarded");
    assert!(b.with(|t| t.positions.is_empty()) && a.with(|t| t.orders.len() == 1));
    let expected = [
        "Copiado en pausa: no se copian operaciones nuevas.",
        "Seguidora 2: en pausa. No copia operaciones nuevas.",
        "Copiado reanudado. Sigue en pausa: Seguidora 2.",
    ];
    assert_eq!([notices(&office, "opiado en pausa:"), notices(&office, "Seguidora 2: en"), notices(&office, "reanudado")].concat(), expected);
}

#[test]
fn a_new_symbol_needs_its_maximum_difference() {
    let office = Office::open();
    let [master, a, b] = office.staffed();
    for terminal in [&master, &a, &b] {
        terminal.with(|t| (t.symbols.push("EURUSD".into()), t.mute_symbols = true).0);
    }
    assert!(office.change(symbol("EURUSD", 0.0, &[])).unwrap_err().contains("diferencia máxima"));
    assert!(master.with(|t| t.asked == ["GOLD"]));
    office.change(symbol("EURUSD", 0.001, &[])).unwrap();
    assert_eq!(notices(&office, "EURUSD"), ["EURUSD añadido: diferencia máxima 0,001."]);
    // Se pide en el acto. Hasta que llegan sus datos no se copia, y se dice por qué.
    let terminals = [&master, &a, &b];
    eventually("se pide", || terminals.iter().all(|x| x.with(|t| t.asked == ["EURUSD", "GOLD"])));
    master.open_in("EURUSD", 1, 0.5);
    eventually("no se copia", || office.state(1) == "Discarded");
    assert!(office.logged("faltan los datos del símbolo"));
    for terminal in terminals {
        let specs = terminal.with(|t| t.specs());
        terminal.send(coordinator::protocol::line(&specs).trim_end());
    }
    sleep(Duration::from_millis(200));
    master.open_in("EURUSD", 2, 0.5);
    eventually("se copia", || office.state(2) == "Open");
    assert!(a.with(|t| t.positions[0].symbol == "EURUSD" && t.orders.len() == 1));
    // No espera a la siguiente foto de esa cuenta.
    b.with(|t| t.muted = true);
    sleep(Duration::from_millis(100));
    office.change(symbol("US30", 5.0, &[(B, "DJ30")])).unwrap();
    eventually("se pide sin foto", || b.with(|t| t.asked == ["EURUSD", "GOLD", "DJ30"]));
}

#[test]
fn a_symbol_with_another_name_in_a_slave_is_copied() {
    let office = Office::open();
    let [master, a, b] = office.staffed();
    a.with(|t| t.symbols = vec!["GOLD".into(), "XAUUSD.a".into()]);
    master.open(1, 0.5);
    eventually("se copia", || office.state(1) == "Open");
    office.change(symbol("GOLD", 0.5, &[(A, "XAUUSD.a")])).unwrap();
    assert_eq!(notices(&office, "GOLD:"), ["GOLD: diferencia máxima 0,50; en Seguidora 1 se llama XAUUSD.a."]);
    // La copia abierta conserva su nombre, y se sigue.
    eventually("se piden los dos", || a.with(|t| t.asked == ["XAUUSD.a", "GOLD"]));
    master.with(|t| t.positions[0].sl = 3595.0);
    eventually("se mueve", || [&a, &b].iter().all(|x| x.with(|t| t.positions[0].sl == 3595.0)));
    master.close(1);
    eventually("se cierra", || office.state(1) == "Closed");
    eventually("ya no hace falta", || a.with(|t| t.asked == ["XAUUSD.a"]));
    sleep(Duration::from_millis(200));
    master.open(2, 0.5);
    eventually("se copia con su nombre", || office.state(2) == "Open");
    let name = |x: &Terminal| x.with(|t| t.positions[0].symbol.clone());
    assert_eq!((name(&a).as_str(), name(&b).as_str()), ("XAUUSD.a", "GOLD"));
}

#[test]
fn if_the_file_cannot_be_written_nothing_changes() {
    let office = Office::open();
    let [master, a, b] = office.staffed();
    let before = fs::read_to_string(office.config()).unwrap();
    let read_only = |yes: bool| {
        let mut permissions = fs::metadata(office.config()).unwrap().permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        permissions.set_readonly(yes);
        fs::set_permissions(office.config(), permissions).unwrap();
    };
    read_only(true);
    let error = office.change(pause(None, true)).unwrap_err();
    assert!(error.contains("solo lectura") && error.contains("El copiado NO está en pausa"), "{error}");
    let error = office.change(pause(A, true)).unwrap_err();
    assert!(error.contains("Seguidora 1 NO está en pausa"), "{error}");
    let error = office.change(lot(A, multiplier(0.5))).unwrap_err();
    assert!(error.contains("No se ha cambiado nada") && !error.contains("pausa"), "{error}");
    read_only(false);
    // Alguien lo tiene abierto todo el rato: se insiste un poco y se contesta.
    let held = hold(office.config());
    let error = office.change(pause(None, true)).unwrap_err();
    assert!(error.contains("No se ha podido guardar") && error.contains("NO está en pausa"), "{error}");
    drop(held);
    assert_eq!(fs::read_to_string(office.config()).unwrap(), before);
    assert_eq!(notices(&office, "pausa").len() + notices(&office, "lote").len(), 0);
    master.open(1, 0.4);
    eventually("el motor sigue igual", || (volume(&a), volume(&b)) == (Some(0.4), Some(0.4)));
    // Y cuando se puede, se aplica. Si falla al reanudar, sigue en pausa y se dice.
    office.change(pause(None, true)).unwrap();
    read_only(true);
    let failures = [pause(None, false), pause(A, true)].map(|c| office.change(c).unwrap_err());
    office.change(pause(A, false)).unwrap(); // ya estaba así: no hay nada que guardar
    read_only(false);
    assert!(failures.iter().all(|e| e.contains("sigue en pausa") && !e.contains("NO está")), "{failures:?}");
}

#[test]
fn the_port_is_not_free_until_the_change_in_flight_is_saved() {
    let mut office = Office::open();
    let held = hold(office.config());
    thread::scope(|scope| {
        let office = &office;
        scope.spawn(move || office.change(lot(A, multiplier(0.5))));
        sleep(Duration::from_millis(50));
        office.coordinator.as_ref().unwrap().command("salir");
        scope.spawn(move || {
            sleep(Duration::from_millis(300));
            drop(held);
        });
        // Quien arranque ahora ya lee lo guardado.
        eventually("se libera", || TcpListener::bind(("127.0.0.1", office.port)).is_ok());
        assert!(fs::read_to_string(office.config()).unwrap().contains("factor = 0.5"));
    });
    office.coordinator.take().unwrap().wait().unwrap();
}

#[test]
fn a_slow_disk_does_not_delay_the_copies_and_no_change_is_lost() {
    let office = Office::open();
    let [master, a, b] = office.staffed();
    let held = hold(office.config());
    thread::scope(|scope| {
        let changes = [lot(A, multiplier(0.5)), lot(B, multiplier(0.25)), pause(B, true), pause(B, false)];
        let office = &office;
        let answers = changes.map(|change| {
            let answer = scope.spawn(move || office.change(change));
            sleep(Duration::from_millis(20)); // en ese orden
            answer
        });
        master.open(1, 0.4);
        eventually("se copia mientras se guarda", || office.state(1) == "Open");
        assert_eq!((volume(&a), volume(&b)), (Some(0.4), Some(0.4))); // aún no se ha aplicado nada
        assert!(answers.iter().all(|a| !a.is_finished()));
        drop(held);
        answers.into_iter().for_each(|a| a.join().unwrap().unwrap());
    });
    master.close(1);
    eventually("se cierra", || office.state(1) == "Closed");
    sleep(Duration::from_millis(1_000));
    master.open(2, 0.4);
    eventually("están los dos", || (volume(&a), volume(&b)) == (Some(0.2), Some(0.1)));
    let rules = Settings::parse(&fs::read_to_string(office.config()).unwrap()).unwrap().rules;
    assert_eq!([0, 1].map(|n: usize| rules.slaves[n].lot), [multiplier(0.5), multiplier(0.25)]);
    assert_eq!(rules.symbols, BTreeMap::from([("GOLD".into(), Price::new(0.3))]));
}
