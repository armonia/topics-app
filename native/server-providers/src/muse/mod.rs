//! The Muse CLI (`muse exec`): `muse.ts`, `muse/{args,mcp-config,models}.ts`
//! and `mcp-inheritance.ts`.

pub mod args;
mod drive;
pub mod inheritance;
mod js;
pub mod mcp_config;
pub mod models;
pub mod ports;
pub mod provider;
pub mod store;
pub mod wire;

pub use drive::drive;
pub use provider::{MuseConfig, MuseProvider};

/// The environment of the server process, passed in so nothing reads it behind
/// a test's back.
pub type Env = std::collections::BTreeMap<String, String>;

/// The environment of this process, for the integration.
pub fn process_env() -> Env {
    std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect()
}
