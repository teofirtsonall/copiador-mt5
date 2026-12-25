//! `config.toml` con el coordinador en marcha: cambia un valor y deja lo demás byte a byte.
//!
//! El archivo lleva la clave local: ningún error enseña lo que hay en él.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use copier_core::{AccountId, Config, LotMode, Price, SlaveConfig, UNIT};
use toml_edit::{DocumentMut, InlineTable, Item, Table, TableLike, Value};

use crate::Result;
use crate::config::{BOM, Settings};
use crate::panel::MAX_NAME;

const EDITED: &str = "Has cambiado config.toml. Reinicia el coordinador para aplicarlo.";
const UNKNOWN_FORM: &str = "config.toml está escrito de una forma que el coordinador no sabe cambiar. No se ha cambiado nada.";
/// Un antivirus o un editor pueden tener el archivo cogido un momento.
const INSIST: Duration = Duration::from_secs(1);
const INSIST_EVERY: Duration = Duration::from_millis(50);
const MAX_FACTOR: u64 = 100 * UNIT;
const MAX_DEVIATION: f64 = 1_000_000.0;

pub struct SettingsFile {
    path: PathBuf,
    /// Lo que se leyó o se escribió por última vez, y lo que dice.
    text: String,
    settings: Settings,
}

#[derive(Clone, Debug)]
pub enum Change {
    /// Sin cuenta, la pausa general.
    Pause { account: Option<AccountId>, paused: bool },
    Lot { account: AccountId, lot: LotMode },
    /// Lo añade si no estaba. `aliases` son todos sus otros nombres: en las demás seguidoras se llama igual.
    Symbol { name: String, max_deviation: f64, aliases: BTreeMap<AccountId, String> },
}

impl Change {
    /// La configuración con este cambio, o por qué no vale.
    fn over(&self, rules: &Config) -> std::result::Result<Config, String> {
        let mut rules = rules.clone();
        let slave = |rules: &mut Config, account: &AccountId, change: &dyn Fn(&mut SlaveConfig)| {
            let found = rules.slaves.iter_mut().find(|s| s.account == *account);
            found.map(change).ok_or_else(|| "Esa cuenta no es una seguidora.".to_string())
        };
        match self {
            Change::Pause { account: None, paused } => rules.paused = *paused,
            Change::Pause { account: Some(account), paused } => slave(&mut rules, account, &|s| s.paused = *paused)?,
            Change::Lot { lot: LotMode::Multiplier(factor), .. } if !(1..=MAX_FACTOR).contains(factor) => {
                return Err("El factor debe ser mayor que 0 y como mucho 100.".into());
            }
            Change::Lot { account, lot } => slave(&mut rules, account, &|s| s.lot = *lot)?,
            Change::Symbol { name, max_deviation, aliases } => {
                if !std::iter::once(name).chain(aliases.values()).all(|name| is_symbol(name)) {
                    return Err(format!("El nombre del símbolo debe tener de 1 a {MAX_NAME} letras, sin espacios al principio ni al final."));
                }
                let deviation = Price::new(*max_deviation);
                if deviation.0 <= 0 || *max_deviation > MAX_DEVIATION {
                    return Err("La diferencia máxima debe ser un número mayor que 0 y como mucho 1.000.000.".into());
                }
                rules.symbols.insert(name.clone(), deviation);
                rules.slaves.iter_mut().for_each(|s| _ = s.symbols.remove(name));
                for (account, alias) in aliases {
                    slave(&mut rules, account, &|s| _ = s.symbols.insert(name.clone(), alias.clone()))?;
                }
            }
        }
        Ok(rules)
    }
}

fn is_symbol(name: &str) -> bool {
    (1..=MAX_NAME).contains(&name.chars().count()) && name.trim() == name && !name.contains(char::is_control)
}

impl SettingsFile {
    pub fn open(path: &Path) -> Result<(SettingsFile, Settings)> {
        let shown = path.display();
        let text = fs::read_to_string(path).map_err(|e| format!("no se pudo leer {shown}: {e}"))?;
        let settings = Settings::parse(&text).map_err(|e| format!("{shown}: {e}"))?;
        Ok((SettingsFile { path: path.into(), text, settings: settings.clone() }, settings))
    }

    /// Guarda el cambio y devuelve la configuración que hay que aplicar. Si falla, no ha cambiado nada.
    /// Escribe en el disco y puede insistir un segundo: no se llama desde el hilo del motor.
    pub fn apply(&mut self, change: &Change) -> std::result::Result<Settings, String> {
        self.save(change).map_err(|error| error + &self.still(change))
    }

