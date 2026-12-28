pub mod config;
mod engine;
pub mod file;
pub mod history;
pub mod manage;
pub mod notice;
pub mod panel;
pub mod probe;
pub mod protocol;
pub mod results;
mod server;
pub mod store;
pub mod view;

pub use engine::HELP;
pub use server::{Clock, Console, Coordinator, system_clock};

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
