//! `lib/codex-session.ts`: the rollout files Codex writes, one per thread,
//! under `sessions/YYYY/MM/DD/`.

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::UNIX_EPOCH;

use serde::Serialize;
use serde_json::Value;

use super::util::{entries, js_string, parse_iso_ms};

/// `$CODEX_HOME/sessions`, else `<homedir>/.codex/sessions`.
pub fn sessions_root(env: impl Fn(&str) -> Option<String>) -> PathBuf {
    let set = |key: &str| env(key).filter(|v| !v.is_empty());
    let home = match set("CODEX_HOME") {
        Some(home) => PathBuf::from(home),
        None => Path::new(&set("HOME").or_else(|| set("USERPROFILE")).unwrap_or_default()).join(".codex"),
    };
    home.join("sessions")
}

struct RolloutMeta {
    id: String,
    cwd: String,
    mtime_ms: f64,
    is_subagent: bool,
    originator: Option<String>,
    /// The root thread of the session.
    session_id: Option<String>,
}

/// Names of the directories (or files) in `dir`; links are neither.
fn names(dir: &Path, directories: bool) -> Vec<String> {
    let Ok(read) = fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<String> = read
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| if directories { t.is_dir() } else { t.is_file() }))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    out.sort();
    out
}

/// The day directories as (`YYYY/MM/DD`, path).
fn day_dirs(root: &Path) -> Vec<(String, PathBuf)> {
    let mut out = Vec::new();
    for y in names(root, true) {
        for m in names(&root.join(&y), true) {
            for d in names(&root.join(&y).join(&m), true) {
                out.push((format!("{y}/{m}/{d}"), root.join(&y).join(&m).join(&d)));
            }
        }
    }
    out
}

fn rollouts_in(dir: &Path) -> impl Iterator<Item = (String, PathBuf)> + '_ {
    names(dir, false).into_iter().filter(|f| f.starts_with("rollout-") && f.ends_with(".jsonl")).map(|f| {
        let path = dir.join(&f);
        (f, path)
    })
}

/// The first line, read without slurping the file; `None` past 64 KiB.
fn first_line(file: &Path) -> Option<String> {
    const MAX: u64 = 65_536;
    let mut bytes = Vec::new();
    fs::File::open(file).ok()?.take(MAX).read_to_end(&mut bytes).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    match text.find('\n') {
        Some(at) => Some(text[..at].to_string()),
        None => ((bytes.len() as u64) < MAX).then(|| text.into_owned()),
    }
}

