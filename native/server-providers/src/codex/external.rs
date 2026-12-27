//! `lib/external-codex-sessions.ts`: the Codex sessions of this computer that
//! Topics did not start.

use std::collections::HashSet;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;
use serde_json::Value;

use super::ports::CodexHost;
use super::util::trim;

/// The first line carries the base instructions: about 19 KiB.
const HEAD_BYTES: u64 = 64 * 1024;
const TAIL_BYTES: u64 = 16 * 1024;
/// `DEFAULT_ACTIVE_MS` and `DEFAULT_WINDOW_MS` of the external Claude sessions.
pub const DEFAULT_ACTIVE_MS: f64 = 15.0 * 60_000.0;
pub const DEFAULT_WINDOW_MS: f64 = 8.0 * 3_600_000.0;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSession {
    pub session_id: String,
    pub cwd: String,
    pub project_path: Option<String>,
    pub project_id: Option<String>,
    pub branch: Option<String>,
    pub entrypoint: Option<String>,
    pub last_activity_ms: f64,
    pub state: &'static str,
    pub transcript_path: String,
}

pub struct ScanOptions<'a> {
    pub sessions_dir: PathBuf,
    pub now_ms: f64,
    pub active_ms: f64,
    pub window_ms: f64,
    /// Sessions Topics already owns.
    pub known: HashSet<String>,
    pub candidate_paths: Vec<String>,
    pub project_id_for: &'a dyn Fn(&str) -> String,
    pub limit: usize,
}

impl<'a> ScanOptions<'a> {
    pub fn new(sessions_dir: PathBuf, project_id_for: &'a dyn Fn(&str) -> String) -> Self {
        Self {
            sessions_dir,
            now_ms: topics_server_core::js::now_ms() as f64,
            active_ms: DEFAULT_ACTIVE_MS,
            window_ms: DEFAULT_WINDOW_MS,
            known: HashSet::new(),
            candidate_paths: Vec::new(),
            project_id_for,
            limit: 200,
        }
    }
}

/// `~/.codex/sessions`: this scanner does not follow `CODEX_HOME`.
pub fn default_sessions_dir(home: &Path) -> PathBuf {
    home.join(".codex").join("sessions")
}

/// Filtered on each file's time: neither a directory's name nor its time say
/// when a session last spoke.
fn collect(dir: &Path, now: f64, window: f64, depth: u8, out: &mut Vec<(PathBuf, f64)>) {
    if depth > 4 {
        return;
    }
    let Ok(read) = fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = read.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let path = dir.join(entry.file_name());
        if entry.file_type().is_ok_and(|t| t.is_dir()) {
            collect(&path, now, window, depth + 1, out);
            continue;
        }
        if !entry.file_name().to_string_lossy().ends_with(".jsonl") {
            continue;
        }
        let Ok(meta) = fs::metadata(&path) else { continue };
        let Ok(modified) = meta.modified() else { continue };
        let mtime = modified.duration_since(UNIX_EPOCH).map(|d| d.as_nanos() as f64 / 1e6).unwrap_or(0.0);
        if meta.len() == 0 || now - mtime > window {
            continue;
        }
        out.push((path, mtime));
    }
}

fn read_end(path: &Path, bytes: u64, tail: bool) -> String {
    let read = || -> std::io::Result<Vec<u8>> {
        let mut file = fs::File::open(path)?;
        let size = file.metadata()?.len();
        let length = bytes.min(size);
        if tail {
            file.seek(SeekFrom::Start(size - length))?;
        }
        let mut buffer = Vec::new();
        file.take(length).read_to_end(&mut buffer)?;
        Ok(buffer)
    };
    read().map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default()
}

/// The JSON object lines of a chunk; a truncated one does not parse.
fn records<'a, I: Iterator<Item = &'a str> + 'a>(lines: I) -> impl Iterator<Item = Value> + 'a {
    lines.map(trim).filter(|l| l.starts_with('{')).filter_map(|l| serde_json::from_str::<Value>(l).ok())
}

pub fn scan_sessions(host: &dyn CodexHost, opts: &ScanOptions<'_>) -> Vec<ExternalSession> {
    let mut files = Vec::new();
    collect(&opts.sessions_dir, opts.now_ms, opts.window_ms, 0, &mut files);
    files.sort_by(|a, b| b.1.total_cmp(&a.1));
    let mut out = Vec::new();
    for (path, mtime) in files.into_iter().take(opts.limit) {
        let head = read_end(&path, HEAD_BYTES, false);
        let Some(meta) = records(head.split('\n')).find(|r| r["type"] == "session_meta") else { continue };
        let p = &meta["payload"];
        let Some(session_id) = p["session_id"].as_str().or_else(|| p["id"].as_str()).filter(|id| !id.is_empty()) else { continue };
        if opts.known.contains(session_id) {
            continue;
        }
        let tail = read_end(&path, TAIL_BYTES, true);
        let tail_cwd = records(tail.split('\n').rev()).find(|r| r["type"] == "turn_context" && r["payload"]["cwd"].is_string()).and_then(|r| r["payload"]["cwd"].as_str().map(str::to_string));
        let cwd = tail_cwd.or_else(|| p["cwd"].as_str().map(str::to_string)).unwrap_or_default();
        let project_path = if cwd.is_empty() { None } else { host.owning_project(&cwd, &opts.candidate_paths) };
        let finished = records(tail.split('\n').rev()).find(|r| r["type"] == "event_msg").is_some_and(|r| r["payload"]["type"] == "task_complete");
        out.push(ExternalSession {
            session_id: session_id.to_string(),
            project_id: project_path.as_deref().filter(|p| !p.is_empty()).map(opts.project_id_for),
            cwd,
            project_path,
            branch: None,
            entrypoint: Some(p["originator"].as_str().unwrap_or("codex").to_string()),
            last_activity_ms: mtime,
            state: if opts.now_ms - mtime <= opts.active_ms && !finished { "active" } else { "idle" },
            transcript_path: path.to_string_lossy().into_owned(),
        });
    }
    out
}
