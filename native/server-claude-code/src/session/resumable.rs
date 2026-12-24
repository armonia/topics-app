//! `lib/resumable-claude-sessions.ts`: one project's sessions that no chat owns,
//! a page at a time. Blocking: call it off the async threads.

use std::cmp::Ordering;
use std::collections::{HashSet, VecDeque};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::Mutex;

use serde::Serialize;
use serde_json::Value;
use topics_server_core::{js, paths};

use super::external::{inside, parse_transcript_facts, FileStat, RealFs, ScanFs, TranscriptFacts, DEFAULT_ACTIVE_MS, TAIL_BYTES};
use super::jsval;
use crate::ports::session::Transcripts;

pub const RESUMABLE_PAGE: usize = 20;
const CACHE_MAX: usize = 500;
const PROMPT_TITLE_CHARS: usize = 80;

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct TranscriptTitle {
    pub title: Option<String>,
    pub source: Option<&'static str>,
}

/// `parseTranscriptTitle`: `/rename`, else the generated title, else the last question.
pub fn parse_transcript_title(text: &str) -> TranscriptTitle {
    let (mut custom, mut ai, mut prompt) = (None, None, None);
    for raw in text.split('\n') {
        let line = jsval::trim(raw);
        let wanted = ["custom-title", "ai-title", "last-prompt"].iter().any(|t| line.contains(&format!("\"type\":\"{t}\"")));
        if !line.starts_with('{') || !wanted {
            continue;
        }
        let Some(record) = jsval::parse(line) else { continue };
        let field = |k: &str| record.get(k).and_then(Value::as_str).map(jsval::trim).filter(|s| !s.is_empty()).map(str::to_string);
        match record.get("type").and_then(Value::as_str) {
            Some("custom-title") => custom = field("customTitle").or(custom),
            Some("ai-title") => ai = field("aiTitle").or(ai),
            Some("last-prompt") => prompt = field("lastPrompt").or(prompt),
            _ => {}
        }
    }
    let titled = |title: String, source| TranscriptTitle { title: Some(title), source: Some(source) };
    if let Some(t) = custom {
        return titled(t, "custom");
    }
    if let Some(t) = ai {
        return titled(t, "ai");
    }
    let Some(p) = prompt else { return TranscriptTitle::default() };
    let flat = p.split(jsval::is_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    let cut = if jsval::len(&flat) > PROMPT_TITLE_CHARS {
        format!("{}…", jsval::head(&flat, PROMPT_TITLE_CHARS - 1))
    } else {
        flat
    };
    titled(cut, "prompt")
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumableSession {
    pub session_id: String,
    pub title: Option<String>,
    pub title_source: Option<&'static str>,
    pub branch: Option<String>,
    pub cwd: String,
    pub last_activity_at: f64,
    pub active: bool,
    pub transcript_path: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ResumablePage {
    pub sessions: Vec<ResumableSession>,
    pub more: bool,
    pub cursor: Option<String>,
}

pub trait ResumableFs {
    fn readdir(&self, dir: &str) -> Vec<String> {
        ScanFs::readdir(&RealFs, dir)
    }
    fn stat(&self, path: &str) -> Option<FileStat> {
        ScanFs::stat(&RealFs, path)
    }
    fn read_tail(&self, path: &str, size: u64, bytes: u64) -> String {
        let read = || -> std::io::Result<String> {
            let mut file = std::fs::File::open(path)?;
            let start = size.saturating_sub(bytes);
            file.seek(SeekFrom::Start(start))?;
            let mut buf = Vec::new();
            file.take(size - start).read_to_end(&mut buf)?;
            Ok(String::from_utf8_lossy(&buf).into_owned())
        };
        read().unwrap_or_default()
    }
}

impl ResumableFs for RealFs {}

type Parsed = (TranscriptFacts, TranscriptTitle);

/// Least recently used first.
static CACHE: Mutex<VecDeque<(String, f64, u64, Parsed)>> = Mutex::new(VecDeque::new());

fn cached(path: &str, mtime_ms: f64, size: u64) -> Option<Parsed> {
    let mut cache = CACHE.lock().unwrap_or_else(|p| p.into_inner());
    let at = cache.iter().position(|e| e.0 == path && e.1 == mtime_ms && e.2 == size)?;
    let hit = cache.remove(at)?;
    let parsed = hit.3.clone();
    cache.push_back(hit);
    Some(parsed)
}

fn remember(path: &str, mtime_ms: f64, size: u64, parsed: Parsed) {
    let mut cache = CACHE.lock().unwrap_or_else(|p| p.into_inner());
    cache.retain(|e| e.0 != path);
    cache.push_back((path.to_string(), mtime_ms, size, parsed));
    while cache.len() > CACHE_MAX {
        cache.pop_front();
    }
}

/// `Number(s)` when it is finite.
fn number(s: &str) -> Option<f64> {
    let s = jsval::trim(s);
    if s.is_empty() {
        return Some(0.0);
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if s.len() > 2 && s.get(..2).is_some_and(|p| p.eq_ignore_ascii_case(prefix)) {
            return s.get(2..).and_then(|d| u64::from_str_radix(d, radix).ok()).map(|n| n as f64);
        }
    }
    // Rust also reads "inf" and "nan", which are not finite anyway.
    s.parse::<f64>().ok().filter(|n| n.is_finite())
}

fn parse_cursor(before: Option<&str>) -> Option<(f64, String)> {
    let before = before.filter(|b| !b.is_empty())?;
    let (mtime, id) = before.split_once(':').unwrap_or((before, ""));
    Some((number(mtime)?, id.to_string()))
}

fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

pub struct ListOptions<'a> {
    pub project_path: &'a str,
    pub owned_session_ids: &'a HashSet<String>,
    pub before: Option<&'a str>,
    pub page_size: usize,
    pub projects_dir: String,
    pub now_ms: f64,
    pub active_ms: f64,
    pub fs: &'a dyn ResumableFs,
    pub transcripts: &'a dyn Transcripts,
}

impl<'a> ListOptions<'a> {
    /// The defaults of Bun for a home folder.
    pub fn new(home: &str, project_path: &'a str, owned: &'a HashSet<String>, transcripts: &'a dyn Transcripts) -> Self {
        Self {
            project_path,
            owned_session_ids: owned,
            before: None,
            page_size: RESUMABLE_PAGE,
            projects_dir: paths::text(&paths::join(Path::new(home), ".claude/projects")),
            now_ms: js::now_ms() as f64,
            active_ms: DEFAULT_ACTIVE_MS,
            fs: &RealFs,
            transcripts,
        }
    }
}

/// `listResumableClaudeSessions`.
pub fn list_resumable_claude_sessions(opts: &ListOptions) -> ResumablePage {
    let fs = opts.fs;
    let prefix = opts.transcripts.claude_project_dir_name(opts.project_path);
    let cursor = parse_cursor(opts.before);

    struct Candidate {
        path: String,
        session_id: String,
        st: FileStat,
    }
    let mut candidates = Vec::new();
    for entry in fs.readdir(&opts.projects_dir) {
        if !entry.starts_with(&prefix) {
            continue;
        }
        let dir = paths::join(Path::new(&opts.projects_dir), &entry);
        for file in fs.readdir(&paths::text(&dir)) {
            let Some(session_id) = file.strip_suffix(".jsonl") else { continue };
            if session_id.is_empty() || opts.owned_session_ids.contains(session_id) {
                continue;
            }
            let path = paths::text(&paths::join(&dir, &file));
            let Some(st) = fs.stat(&path).filter(|st| st.size > 0) else { continue };
            candidates.push(Candidate { path, session_id: session_id.to_string(), st });
        }
    }
    candidates.sort_by(|a, b| b.st.mtime_ms.total_cmp(&a.st.mtime_ms).then_with(|| utf16_cmp(&a.session_id, &b.session_id)));
    if let Some((mtime, id)) = &cursor {
        candidates.retain(|c| c.st.mtime_ms < *mtime || (c.st.mtime_ms == *mtime && utf16_cmp(&c.session_id, id).is_gt()));
    }

    let mut sessions = Vec::new();
    let mut i = 0;
    while i < candidates.len() && sessions.len() < opts.page_size {
        let c = &candidates[i];
        i += 1;
        let (facts, title) = cached(&c.path, c.st.mtime_ms, c.st.size).unwrap_or_else(|| {
            let tail = fs.read_tail(&c.path, c.st.size, TAIL_BYTES);
            let parsed = (parse_transcript_facts(&tail), parse_transcript_title(&tail));
            remember(&c.path, c.st.mtime_ms, c.st.size, parsed.clone());
            parsed
        });
        let Some(cwd) = facts.cwd.filter(|cwd| !facts.sidechain && inside(cwd, opts.project_path)) else { continue };
        sessions.push(ResumableSession {
            session_id: c.session_id.clone(),
            title: title.title,
            title_source: title.source,
            branch: facts.branch,
            cwd,
            last_activity_at: c.st.mtime_ms,
            active: opts.now_ms - c.st.mtime_ms <= opts.active_ms,
            transcript_path: c.path.clone(),
        });
    }
    let more = i < candidates.len();
    let cursor = i
        .checked_sub(1)
        .and_then(|last| candidates.get(last))
        .filter(|_| more)
        .map(|c| format!("{}:{}", js::number(c.st.mtime_ms), c.session_id));
    ResumablePage { sessions, more, cursor }
}