    fn save(&mut self, change: &Change) -> std::result::Result<Settings, String> {
        let settings = Settings { rules: change.over(&self.settings.rules)?, ..self.settings.clone() };
        let failed = |e: io::Error| format!("No se ha podido guardar config.toml ({e}). No se ha cambiado nada.");
        if settings == self.settings {
            return if insist(|| self.untouched()).map_err(failed)? { Ok(settings) } else { Err(EDITED.into()) };
        }
        // Se vuelve a leer como al arrancar: debe salir justo lo que se va a aplicar, con las mismas cuentas.
        let text = edit(&self.text, &self.settings.rules, &settings.rules).ok_or(UNKNOWN_FORM)?;
        if Settings::parse(&text).ok().as_ref() != Some(&settings) {
            return Err(UNKNOWN_FORM.into());
        }
        // `rename` lo sustituiría igual.
        if fs::metadata(&self.path).is_ok_and(|m| m.permissions().readonly()) {
            return Err("config.toml es de solo lectura. No se ha cambiado nada.".into());
        }
        let mut new = self.path.clone().into_os_string();
        new.push(".nuevo");
        let new = PathBuf::from(new);
        let replaced = insist(|| self.replace(&new, &text));
        if !matches!(replaced, Ok(true)) {
            let _ = fs::remove_file(&new); // lleva la clave
        }
        if !replaced.map_err(failed)? {
            return Err(EDITED.into());
        }
        (self.text, self.settings) = (text, settings.clone());
        Ok(settings)
    }

    /// Falso si el usuario lo ha cambiado, y entonces no se toca.
    fn replace(&self, new: &Path, text: &str) -> io::Result<bool> {
        let mut file = File::create(new)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        drop(file);
        Ok(self.untouched()? && fs::rename(new, &self.path).map(|()| true)?)
    }

    fn untouched(&self) -> io::Result<bool> {
        match fs::read(&self.path) {
            Ok(bytes) => Ok(bytes == self.text.as_bytes()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e),
        }
    }

    /// La pausa es un botón de seguridad: si falla, hay que decir si se sigue copiando.
    fn still(&self, change: &Change) -> String {
        let Change::Pause { account, paused } = change else { return String::new() };
        let rules = &self.settings.rules;
        let mut slaves = rules.slaves.iter().filter(|s| account.is_none_or(|a| a == s.account)).peekable();
        if slaves.peek().is_none() {
            return String::new();
        }
        let who = account.map_or("El copiado", |a| &self.settings.names[&a]);
        if slaves.all(|s| rules.paused || s.paused) {
            format!(" {who} sigue en pausa.")
        } else if *paused {
            format!(" {who} NO está en pausa: las operaciones nuevas se siguen copiando.")
        } else {
            String::new()
        }
    }
}

fn insist(mut attempt: impl FnMut() -> io::Result<bool>) -> io::Result<bool> {
    let started = Instant::now();
    loop {
        let result = attempt();
        if result.is_ok() || started.elapsed() >= INSIST {
            return result;
        }
        thread::sleep(INSIST_EVERY);
    }
}

// --- El texto ---

/// El texto con lo que cambia de `old` a `new`, que tienen las mismas cuentas. `None` si no se puede sin tocar lo demás.
fn edit(text: &str, old: &Config, new: &Config) -> Option<String> {
    let (bom, body) = text.strip_prefix(BOM).map_or(("", text), |body| (BOM, body));
    let mut document: DocumentMut = body.parse().ok()?;
    if with_endings(body, &document.to_string()) != body {
        return None;
    }
    let root = document.as_table_mut();
    if old.paused != new.paused {
        Part::table(root).pause(new.paused);
    }
    for (index, (old, new)) in old.slaves.iter().zip(&new.slaves).enumerate() {
        let mut slave = match root.get_mut("seguidora")? {
            Item::ArrayOfTables(slaves) => Part::table(slaves.get_mut(index)?),
            Item::Value(Value::Array(slaves)) => Part::inline(slaves.get_mut(index)?.as_inline_table_mut()?),
            _ => return None,
        };
        if old.paused != new.paused {
            slave.pause(new.paused);
        }
        if old.lot != new.lot {
            let mut lot = slave.part("lotaje")?;
            match new.lot {
                LotMode::Same => lot.set("modo", "mismo"),
                LotMode::Proportional => lot.set("modo", "proporcional"),
                LotMode::Multiplier(factor) => {
                    lot.set("modo", "multiplicador");
                    lot.set("factor", decimal(factor));
                }
            }
            if !matches!(new.lot, LotMode::Multiplier(_)) {
                lot.remove("factor");
            }
        }
        if old.symbols != new.symbols {
            if !slave.table.contains_key("simbolos") {
                slave.set("simbolos", InlineTable::new());
            }
            let mut symbols = slave.part("simbolos")?;
            old.symbols.keys().filter(|name| !new.symbols.contains_key(*name)).for_each(|name| symbols.remove(name));
            let changed = new.symbols.iter().filter(|(name, alias)| old.symbols.get(*name) != Some(alias));
            changed.for_each(|(name, alias)| symbols.set(name, alias.as_str()));
        }
    }
    for (name, deviation) in new.symbols.iter().filter(|(name, deviation)| old.symbols.get(*name) != Some(deviation)) {
        let deviation = decimal(deviation.0 as u64);
        let symbols = root.get_mut("simbolo")?;
        if let Some(mut symbol) = Part::of(symbols)?.part(name) {
            symbol.set("desviacion_maxima", deviation);
        } else if let Some(symbols) = symbols.as_table_mut().filter(|t| !t.is_dotted()) {
            let mut symbol = Table::new();
            symbol.insert("desviacion_maxima", deviation.into());
            symbols.insert(name, Item::Table(symbol));
        } else {
            Part::of(symbols)?.set(name, InlineTable::from_iter([("desviacion_maxima", deviation)]));
        }
    }
    Some(format!("{bom}{}", with_endings(body, &document.to_string())))
}

