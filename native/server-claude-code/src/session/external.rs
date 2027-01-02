//! `lib/external-claude-sessions.ts`: the census of the sessions Topics did not start.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;
use topics_server_core::listing::{self, Listed};
use topics_server_core::{js, paths};

use super::jsval;

pub const DEFAULT_ACTIVE_MS: f64 = 15.0 * 60_000.0;
pub const DEFAULT_WINDOW_MS: f64 = 8.0 * 60.0 * 60_000.0;
pub(crate) const TAIL_BYTES: u64 = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Serialize)]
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

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptFacts {
    pub cwd: Option<String>,
    pub branch: Option<String>,
    pub entrypoint: Option<String>,
    pub sidechain: bool,
    pub permission_mode: Option<String>,
}

fn filled<'a>(obj: &'a Value, key: &str) -> Option<&'a str> {
    obj.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// `parseTranscriptFacts`: from the last line back.
pub fn parse_transcript_facts(text: &str) -> TranscriptFacts {
    let mut f = TranscriptFacts::default();
    for line in text.rsplit('\n') {
        let line = jsval::trim(line);
        if !line.starts_with('{') {
            continue;
        }
        let Some(obj) = jsval::parse(line).filter(Value::is_object) else { continue };
        if f.permission_mode.is_none() {
            f.permission_mode = filled(&obj, "permissionMode").map(str::to_string);
        }
        if f.cwd.is_none() {
            // Rooted, as Node's `isAbsolute` reads it: on Windows `/srv` counts.
            if let Some(cwd) = obj.get("cwd").and_then(Value::as_str).filter(|c| Path::new(c).has_root()) {
                f.cwd = Some(cwd.to_string());
                f.sidechain = obj.get("isSidechain") == Some(&Value::Bool(true));
                f.branch = filled(&obj, "gitBranch").map(str::to_string).or(f.branch);
                f.entrypoint = filled(&obj, "entrypoint").map(str::to_string).or(f.entrypoint);
            }
        }
        if f.cwd.is_some() {
            if f.branch.is_some() && f.entrypoint.is_some() && f.permission_mode.is_some() {
                break;
            }
            f.branch = f.branch.or_else(|| filled(&obj, "gitBranch").map(str::to_string));
            f.entrypoint = f.entrypoint.or_else(|| filled(&obj, "entrypoint").map(str::to_string));
        }
    }
    f
}

pub(crate) fn inside(candidate: &str, dir: &str) -> bool {
    paths::is_inside(Path::new(candidate), Path::new(dir))
}

/// `resolveOwningProject`: the longest candidate that holds `cwd`.
pub fn resolve_owning_project(cwd: &str, candidates: &[String]) -> Option<String> {
    Owners::new(candidates).of(cwd)
}

/// [`resolve_owning_project`] for many folders: a census asks for thousands of transcripts
/// that lie in a few hundred folders, and the candidates are the same for all.
struct Owners {
    roots: Vec<String>,
    known: HashMap<String, Option<String>>,
}

impl Owners {
    fn new(candidates: &[String]) -> Self {
        let roots = candidates.iter().filter(|c| Path::new(c).has_root()).map(|raw| paths::text(&paths::resolve(raw))).collect();
        Self { roots, known: HashMap::new() }
    }

    fn of(&mut self, cwd: &str) -> Option<String> {
        if let Some(known) = self.known.get(cwd) {
            return known.clone();
        }
        let mut best: Option<&String> = None;
        for p in &self.roots {
            if inside(cwd, p) && best.is_none_or(|b| jsval::len(p) > jsval::len(b)) {
                best = Some(p);
            }
        }
        let best = best.cloned();
        self.known.insert(cwd.to_string(), best.clone());
        best
    }
}

/// `isTopicsOwnedSession`.
pub fn is_topics_owned_session(session_id: &str, cwd: &str, known: &HashSet<String>, worktree_root: &str) -> bool {
    known.contains(session_id) || (!worktree_root.is_empty() && inside(cwd, worktree_root))
}

