//! Machine, usage and dashboards of the Topics server, without a transport.
//!
//! What is here answers from files, from the database and from the machine. The
//! routes of S7 that read the live state of other parts of the server (the
//! process registry, the hub's live reader, the waiting inbox, the wake
//! schedule, the MCP fleet) are not claimed: see `slice.rs`.

pub mod engine_log;
pub mod health;
pub mod heavy_slot;
pub mod js;
pub mod mail_rules;
pub mod pressure;
pub mod pricing;
pub mod quota;
pub mod slice;
pub mod stale;
pub mod time;
pub mod topics_check;
pub mod usage;

use std::collections::HashMap;
use std::path::PathBuf;

/// The environment Bun reads at each request, taken once by the host.
#[derive(Clone, Default)]
pub struct Env {
    pub vars: HashMap<String, String>,
    /// `os.homedir()`.
    pub user_home: PathBuf,
}

impl Env {
    pub fn from_process() -> Env {
        let vars: HashMap<String, String> = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect();
        let home = if cfg!(windows) { vars.get("USERPROFILE") } else { vars.get("HOME") };
        let user_home = home.map(PathBuf::from).unwrap_or_default();
        Env { vars, user_home }
    }

    pub fn get(&self, name: &str) -> Option<&str> {
        self.vars.get(name).map(String::as_str)
    }

    /// A variable that is there and not blank, trimmed (`env[name]?.trim() || …`).
    pub fn filled(&self, name: &str) -> Option<&str> {
        self.get(name).map(js::trim).filter(|v| !v.is_empty())
    }
}
