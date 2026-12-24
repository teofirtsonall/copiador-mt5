//! El archivo TOML del usuario. Un error aquí impide arrancar y dice qué corregir.

use std::collections::BTreeMap;

use copier_core::{AccountId, Config, LotMode, Price, SlaveConfig, UNIT};
use serde::Deserialize;

use crate::Result;

const EXAMPLE_KEY: &str = "cambia-este-texto";
const MAX_SLAVES: usize = 10;

#[derive(Clone, Debug)]
pub struct Settings {
    pub port: u16,
    pub key: String,
    pub currency: String,
    /// Servidor de bróker esperado de cada cuenta.
    pub servers: BTreeMap<AccountId, String>,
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
    servidor: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Slave {
    nombre: Option<String>,
    cuenta: u64,
    servidor: String,
    lotaje: Lot,
    #[serde(default)]
    simbolos: BTreeMap<String, String>,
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

impl Settings {
    pub fn parse(text: &str) -> Result<Settings> {
        let file: File = toml::from_str(text)?;
        if file.clave_local.trim().is_empty() || file.clave_local == EXAMPLE_KEY {
            return Err("clave_local: escribe un texto propio, distinto del ejemplo".into());
        }
        if file.seguidora.is_empty() || file.seguidora.len() > MAX_SLAVES {
            return Err(format!("debe haber entre 1 y {MAX_SLAVES} seguidoras").into());
        }

        let master = AccountId(file.maestra.cuenta);
        let mut servers = BTreeMap::from([(master, file.maestra.servidor)]);
        let name = |given: Option<String>, default: String| given.filter(|n| !n.trim().is_empty()).unwrap_or(default);
        let mut names = BTreeMap::from([(master, name(file.maestra.nombre, "Maestra".into()))]);
        let mut slaves = Vec::new();
        for (number, slave) in (1..).zip(file.seguidora) {
            let account = AccountId(slave.cuenta);
            if servers.insert(account, slave.servidor).is_some() {
                return Err(format!("la cuenta {} aparece dos veces", account.0).into());
            }
            names.insert(account, name(slave.nombre, format!("Seguidora {number}")));
            if let Some(name) = slave.simbolos.keys().find(|name| !file.simbolo.contains_key(*name)) {
                return Err(format!("la cuenta {} usa {name}, que no tiene su apartado [simbolo.{name}]", account.0).into());
            }
            let lot = match slave.lotaje {
                Lot::Mismo {} => LotMode::Same,
                Lot::Proporcional {} => LotMode::Proportional,
                Lot::Multiplicador { factor } if factor > 0.0 && factor <= 100.0 => {
                    LotMode::Multiplier((factor * UNIT as f64).round() as u64)
                }
                Lot::Multiplicador { factor } => {
                    return Err(format!("la cuenta {} tiene un factor no válido: {factor}", account.0).into());
                }
            };
            slaves.push(SlaveConfig { account, lot, symbols: slave.simbolos, paused: false });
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
            names,
            rules: Config { master, slaves, symbols, paused: false },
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