fn mtime_ms(file: &Path) -> Option<f64> {
    let modified = fs::metadata(file).ok()?.modified().ok()?;
    Some(modified.duration_since(UNIX_EPOCH).map(|d| d.as_nanos() as f64 / 1e6).unwrap_or(0.0))
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn rollout_meta(file: &Path) -> Option<RolloutMeta> {
    let line = first_line(file)?;
    let record: Value = serde_json::from_str(&line).ok()?;
    let p = &record["payload"];
    if record["type"] != "session_meta" {
        return None;
    }
    Some(RolloutMeta {
        id: p["id"].as_str()?.to_string(),
        cwd: p["cwd"].as_str()?.to_string(),
        mtime_ms: mtime_ms(file)?,
        is_subagent: p["thread_source"] == "subagent" || truthy(&p["source"]["subagent"]),
        originator: p["originator"].as_str().map(str::to_string),
        session_id: p["session_id"].as_str().map(str::to_string),
    })
}

/// The interactive session most likely just started in `cwd`.
pub fn discover_session_id(root: &Path, cwd: &str, since_ms: f64, skew_ms: f64) -> Option<String> {
    let mut days = day_dirs(root);
    days.sort_by(|a, b| b.0.cmp(&a.0));
    let mut best: Option<RolloutMeta> = None;
    for (_, file) in days.iter().take(3).flat_map(|(_, dir)| rollouts_in(dir).collect::<Vec<_>>()) {
        let Some(meta) = rollout_meta(&file) else { continue };
        if meta.is_subagent || meta.originator.as_deref().is_some_and(|o| !o.is_empty() && o != "codex-tui") || meta.cwd != cwd || meta.mtime_ms < since_ms - skew_ms {
            continue;
        }
        if best.as_ref().is_none_or(|b| meta.mtime_ms > b.mtime_ms) {
            best = Some(meta);
        }
    }
    best.map(|m| m.id)
}

/// Rollout paths never change once written; a miss is not remembered.
static PATHS: LazyLock<Mutex<HashMap<String, PathBuf>>> = LazyLock::new(Default::default);

pub fn rollout_path(root: &Path, id: &str) -> Option<PathBuf> {
    if id.is_empty() {
        return None;
    }
    let cached = PATHS.lock().unwrap_or_else(|p| p.into_inner()).get(id).cloned();
    if let Some(path) = cached.filter(|p| p.exists()) {
        return Some(path);
    }
    let suffix = format!("-{id}.jsonl");
    let found = day_dirs(root).iter().find_map(|(_, dir)| rollouts_in(dir).find(|(name, _)| name.ends_with(&suffix)).map(|(_, path)| path))?;
    PATHS.lock().unwrap_or_else(|p| p.into_inner()).insert(id.to_string(), found.clone());
    Some(found)
}

/// The guard of a resume.
pub fn rollout_exists(root: &Path, id: &str) -> bool {
    rollout_path(root, id).is_some()
}

/// A file a sub-agent of the session patched.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SubagentFileChange {
    /// `<thread>:<item>:<index>`.
    pub id: String,
    pub path: String,
    pub kind: String,
}

/// The patches the sub-agents of `session_id` applied since `since_ms`: the
/// CLI's stdout only carries the primary thread's items.
pub fn read_subagent_file_changes(root: &Path, session_id: &str, since_ms: f64) -> Vec<SubagentFileChange> {
    let from_day = rollout_path(root, session_id)
        .and_then(|own| own.parent()?.strip_prefix(root).ok().map(|rel| rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/")))
        .unwrap_or_default();
    let mut files: Vec<PathBuf> = day_dirs(root)
        .into_iter()
        .filter(|(key, _)| *key >= from_day)
        .flat_map(|(_, dir)| rollouts_in(&dir).map(|(_, path)| path).collect::<Vec<_>>())
        .filter(|file| mtime_ms(file).is_some_and(|m| m >= since_ms))
        .collect();
    // The name starts with the thread's start time.
    files.sort();
    let mut out = Vec::new();
    for file in files {
        let Some(meta) = rollout_meta(&file) else { continue };
        if meta.session_id.as_deref() != Some(session_id) || meta.id == session_id {
            continue;
        }
        let Ok(bytes) = fs::read(&file) else { continue };
        for line in String::from_utf8_lossy(&bytes).split('\n') {
            if !line.contains("\"FileChange\"") {
                continue;
            }
            let Ok(record) = serde_json::from_str::<Value>(line) else { continue };
            let item = &record["payload"]["item"];
            if record["payload"]["type"] != "item_completed" || item["type"] != "FileChange" || item["status"] != "completed" {
                continue;
            }
            if !record["timestamp"].as_str().and_then(parse_iso_ms).is_some_and(|t| t as f64 >= since_ms) {
                continue;
            }
            let indexed: serde_json::Map<String, Value>;
            let changes = match &item["changes"] {
                Value::Object(map) => map,
                Value::Array(list) => {
                    indexed = list.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect();
                    &indexed
                }
                _ => continue,
            };
            for (i, (path, change)) in entries(changes).into_iter().enumerate() {
                out.push(SubagentFileChange {
                    id: format!("{}:{}:{i}", meta.id, js_string(item.get("id"))),
                    path: path.clone(),
                    kind: change["type"].as_str().unwrap_or("update").to_string(),
                });
            }
        }
    }
    out
}
