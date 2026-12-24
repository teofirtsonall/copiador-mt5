pub mod config;
mod engine;
mod notice;
pub mod probe;
pub mod protocol;
mod server;
mod store;

pub use engine::HELP;
pub use server::{Clock, Console, Coordinator, system_clock};

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
