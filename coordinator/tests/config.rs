//! El archivo de configuración: el ejemplo funciona y los errores se explican.

use coordinator::config::Settings;
use copier_core::*;

const EXAMPLE: &str = include_str!("../../config.example.toml");

fn valid() -> String {
    EXAMPLE.replace("cambia-este-texto", "mi clave")
}

#[test]
fn the_example_is_valid_once_the_key_is_changed() {
    let settings = Settings::parse(&valid()).unwrap();
    assert_eq!((settings.port, settings.key.as_str(), settings.currency.as_str()), (7800, "mi clave", "USD"));
    assert_eq!(settings.rules.master, AccountId(1001));
    assert_eq!(settings.servers[&AccountId(2002)], "Otro-Demo");
    let lots: Vec<_> = settings.rules.slaves.iter().map(|s| s.lot).collect();
    assert_eq!(lots, [LotMode::Same, LotMode::Multiplier(50_000_000)]);
    assert_eq!(settings.rules.symbols["XAUUSD"], Price(30_000_000));
    assert_eq!(settings.symbols_of(AccountId(1001)), ["XAUUSD"]);
    assert_eq!(settings.symbols_of(AccountId(2002)), ["XAUUSD.a"]);
}

#[test]
fn no_account_is_real_unless_marked() {
    assert!(Settings::parse(&valid()).unwrap().real.is_empty());
    let real = |from: &str| Settings::parse(&valid().replacen(from, &format!("{from}\nreal = true"), 1)).unwrap().real;
    assert_eq!(real("cuenta = 1001"), [AccountId(1001)].into());
    assert_eq!(real("cuenta = 2002"), [AccountId(2002)].into());
}

#[test]
fn mistakes_are_explained() {
    let cases = [
        ("clave_local = \"mi clave\"", "clave_local = \"cambia-este-texto\"", "clave_local"),
        ("cuenta = 2002", "cuenta = 2001", "dos veces"),
        ("cuenta = 2002", "cuenta = 1001", "dos veces"),
        ("factor = 0.5", "factor = 0", "factor"),
        ("factor = 0.5", "factor = -1", "factor"),
        ("desviacion_maxima = 0.30", "desviacion_maxima = 0", "desviacion_maxima"),
        ("desviacion_maxima = 0.30", "", "desviacion_maxima"),
        ("simbolos = { XAUUSD", "simbolos = { EURUSD", "EURUSD"),
        ("puerto = 7800", "peurto = 7800", "línea 5: nombre desconocido; se admiten: puerto, clave_local"),
        ("modo = \"mismo\"", "modo = \"otro\"", "valor desconocido; se admiten: mismo, multiplicador"),
        ("divisa = \"USD\"", "", "falta divisa"),
        ("puerto = 7800", "puerto = \"x\"", "línea 5: valor no válido; se espera un número"),
        ("cuenta = 2001", "cuenta = 2001\ncuenta = 2003", "repetido"),
        ("modo = \"mismo\"", "modo = \"mismo\", factor = 1", "sobra"),
    ];
    for (from, to, expected) in cases {
        assert!(valid().contains(from), "{from}");
        let error = Settings::parse(&valid().replace(from, to)).unwrap_err().to_string();
        assert!(error.contains(expected), "{to:?} -> {error}");
    }
}
