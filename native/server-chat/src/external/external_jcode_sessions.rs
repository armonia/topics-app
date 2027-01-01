//! `server/lib/external-jcode-sessions.ts`: the census of the jcode sessions,
//! one JSON file each, rewritten at the end of a turn.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::Value;
use topics_server_core::listing::{self, Listed};
use topics_server_core::paths;

use super::util::{js_trim, mtime_ms};
use crate::ports::{ExternalSession, SessionProjects};

/// `DEFAULT_ACTIVE_MS` and `DEFAULT_WINDOW_MS` of the Claude census.
pub const DEFAULT_ACTIVE_MS: f64 = 15.0 * 60_000.0;
pub const DEFAULT_WINDOW_MS: f64 = 8.0 * 60.0 * 60_000.0;

#[derive(Debug, Clone, Default)]
pub struct JcodeScan {
    pub sessions_dir: PathBuf,
    pub now_ms: f64,
    pub active_ms: Option<f64>,
    pub window_ms: Option<f64>,
    pub limit: Option<usize>,
    pub candidate_paths: Vec<String>,
    /// How old the dates of the files may be when another census read them.
    pub listing_max_age: Duration,
}

#[derive(Debug, Clone)]
struct Fields {
    id: Option<String>,
    cwd: Option<String>,
    pid: Option<f64>,
    status: String,
}

/// What each session file said, kept while its size and mtime stay.
type Parsed = HashMap<PathBuf, (f64, u64, Option<Fields>)>;

#[derive(Default)]
pub struct JcodeScanner {
    parsed: Mutex<Parsed>,
}

fn read_fields(path: &Path) -> Option<Fields> {
    let bytes = std::fs::read(path).ok()?;
    let d: Value = serde_json::from_str(&String::from_utf8_lossy(&bytes)).ok()?;
    // `d.id` on `null` throws in Bun and counts as unreadable.
    if d.is_null() {
        return None;
    }
    let text = |k: &str| d.get(k).and_then(Value::as_str);
    Some(Fields {
        id: text("id").map(str::to_string),
        cwd: text("working_dir").map(str::to_string),
        pid: d.get("last_pid").and_then(Value::as_f64),
        status: text("status").map(str::to_lowercase).unwrap_or_default(),
    })
}

/// The git branch of a directory, if it is a checkout.
fn branch_of(cwd: &str) -> Option<String> {
    let head = Path::new(cwd).join(".git").join("HEAD");
    let raw = std::fs::read(head).ok()?;
    js_trim(&String::from_utf8_lossy(&raw)).strip_prefix("ref: refs/heads/").map(str::to_string)
}

fn session_id_of(raw: &str) -> String {
    let name = raw.rsplit('/').next().unwrap_or(raw);
    name.strip_suffix(".json").unwrap_or(name).to_string()
}

impl JcodeScanner {
    /// Most recent first. `active` needs all three: jcode says so, the process
    /// answers, and there was movement recently.
    pub fn scan(&self, opts: &JcodeScan, projects: &dyn SessionProjects) -> Vec<ExternalSession> {
        let active_ms = opts.active_ms.unwrap_or(DEFAULT_ACTIVE_MS);
        let window_ms = opts.window_ms.unwrap_or(DEFAULT_WINDOW_MS);
        let dated = listing::shared(&opts.sessions_dir, opts.listing_max_age, || {
            let Ok(entries) = std::fs::read_dir(&opts.sessions_dir) else { return Vec::new() };
            entries
                .filter_map(|e| Some(e.ok()?.path()))
                .filter(|p| p.to_string_lossy().ends_with(".json"))
                .filter_map(|path| {
                    let ask = || std::fs::metadata(&path).ok().map(|meta| (mtime_ms(&meta), meta.len()));
                    let (mtime_ms, size) = listing::dated(&path, opts.now_ms - window_ms, opts.listing_max_age, ask)?;
                    Some(Listed { path, mtime_ms, size })
                })
                .collect()
        });
        let mut files: Vec<(PathBuf, f64, u64)> = dated
            .iter()
            .filter(|f| f.mtime_ms > 0.0 && opts.now_ms - f.mtime_ms <= window_ms)
            .map(|f| (f.path.clone(), f.mtime_ms, f.size))
            .collect();
        files.sort_by(|a, b| a.0.cmp(&b.0));
        files.sort_by(|a, b| b.1.total_cmp(&a.1));
        files.truncate(opts.limit.unwrap_or(200));

        let mut parsed = self.parsed.lock().unwrap_or_else(|p| p.into_inner());
        let in_window: HashSet<&PathBuf> = files.iter().map(|f| &f.0).collect();
        parsed.retain(|path, _| in_window.contains(path));

        let mut out = Vec::new();
        for (path, mtime, size) in &files {
            let fields = match parsed.get(path) {
                Some((m, s, fields)) if m == mtime && s == size => fields.clone(),
                _ => {
                    let fields = read_fields(path);
                    parsed.insert(path.clone(), (*mtime, *size, fields.clone()));
                    fields
                }
            };
            let Some(fields) = fields else { continue };
            let Some(cwd) = fields.cwd.filter(|c| !c.is_empty()) else { continue };
            let active = fields.status == "active" && fields.pid.is_some_and(|p| projects.is_alive(p)) && opts.now_ms - mtime <= active_ms;
            let project_path = projects.owning_project(&cwd, &opts.candidate_paths);
            out.push(ExternalSession {
                session_id: session_id_of(&fields.id.unwrap_or_else(|| paths::text(path))),
                branch: branch_of(&cwd),
                project_id: project_path.as_deref().map(|p| projects.project_id(p)),
                project_path,
                cwd,
                entrypoint: Some("jcode".into()),
                last_activity_ms: *mtime,
                state: if active { "active" } else { "idle" }.into(),
                transcript_path: paths::text(path),
            });
        }
        out
    }
}