#[derive(Debug, Clone, Copy)]
pub struct FileStat {
    pub mtime_ms: f64,
    pub size: u64,
}

pub trait ScanFs {
    fn readdir(&self, dir: &str) -> Vec<String> {
        let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
        entries.filter_map(Result::ok).map(|e| e.file_name().to_string_lossy().into_owned()).collect()
    }

    fn stat(&self, path: &str) -> Option<FileStat> {
        let meta = std::fs::metadata(path).ok()?;
        // `mtimeMs` as Node computes it: seconds and nanoseconds, in ms.
        let mtime = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
        Some(FileStat {
            mtime_ms: mtime.as_secs() as f64 * 1e3 + f64::from(mtime.subsec_nanos()) / 1e6,
            size: meta.len(),
        })
    }

    fn read_tail(&self, path: &str, bytes: u64) -> String {
        let read = || -> std::io::Result<String> {
            let mut file = std::fs::File::open(path)?;
            let size = file.metadata()?.len();
            let length = bytes.min(size);
            file.seek(SeekFrom::Start(size - length))?;
            let mut buf = Vec::new();
            file.take(length).read_to_end(&mut buf)?;
            Ok(String::from_utf8_lossy(&buf).into_owned())
        };
        read().unwrap_or_default()
    }
}

pub struct RealFs;
impl ScanFs for RealFs {}

pub struct ScanOptions<'a> {
    pub projects_dir: String,
    pub known_session_ids: &'a HashSet<String>,
    pub candidate_paths: &'a [String],
    pub project_id_for: &'a dyn Fn(&str) -> String,
    pub worktree_root: String,
    pub window_ms: f64,
    pub active_ms: f64,
    pub now_ms: f64,
    /// How old the dates of the transcripts may be when another census read them.
    pub listing_max_age: Duration,
    pub fs: &'a dyn ScanFs,
}

impl<'a> ScanOptions<'a> {
    /// The defaults of Bun for a home folder.
    pub fn new(home: &str, known: &'a HashSet<String>, candidates: &'a [String], id_for: &'a dyn Fn(&str) -> String) -> Self {
        Self {
            projects_dir: paths::text(&paths::join(Path::new(home), ".claude/projects")),
            known_session_ids: known,
            candidate_paths: candidates,
            project_id_for: id_for,
            worktree_root: paths::text(&paths::join(Path::new(home), ".topics/worktrees")),
            window_ms: DEFAULT_WINDOW_MS,
            active_ms: DEFAULT_ACTIVE_MS,
            now_ms: js::now_ms() as f64,
            listing_max_age: Duration::ZERO,
            fs: &RealFs,
        }
    }
}

type Facts = HashMap<String, (f64, u64, TranscriptFacts)>;

/// What a census no longer sees leaves at its end: the census is the bound.
static CACHE: Mutex<Option<Facts>> = Mutex::new(None);

fn cache() -> MutexGuard<'static, Option<Facts>> {
    CACHE.lock().unwrap_or_else(|p| p.into_inner())
}

/// Every transcript with its date, in the order of the folders.
fn transcripts(opts: &ScanOptions) -> Vec<Listed> {
    let mut found = Vec::new();
    for entry in opts.fs.readdir(&opts.projects_dir) {
        let dir = paths::join(Path::new(&opts.projects_dir), &entry);
        for file in opts.fs.readdir(&paths::text(&dir)) {
            if !file.ends_with(".jsonl") {
                continue;
            }
            let path = paths::join(&dir, &file);
            let ask = || opts.fs.stat(&paths::text(&path)).map(|st| (st.mtime_ms, st.size));
            let Some((mtime_ms, size)) = listing::dated(&path, opts.now_ms - opts.window_ms, opts.listing_max_age, ask) else { continue };
            found.push(Listed { path, mtime_ms, size });
        }
    }
    found
}

