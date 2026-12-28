//! El archivo TOML del usuario. Un error aquí impide arrancar y dice qué corregir.

use std::collections::{BTreeMap, BTreeSet};

use copier_core::{AccountId, Config, LotMode, Price, SlaveConfig, UNIT};
use serde::Deserialize;

use crate::Result;

/// Lo que el Bloc de notas puede poner al principio.
pub(crate) const BOM: &str = "\u{feff}";
const EXAMPLE_KEY: &str = "cambia-este-texto";
const MAX_SLAVES: usize = 10;

#[derive(Clone, Debug, PartialEq)]
pub struct Settings {
    pub port: u16,
    pub key: String,
    pub currency: String,
    /// Servidor de bróker esperado de cada cuenta.
    pub servers: BTreeMap<AccountId, String>,
    /// Las que pueden usarse con dinero de verdad.
    pub real: BTreeSet<AccountId>,
    /// Cómo se llama cada cuenta en el panel.
    pub names: BTreeMap<AccountId, String>,
    pub rules: Config,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct File {
    #[serde(default = "default_port")]
    puerto: u16,
    clave_local: String,
    divisa: String,
    /// La pausa general.
    #[serde(default)]
    pausada: bool,
    maestra: Master,
    seguidora: Vec<Slave>,
    simbolo: BTreeMap<String, Symbol>,
}

fn default_port() -> u16 {
    7800
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Master {
    nombre: Option<String>,
    cuenta: u64,
    #[serde(default)]
    real: bool,
    servidor: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Slave {
    nombre: Option<String>,
    cuenta: u64,
    #[serde(default)]
    real: bool,
    servidor: String,
    lotaje: Lot,
    #[serde(default)]
    simbolos: BTreeMap<String, String>,
    #[serde(default)]
    pausada: bool,
}

#[derive(Deserialize)]
#[serde(tag = "modo", rename_all = "lowercase", deny_unknown_fields)]
enum Lot {
    Mismo {},
    Multiplicador { factor: f64 },
    Proporcional {},
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Symbol {
    desviacion_maxima: f64,
}

/// Cero si no es un factor posible.
pub fn multiplier(factor: f64) -> LotMode {
    LotMode::Multiplier((factor * UNIT as f64).round() as u64)
}

/// Los errores de `toml` citan la línea, el nombre o el valor, y pueden ser la clave escrita donde no va.
fn explain(text: &str, error: &toml::de::Error) -> String {
    let error_text = error.message();
    let expected = error_text.rsplit_once("expected ").map_or("", |(_, expected)| expected);
    let accepted = || match expected.trim_start_matches("one of ").replace('`', "") {
        names if names.is_empty() => String::new(),
        names => format!("; se admiten: {names}"),
    };
    let message = if let Some(name) = error_text.strip_prefix("missing field ") {
        format!("falta {}", name.replace('`', "")) // lo dice el programa, no el archivo
    } else if error_text.starts_with("unknown field") && error_text.ends_with("there are no fields") {
        "sobra un nombre".into()
    } else if error_text.starts_with("unknown field") {
        format!("nombre desconocido{}", accepted())
    } else if error_text.starts_with("unknown variant") {
        format!("valor desconocido{}", accepted())
    } else if error_text.starts_with("invalid type") || error_text.starts_with("invalid value") {
        let kind = match expected {
            "a string" => "; se espera un texto entre comillas",
            "a boolean" => "; se espera true o false",
            "u16" | "u64" | "f64" => "; se espera un número",
            _ => "",
        };
        format!("valor no válido{kind}")
    } else if error_text.starts_with("duplicate") {
        "ese nombre está repetido".into()
    } else {
        "no está bien escrito: revisa las comillas, los corchetes y los signos".into()
    };
    // Lo que falta en el archivo señala su principio, o la tabla entera: ahí la línea no ayuda.
    let line = error.span().filter(|span| span.end > 0).and_then(|span| Some((text.get(..span.start)?, text.get(span)?)));
    match line.filter(|(_, wrong)| !wrong.trim_end().contains('\n')) {
        Some((before, _)) => format!("línea {}: {message}", before.matches('\n').count() + 1),
        None => message,
    }
}

impl Settings {
    pub fn parse(text: &str) -> Result<Settings> {
        let text = text.strip_prefix(BOM).unwrap_or(text);
        let file: File = toml::from_str(text).map_err(|e| explain(text, &e))?;
        if file.clave_local.trim().is_empty() || file.clave_local == EXAMPLE_KEY {
            return Err("clave_local: escribe un texto propio, distinto del ejemplo".into());
        }
        if file.seguidora.is_empty() || file.seguidora.len() > MAX_SLAVES {
            return Err(format!("debe haber entre 1 y {MAX_SLAVES} seguidoras").into());
        }

        let master = AccountId(file.maestra.cuenta);
        let mut servers = BTreeMap::from([(master, file.maestra.servidor)]);
        let mut real: BTreeSet<_> = file.maestra.real.then_some(master).into_iter().collect();
        let name = |given: Option<String>, default: String| given.filter(|n| !n.trim().is_empty()).unwrap_or(default);
        let mut names = BTreeMap::from([(master, name(file.maestra.nombre, "Maestra".into()))]);
        let mut slaves = Vec::new();
        for (number, slave) in (1..).zip(file.seguidora) {
            let account = AccountId(slave.cuenta);
            if servers.insert(account, slave.servidor).is_some() {
                return Err(format!("la cuenta {} aparece dos veces", account.0).into());
            }
            if slave.real {
                real.insert(account);
            }
            names.insert(account, name(slave.nombre, format!("Seguidora {number}")));
            if let Some(name) = slave.simbolos.keys().find(|name| !file.simbolo.contains_key(*name)) {
                return Err(format!("la cuenta {} usa {name}, que no tiene su apartado [simbolo.{name}]", account.0).into());
            }
            let lot = match slave.lotaje {
                Lot::Mismo {} => LotMode::Same,
                Lot::Proporcional {} => LotMode::Proportional,
                Lot::Multiplicador { factor } if factor > 0.0 && factor <= 100.0 => multiplier(factor),
                Lot::Multiplicador { factor } => {
                    return Err(format!("la cuenta {} tiene un factor no válido: {factor}", account.0).into());
                }
            };
            slaves.push(SlaveConfig { account, lot, symbols: slave.simbolos, paused: slave.pausada });
        }

        let mut symbols = BTreeMap::new();
        for (name, symbol) in file.simbolo {
            if !(symbol.desviacion_maxima > 0.0 && symbol.desviacion_maxima.is_finite()) {
                return Err(format!("{name}: desviacion_maxima debe ser mayor que cero").into());
            }
            symbols.insert(name, Price::new(symbol.desviacion_maxima));
        }
        Ok(Settings {
            port: file.puerto,
            key: file.clave_local,
            currency: file.divisa,
            servers,
            real,
            names,
            rules: Config { master, slaves, symbols, paused: file.pausada },
        })
    }

    /// Nombres de los símbolos copiables en esa cuenta.
    pub fn symbols_of(&self, account: AccountId) -> Vec<String> {
        self.rules.symbols.keys().map(|name| self.symbol_in(account, name).to_string()).collect()
    }

    /// Cómo se llama en esa cuenta un símbolo de la maestra.
    pub fn symbol_in<'a>(&'a self, account: AccountId, name: &'a str) -> &'a str {
        let slave = self.rules.slaves.iter().find(|s| s.account == account);
        slave.and_then(|s| s.symbols.get(name)).map_or(name, String::as_str)
    }
}
