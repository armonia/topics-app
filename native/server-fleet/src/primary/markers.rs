//! The two marker files of a switch (`primary-switch-markers.ts`).

use std::io;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use topics_server_core::js;

use super::fsx;

pub const RETIRED_FILE: &str = "primary-retired.json";
pub const RESTORE_STATUS_FILE: &str = "primary-restore.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RetiredPhase {
    Fencing,
    Sent,
    Uncertain,
    PendingSetAside,
    SetAside,
}

impl RetiredPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            RetiredPhase::Fencing => "fencing",
            RetiredPhase::Sent => "sent",
            RetiredPhase::Uncertain => "uncertain",
            RetiredPhase::PendingSetAside => "pending-set-aside",
            RetiredPhase::SetAside => "set-aside",
        }
    }
}

/// Field order is the order on disk.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetiredState {
    pub epoch: i64,
    pub to_machine_id: String,
    pub to_name: Option<String>,
    pub at: String,
    pub phase: RetiredPhase,
}

pub fn read_retired(app_data_dir: &Path) -> Option<RetiredState> {
    let raw = fsx::read_json(&app_data_dir.join(RETIRED_FILE))?;
    let text = |key: &str| raw.get(key).and_then(Value::as_str);
    Some(RetiredState {
        epoch: raw.get("epoch").and_then(fsx::integer)?,
        to_machine_id: text("toMachineId").filter(|t| !t.is_empty())?.to_string(),
        to_name: text("toName").map(str::to_string),
        at: text("at").unwrap_or("").to_string(),
        // A phase this code does not know is read as the strictest one.
        phase: match text("phase") {
            Some("sent") => RetiredPhase::Sent,
            Some("pending-set-aside") => RetiredPhase::PendingSetAside,
            Some("set-aside") => RetiredPhase::SetAside,
            _ => RetiredPhase::Uncertain,
        },
    })
}

fn write_value(app_data_dir: &Path, file: &str, value: &Value) -> io::Result<()> {
    std::fs::create_dir_all(app_data_dir)?;
    fsx::write_atomic(&app_data_dir.join(file), js::stringify(value).as_bytes())
}

pub fn write_retired(app_data_dir: &Path, state: &RetiredState) -> io::Result<()> {
    write_value(app_data_dir, RETIRED_FILE, &serde_json::to_value(state)?)
}

/// The object on disk as it is, when it has an epoch, a hash and a known state.
pub fn read_restore_status(app_data_dir: &Path) -> Option<Map<String, Value>> {
    let raw = fsx::read_json(&app_data_dir.join(RESTORE_STATUS_FILE))?;
    fsx::integer(raw.get("epoch")?)?;
    raw.get("confirmSha256")?.as_str()?;
    matches!(raw.get("state")?.as_str()?, "committed" | "restored" | "failed").then(|| raw.as_object().cloned())?
}

/// `status` without `at`, in the order the keys are written.
pub fn write_restore_status(app_data_dir: &Path, mut status: Map<String, Value>, now: &str) -> io::Result<()> {
    status.insert("at".into(), Value::from(now));
    write_value(app_data_dir, RESTORE_STATUS_FILE, &Value::Object(status))
}

pub fn clear_restore_status(app_data_dir: &Path) -> io::Result<()> {
    fsx::remove_all(&app_data_dir.join(RESTORE_STATUS_FILE))
}

/// True when `secret` is the one whose hash the status carries; constant time.
pub fn confirms_restore(confirm_sha256: &str, secret: &str) -> bool {
    let a: String = Sha256::digest(secret.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    let b = confirm_sha256.as_bytes();
    a.len() == b.len() && a.bytes().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}
