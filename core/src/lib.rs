//! Reglas del copiador: qué se copia, volumen y estados.
//!
//! Sin red, disco ni reloj: [`step`] recibe el estado y un suceso, y devuelve el
//! estado nuevo y las acciones, que el coordinador ejecuta en orden.

mod changes;
mod copy;
mod link;
mod opening;
mod state;
mod types;

pub use state::{State, step};
pub use types::*;