fn decimal(units: u64) -> f64 {
    units as f64 / UNIT as f64
}

/// Una tabla del archivo, con sus líneas o entre llaves.
struct Part<'a> {
    table: &'a mut dyn TableLike,
    inline: bool,
}

impl<'a> Part<'a> {
    fn table(table: &'a mut Table) -> Part<'a> {
        Part { table, inline: false }
    }

    fn inline(table: &'a mut InlineTable) -> Part<'a> {
        Part { table, inline: true }
    }

    fn of(item: &'a mut Item) -> Option<Part<'a>> {
        let inline = item.is_inline_table();
        Some(Part { table: item.as_table_like_mut()?, inline })
    }

    fn part(&mut self, key: &str) -> Option<Part<'_>> {
        Part::of(self.table.get_mut(key)?)
    }

    /// Conserva los espacios y el comentario que tenga al lado.
    fn set(&mut self, key: &str, value: impl Into<Value>) {
        let mut value = value.into();
        if let Some(old) = self.table.get_mut(key).and_then(Item::as_value_mut) {
            *value.decor_mut() = old.decor().clone();
            *old = value;
            return;
        }
        let end = self.take_end();
        self.table.insert(key, value.into());
        self.put_end(end);
    }

    fn remove(&mut self, key: &str) {
        let end = self.take_end();
        self.table.remove(key);
        self.put_end(end);
    }

    /// Al reanudar se quita, para que una versión anterior pueda leer el archivo, salvo si lleva un comentario.
    fn pause(&mut self, paused: bool) {
        let noted = |text: Option<&toml_edit::RawString>| text.and_then(|t| t.as_str()).is_some_and(|t| t.contains('#'));
        let key = self.table.key("pausada").is_some_and(|k| noted(k.leaf_decor().prefix()));
        let value = self.table.get("pausada").and_then(Item::as_value).is_some_and(|v| noted(v.decor().suffix()));
        if paused || key || value {
            self.set("pausada", paused);
        } else {
            self.remove("pausada");
        }
    }

    fn last(&mut self) -> Option<&mut Value> {
        self.table.iter_mut().last().and_then(|(_, item)| item.as_value_mut()).filter(|_| self.inline)
    }

    /// Entre llaves, lo que hay antes de la que cierra va con el último valor, sea cual sea.
    fn take_end(&mut self) -> Option<toml_edit::RawString> {
        let decor = self.last()?.decor_mut();
        let end = decor.suffix().cloned();
        decor.set_suffix("");
        end
    }

    fn put_end(&mut self, end: Option<toml_edit::RawString>) {
        if let Some((end, last)) = end.zip(self.last()) {
            last.decor_mut().set_suffix(end);
        }
    }
}

/// `toml_edit` escribe todos los saltos de línea como `\n` y siempre uno al final. Cada línea que sigue
/// igual recupera el suyo, y las nuevas llevan el de la anterior.
fn with_endings(old: &str, new: &str) -> String {
    let split = |line| {
        let bare = str::trim_end_matches(line, ['\r', '\n']);
        (bare, &line[bare.len()..])
    };
    let old_lines: Vec<(&str, &str)> = old.split_inclusive('\n').map(split).collect();
    let new_lines: Vec<&str> = new.lines().collect();
    // La mayor cantidad de líneas comunes desde cada par.
    let mut common = vec![vec![0; new_lines.len() + 1]; old_lines.len() + 1];
    for (i, (line, _)) in old_lines.iter().enumerate().rev() {
        for (j, new) in new_lines.iter().enumerate().rev() {
            common[i][j] = if line == new { 1 + common[i + 1][j + 1] } else { common[i + 1][j].max(common[i][j + 1]) };
        }
    }
    let mut ending = old_lines.first().map(|l| l.1).filter(|e| !e.is_empty()).unwrap_or("\n");
    let (mut text, mut i) = (String::new(), 0);
    for (j, line) in new_lines.iter().enumerate() {
        while i < old_lines.len() && old_lines[i].0 != *line && common[i + 1][j] >= common[i][j + 1] {
            ending = Some(old_lines[i].1).filter(|e| !e.is_empty()).unwrap_or(ending);
            i += 1;
        }
        if i < old_lines.len() && old_lines[i].0 == *line {
            ending = Some(old_lines[i].1).filter(|e| !e.is_empty()).unwrap_or(ending);
            i += 1;
        }
        text += line;
        text += ending;
    }
    if !old.ends_with('\n') {
        text.truncate(text.len() - ending.len().min(text.len()));
    }
    text
}
