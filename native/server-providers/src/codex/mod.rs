//! The codex group: the provider, its CLI's files on disk and its walls.

pub mod args;
pub mod bin;
mod drive;
pub mod events;
pub mod external;
pub mod fake;
pub mod fork;
pub mod import;
pub mod login_watch;
pub mod models;
pub mod ports;
pub mod provider;
pub mod session;
pub mod title;
pub mod usage_limit;
pub mod usage_watch;
pub mod util;

pub use drive::drive;
pub use provider::{CodexConfig, CodexProvider, OWNED_TABLES};
