//! `server/digest/state.ts`: the last digest sent, kept on disk.

use std::io::Write;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DigestEntry {
    /// `G.K`, the number the person replies with.
    pub n: String,
    pub key: String,
    pub group: String,
    pub title: String,
    /// `decision`, `queued` or `info`.
    pub kind: String,
    pub source: String,
    pub signature: String,
    pub options: Vec<String>,
    pub recommended: Option<String>,
    pub task_id: Option<String>,
    pub project_id: Option<String>,
    pub ask_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DigestState {
    /// When it was sent (ISO).
    pub at: String,
    /// The local day it was sent on (`YYYY-MM-DD`).
    pub day: String,
    pub map: Vec<DigestEntry>,
    pub text: String,
}

fn entry(value: &Value) -> Option<DigestEntry> {
    let text = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_string);
    let options = value.get("options")?.as_array()?.iter().filter_map(|o| o.as_str().map(str::to_string)).collect();
    Some(DigestEntry {
        n: text("n")?,
        key: text("key")?,
        signature: text("signature")?,
        options,
        group: text("group").unwrap_or_default(),
        title: text("title").unwrap_or_default(),
        kind: text("kind").unwrap_or_default(),
        source: text("source").unwrap_or_default(),
        recommended: text("recommended"),
        task_id: text("taskId"),
        project_id: text("projectId"),
        ask_id: text("askId"),
    })
}

/// An unreadable or foreign file is read as "no digest sent".
pub fn read_digest_state(file: &Path) -> Option<DigestState> {
    let value: Value = serde_json::from_str(&String::from_utf8_lossy(&std::fs::read(file).ok()?)).ok()?;
    Some(DigestState {
        at: value.get("at")?.as_str()?.to_string(),
        day: value.get("day")?.as_str()?.to_string(),
        map: value.get("map")?.as_array()?.iter().filter_map(entry).collect(),
        text: value.get("text").and_then(Value::as_str).unwrap_or("").to_string(),
    })
}

/// Written whole through a temporary file, readable by its owner only.
pub fn write_digest_state(file: &Path, state: &DigestState) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut tmp = file.as_os_str().to_owned();
    tmp.push(".tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let text = serde_json::to_value(state).map(|v| topics_server_core::js::stringify(&v))?;
    options.open(&tmp)?.write_all(text.as_bytes())?;
    std::fs::rename(&tmp, file)
}
