//! Public types and functions of the crate.
//!
//! Signatures first: a body still `todo!()` belongs to a module not yet written.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

// ---- licence (server/lib/licenza.ts) ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Plan {
    Free,
    Team,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Entitlement(pub Value);

pub fn verify_license_token(_token: &str, _options: &Value) -> Entitlement {
    todo!()
}

pub fn license_token_path(state_dir: &Path) -> PathBuf {
    state_dir.join("licenza.token")
}

// ---- secrets (server/lib/secret-store.ts) ----

pub type SecretMap = HashMap<String, String>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecretError(pub String);

pub trait SecretStore: Send + Sync {
    fn set(&self, name: &str, value: &str) -> Result<(), SecretError>;
    fn get(&self, name: &str) -> Result<Option<String>, SecretError>;
    fn delete(&self, name: &str) -> Result<(), SecretError>;
}

// ---- what goes out (server/lib/outbound-*.ts) ----

pub type EnvMap = HashMap<String, String>;

pub fn read_mail_config(_env: &EnvMap) -> Result<Value, String> {
    todo!()
}

pub fn google_write_summary(_parts: &Value) -> String {
    todo!()
}

// ---- integrations ----

pub fn discord_activity(_input: &Value) -> Value {
    todo!()
}

// ---- processes and terminals ----

pub fn live_work_rows(_input: &Value, _now_ms: i64, _ttl_ms: i64) -> Vec<Value> {
    todo!()
}

// ---- housekeeping ----

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TrashResult(pub Value);

pub fn move_to_trash(_path: &Path, _system: bool) -> Result<TrashResult, String> {
    todo!()
}

// ---- plan, views, panes ----

pub fn build_plan(_input: &Value, _now_ms: i64) -> Value {
    todo!()
}