/// `scanExternalClaudeSessions`, newest first.
pub fn scan_external_claude_sessions(opts: &ScanOptions) -> Vec<ExternalSession> {
    let cutoff = opts.now_ms - opts.window_ms;
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut owners = Owners::new(opts.candidate_paths);
    let mut guard = cache();
    let cache = guard.get_or_insert_with(HashMap::new);
    for st in listing::shared(Path::new(&opts.projects_dir), opts.listing_max_age, || transcripts(opts)).iter() {
        if st.mtime_ms < cutoff || st.size == 0 {
            continue;
        }
        let file = st.path.file_name().map(|name| name.to_string_lossy()).unwrap_or_default();
        let Some(session_id) = file.strip_suffix(".jsonl").filter(|id| !id.is_empty()) else { continue };
        let transcript_path = paths::text(&st.path);
        seen.insert(transcript_path.clone());
        let facts = match cache.get(&transcript_path) {
            Some((m, s, facts)) if *m == st.mtime_ms && *s == st.size => facts.clone(),
            _ => {
                let facts = parse_transcript_facts(&opts.fs.read_tail(&transcript_path, TAIL_BYTES));
                cache.insert(transcript_path.clone(), (st.mtime_ms, st.size, facts.clone()));
                facts
            }
        };
        let Some(cwd) = facts.cwd.filter(|_| !facts.sidechain) else { continue };
        if is_topics_owned_session(session_id, &cwd, opts.known_session_ids, &opts.worktree_root) {
            continue;
        }
        let project_path = owners.of(&cwd);
        out.push(ExternalSession {
            session_id: session_id.to_string(),
            project_id: project_path.as_deref().filter(|p| !p.is_empty()).map(|p| (opts.project_id_for)(p)),
            project_path,
            cwd,
            branch: facts.branch,
            entrypoint: facts.entrypoint,
            last_activity_ms: st.mtime_ms,
            state: if opts.now_ms - st.mtime_ms <= opts.active_ms { "active" } else { "idle" },
            transcript_path,
        });
    }
    cache.retain(|path, _| seen.contains(path));
    out.sort_by(|a, b| b.last_activity_ms.total_cmp(&a.last_activity_ms));
    out
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    /// One project folder with an old transcript and a live one; says who was asked its date.
    struct Asked(RefCell<Vec<String>>);

    impl ScanFs for Asked {
        fn readdir(&self, dir: &str) -> Vec<String> {
            if dir.ends_with("project") { vec!["old.jsonl".into(), "live.jsonl".into()] } else { vec!["project".into()] }
        }
        fn stat(&self, path: &str) -> Option<FileStat> {
            let old = path.ends_with("old.jsonl");
            self.0.borrow_mut().push(if old { "old" } else { "live" }.into());
            Some(FileStat { mtime_ms: if old { 1.0 } else { 9.9e8 }, size: 0 })
        }
    }

    /// @covers PERF-IDLE-READS-01
    #[test]
    fn a_transcript_nobody_writes_is_not_asked_at_every_census() {
        let (known, fs) = (HashSet::new(), Asked(RefCell::default()));
        let id_for = |path: &str| path.to_string();
        let census = |max_age: Duration| {
            let mut opts = ScanOptions::new("/nowhere/census-asks", &known, &[], &id_for);
            (opts.now_ms, opts.window_ms, opts.listing_max_age, opts.fs) = (1e9, 1e8, max_age, &fs);
            scan_external_claude_sessions(&opts);
            std::thread::sleep(Duration::from_millis(3));
            fs.0.take()
        };
        // The listing itself is too old at every census: only the dates are spared.
        let soon = Duration::from_millis(1);
        assert_eq!(census(soon), ["old", "live"]);
        assert_eq!(census(soon), ["live"]);
        // Who cannot take an old answer asks them all.
        assert_eq!(census(Duration::ZERO), ["old", "live"]);
    }
}
