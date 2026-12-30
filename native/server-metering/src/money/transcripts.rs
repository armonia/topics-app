//! Claude Code transcripts: the calls of one file (`transcript-calls.ts`), the
//! usage of a session (`transcript-usage.ts`) and of a card with its children
//! (`dispatch-usage.ts`).

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;
use topics_server_core::rusqlite::{Connection, OptionalExtension};

use super::js::{self, column_text, filled, num, positive, to_number};
use super::ports::Workspace;
use super::pricing::api_call_cost_usd;
use super::project_calls::CallTokens;

#[cfg(unix)]
fn inode(meta: &std::fs::Metadata) -> u64 {
    std::os::unix::fs::MetadataExt::ino(meta)
}

#[cfg(not(unix))]
fn inode(_meta: &std::fs::Metadata) -> u64 {
    0
}

const READ_CHUNK: u64 = 1 << 20;

/// Reads `[from, size)` of a file in bounded steps and hands over every complete
/// line. `pending` holds the tail with no newline yet, kept as bytes: a step can
/// cut a character in two. Returns the position reached.
fn read_lines(file: &mut File, from: u64, size: u64, pending: &mut Vec<u8>, mut line: impl FnMut(&str)) -> u64 {
    let mut pos = from;
    let mut chunk = vec![0u8; READ_CHUNK.min(size.saturating_sub(from)) as usize];
    if file.seek(SeekFrom::Start(from)).is_err() {
        return pos;
    }
    while pos < size {
        let want = chunk.len().min((size - pos) as usize);
        let got = match file.read(&mut chunk[..want]) {
            Ok(0) | Err(_) => break,
            Ok(got) => got,
        };
        pos += got as u64;
        pending.extend_from_slice(&chunk[..got]);
        let Some(last) = pending.iter().rposition(|b| *b == b'\n') else { continue };
        for part in pending[..last].split(|b| *b == b'\n') {
            line(&String::from_utf8_lossy(part));
        }
        pending.drain(..=last);
    }
    pos
}

// ── transcript-calls ──

#[derive(Debug, Clone, PartialEq)]
pub struct TranscriptCall {
    pub ts: f64,
    pub tokens: CallTokens,
    pub model: Option<Arc<str>>,
    pub cwd: Option<Arc<str>>,
}

impl TranscriptCall {
    pub fn to_value(&self) -> Value {
        Value::Object(js::object([
            ("ts", num(self.ts)),
            ("model", self.model.as_deref().into()),
            ("cwd", self.cwd.as_deref().into()),
            ("tokens", self.tokens.to_value()),
        ]))
    }
}

/// Recent message ids a repeated block line is checked against.
const RECENT_IDS: usize = 32;
const MAX_TOKEN_COUNT: f64 = 4_294_967_295.0;
/// Calls the parsed transcripts may hold together; the least recently read go first.
const MAX_CACHED_CALLS: usize = 400_000;

#[derive(Default)]
struct Parsed {
    ino: u64,
    offset: u64,
    recent: VecDeque<String>,
    calls: Vec<TranscriptCall>,
    /// The models and folders of the file, a few: each call shares them.
    labels: Vec<Arc<str>>,
}

impl Parsed {
    fn label(&mut self, text: &str) -> Arc<str> {
        if let Some(known) = self.labels.iter().find(|l| ***l == *text) {
            return known.clone();
        }
        let label: Arc<str> = text.into();
        self.labels.push(label.clone());
        label
    }

    fn line(&mut self, text: &str) {
        if !text.contains("\"usage\"") {
            return;
        }
        let Some(o) = js::parse_json(text) else { return };
        let message = &o["message"];
        let u = &message["usage"];
        if o["type"] != "assistant" || !js::truthy(u) {
            return;
        }
        let id = [&message["id"], &o["uuid"]].into_iter().find(|v| !v.is_null()).filter(|v| js::truthy(v));
        if let Some(id) = id {
            let id = id.to_string();
            if self.recent.contains(&id) {
                return;
            }
            if self.recent.len() == RECENT_IDS {
                self.recent.pop_front();
            }
            self.recent.push_back(id);
        }
        let ts = js::parse_date(o["timestamp"].as_str().unwrap_or(""));
        if !ts.is_finite() {
            return;
        }
        let n = |v: &Value| v.as_f64().map_or(0.0, |v| js::round(positive(v)).min(MAX_TOKEN_COUNT));
        let model = filled(message["model"].as_str()).filter(|m| *m != "<synthetic>").map(|m| self.label(m));
        let cwd = filled(o["cwd"].as_str()).map(|c| self.label(c));
        self.calls.push(TranscriptCall {
            ts,
            model,
            cwd,
            tokens: CallTokens {
                input: n(&u["input_tokens"]),
                output: n(&u["output_tokens"]),
                cache_write: n(&u["cache_creation_input_tokens"]),
                cache_read: n(&u["cache_read_input_tokens"]),
                cache_write1h: n(&u["cache_creation"]["ephemeral_1h_input_tokens"]),
            },
        });
    }
}

/// What was already parsed of each transcript: a later read parses the appended
/// bytes alone.
#[derive(Default)]
pub struct TranscriptCalls {
    files: HashMap<PathBuf, Parsed>,
    /// Least recently read first.
    order: VecDeque<PathBuf>,
    held: usize,
}

impl TranscriptCalls {
    fn forget(&mut self, path: &Path) {
        if let Some(st) = self.files.remove(path) {
            self.held -= st.calls.len();
            self.order.retain(|p| p != path);
        }
    }

    /// One call per `message.id`, with the model and the `cwd` of its line.
    pub fn read(&mut self, path: &Path) -> Vec<TranscriptCall> {
        let opened = File::open(path).ok().and_then(|f| f.metadata().ok().map(|m| (f, m)));
        let Some((mut file, meta)) = opened.filter(|(_, m)| m.is_file()) else {
            self.forget(path);
            return Vec::new();
        };
        let size = meta.len();
        // Shrunk or replaced: start over.
        if self.files.get(path).is_some_and(|st| size < st.offset || inode(&meta) != st.ino) {
            self.forget(path);
        }
        let mut st = self.files.remove(path).unwrap_or_else(|| Parsed { ino: inode(&meta), ..Parsed::default() });
        self.held -= st.calls.len();
        self.order.retain(|p| p != path);

        if size != st.offset {
            let mut pending = Vec::new();
            let from = st.offset;
            let pos = read_lines(&mut file, from, size, &mut pending, |line| st.line(line));
            st.offset = pos - pending.len() as u64;
            // A last line with no newline counts when it is already a whole record.
            if !pending.is_empty() {
                let tail = String::from_utf8_lossy(&pending);
                if js::parse_json(&tail).is_some() {
                    st.line(&tail);
                    st.offset = pos;
                }
            }
        }
        let out = st.calls.clone();
        self.held += st.calls.len();
        self.files.insert(path.to_path_buf(), st);
        self.order.push_back(path.to_path_buf());
        while self.held > MAX_CACHED_CALLS && self.files.len() > 1 {
            let Some(oldest) = self.order.front().cloned() else { break };
            self.forget(&oldest);
        }
        out
    }
}

// ── transcript-usage ──

#[derive(Debug, Clone, Default, PartialEq)]
pub struct SessionUsage {
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub cache_write_tokens: f64,
    /// A subset of `cache_write_tokens`.
    pub cache_write1h_tokens: f64,
    pub cache_read_tokens: f64,
    /// input + output + cache write, deduplicated.
    pub billable_tokens: f64,
    /// Each call priced on its own; `None` once one could not be priced.
    pub cost_usd: Option<f64>,
    /// `(context tokens, model)` of the last call that consumed anything.
    pub last_call: Option<(f64, Option<String>)>,
}

impl SessionUsage {
    /// `ZERO_USAGE`.
    pub fn zero() -> Self {
        SessionUsage { cost_usd: Some(0.0), ..Self::default() }
    }

    pub fn to_value(&self) -> Value {
        let mut out = js::object([
            ("inputTokens", num(self.input_tokens)),
            ("outputTokens", num(self.output_tokens)),
            ("cacheWriteTokens", num(self.cache_write_tokens)),
            ("cacheWrite1hTokens", num(self.cache_write1h_tokens)),
            ("cacheReadTokens", num(self.cache_read_tokens)),
            ("billableTokens", num(self.billable_tokens)),
        ]);
        if let Some(cost) = self.cost_usd {
            out.insert("costUsd".into(), num(cost));
        }
        if let Some((tokens, model)) = &self.last_call {
            let call = js::object([("contextTokens", num(*tokens)), ("model", model.clone().into())]);
            out.insert("lastCall".into(), Value::Object(call));
        }
        Value::Object(out)
    }
}

const MAX_SEEN_IDS: usize = 8192;
const MAX_TRACKED_PATHS: usize = 128;

struct PathState {
    offset: u64,
    partial: Vec<u8>,
    seen: HashSet<String>,
    seen_order: VecDeque<String>,
    totals: SessionUsage,
}

impl PathState {
    fn new() -> Self {
        PathState { offset: 0, partial: Vec::new(), seen: HashSet::new(), seen_order: VecDeque::new(), totals: SessionUsage::zero() }
    }

    fn line(&mut self, text: &str) {
        if !text.contains("\"usage\"") {
            return;
        }
        let Some(j) = js::parse_json(text) else { return };
        let message = &j["message"];
        let u = &message["usage"];
        if !(u.is_object() || u.is_array()) {
            return;
        }
        let id = [&message["id"], &j["requestId"]].into_iter().find(|v| !v.is_null()).filter(|v| js::truthy(v));
        if let Some(id) = id {
            let id = id.to_string();
            if !self.seen.insert(id.clone()) {
                return;
            }
            self.seen_order.push_back(id);
            if self.seen.len() > MAX_SEEN_IDS {
                if let Some(first) = self.seen_order.pop_front() {
                    self.seen.remove(&first);
                }
            }
        }
        let count = |v: &Value| Some(to_number(v)).filter(|n| n.is_finite()).unwrap_or(0.0);
        let input = count(&u["input_tokens"]);
        let output = count(&u["output_tokens"]);
        let write = count(&u["cache_creation_input_tokens"]);
        let write1h = count(&u["cache_creation"]["ephemeral_1h_input_tokens"]);
        let read = count(&u["cache_read_input_tokens"]);
        let t = &mut self.totals;
        t.input_tokens += input;
        t.output_tokens += output;
        t.cache_write_tokens += write;
        t.cache_write1h_tokens += write1h;
        t.cache_read_tokens += read;
        let prompt = input + read + write;
        let model = message["model"].as_str();
        if prompt > 0.0 {
            t.last_call = Some((prompt, model.map(str::to_string)));
        }
        // A call that consumed nothing has no price to miss.
        let Some(cost) = t.cost_usd else { return };
        if input + output + write + read <= 0.0 {
            return;
        }
        let mut call = serde_json::Map::new();
        for (key, v) in [("input", input), ("output", output), ("cacheWrite", write), ("cacheWrite1h", write1h), ("cacheRead", read)] {
            call.insert(key.into(), num(v));
        }
        call.insert("fastMode".into(), (u["speed"] == "fast").into());
        t.cost_usd = api_call_cost_usd(model, &Value::Object(call)).map(|usd| cost + usd);
    }

    fn usage(&self) -> SessionUsage {
        let mut out = self.totals.clone();
        out.billable_tokens = out.input_tokens + out.output_tokens + out.cache_write_tokens;
        out
    }
}

/// The incremental reader of a session's usage.
#[derive(Default)]
pub struct TranscriptUsageReader {
    states: HashMap<PathBuf, PathState>,
    /// Oldest first.
    order: VecDeque<PathBuf>,
    bytes_read: u64,
}

impl TranscriptUsageReader {
    /// How much this reader has taken from disk since it was made: what a second
    /// question about the same file must not add to.
    pub fn bytes_read(&self) -> u64 {
        self.bytes_read
    }

    pub fn read(&mut self, path: &Path) -> SessionUsage {
        self.try_read(path).unwrap_or_else(SessionUsage::zero)
    }

    /// `None`: a file is there, it cannot be read, and nothing of it was ever
    /// counted. Zero would be a lie a difference is later taken from.
    pub fn try_read(&mut self, path: &Path) -> Option<SessionUsage> {
        let meta = match std::fs::metadata(path) {
            // What is not a file has no size to go by: on Windows a directory
            // says 0 and would pass for a transcript already read to the end.
            Ok(meta) if meta.is_file() => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                // A recreated file is read again from the start.
                self.states.remove(path);
                self.order.retain(|p| p != path);
                return Some(SessionUsage::zero());
            }
            _ => return self.states.get(path).filter(|s| s.offset > 0).map(PathState::usage),
        };
        if !self.states.contains_key(path) {
            self.states.insert(path.to_path_buf(), PathState::new());
            self.order.push_back(path.to_path_buf());
            if self.states.len() > MAX_TRACKED_PATHS {
                if let Some(oldest) = self.order.pop_front() {
                    self.states.remove(&oldest);
                }
            }
        }
        let state = self.states.get_mut(path)?;
        let size = meta.len();
        if size < state.offset {
            *state = PathState::new();
        }
        if size == state.offset {
            return Some(state.usage());
        }
        if let Ok(mut file) = File::open(path) {
            let mut partial = std::mem::take(&mut state.partial);
            let from = state.offset;
            state.offset = read_lines(&mut file, from, size, &mut partial, |line| state.line(line));
            state.partial = partial;
            self.bytes_read += state.offset - from;
        }
        (state.offset > 0).then(|| state.usage())
    }
}

// ── dispatch-usage ──

/// Component by component; a cost only while both sides have one.
pub fn add_usage(a: &SessionUsage, b: &SessionUsage) -> SessionUsage {
    SessionUsage {
        input_tokens: a.input_tokens + b.input_tokens,
        output_tokens: a.output_tokens + b.output_tokens,
        cache_write_tokens: a.cache_write_tokens + b.cache_write_tokens,
        cache_write1h_tokens: a.cache_write1h_tokens + b.cache_write1h_tokens,
        cache_read_tokens: a.cache_read_tokens + b.cache_read_tokens,
        billable_tokens: a.billable_tokens + b.billable_tokens,
        cost_usd: a.cost_usd.zip(b.cost_usd).map(|(a, b)| a + b),
        last_call: None,
    }
}

/// What a card's session and all its children consumed, never decreasing. One
/// instance per process: the ledger of dead children is memory.
#[derive(Default)]
pub struct DispatchUsageReader {
    /// parent session → its children in the order first read.
    ledger: HashMap<String, Vec<(String, SessionUsage)>>,
}

impl DispatchUsageReader {
    fn own(&self, db: &Connection, transcripts: &mut TranscriptUsageReader, session_key: &str) -> Option<SessionUsage> {
        let path = db
            .query_row("SELECT jsonl_path FROM claude_code_sessions WHERE session_key = ?", [session_key], |r| column_text(r, 0))
            .optional()
            .ok()?
            .flatten();
        match filled(path.as_deref()) {
            Some(path) => transcripts.try_read(Path::new(path)),
            None => Some(SessionUsage::zero()),
        }
    }

    pub fn read_children(
        &mut self,
        db: &Connection,
        workspace: &dyn Workspace,
        transcripts: &mut TranscriptUsageReader,
        session_key: &str,
    ) -> SessionUsage {
        self.children(db, workspace, transcripts, session_key).0
    }

    /// The children's total, and whether every one of them is known.
    fn children(
        &mut self,
        db: &Connection,
        workspace: &dyn Workspace,
        transcripts: &mut TranscriptUsageReader,
        session_key: &str,
    ) -> (SessionUsage, bool) {
        let mut known = true;
        let seen = self.ledger.entry(session_key.to_string()).or_default();
        let children = || {
            let mut stmt = db.prepare(
                "SELECT id, cwd, claude_session_id FROM terminal_sessions WHERE parent_session_key = ? AND claude_session_id IS NOT NULL",
            )?;
            let rows = stmt.query_map([session_key], |r| Ok((column_text(r, 0)?, column_text(r, 1)?, column_text(r, 2)?)))?;
            rows.collect::<topics_server_core::rusqlite::Result<Vec<_>>>()
        };
        for (id, cwd, sid) in children().unwrap_or_default() {
            let (Some(id), Some(cwd), Some(sid)) = (id, filled(cwd.as_deref()), filled(sid.as_deref())) else { continue };
            let Some(usage) = transcripts.try_read(&workspace.claude_transcript_path(cwd, sid)) else {
                known &= seen.iter().any(|(k, _)| *k == id);
                continue;
            };
            match seen.iter_mut().find(|(k, _)| *k == id) {
                // A rotated or unreadable transcript is worth what was known.
                Some((_, prev)) if usage.billable_tokens >= prev.billable_tokens => *prev = usage,
                Some(_) => {}
                None => seen.push((id, usage)),
            }
        }
        (seen.iter().fold(SessionUsage::zero(), |total, (_, u)| add_usage(&total, u)), known)
    }

    pub fn read(
        &mut self,
        db: &Connection,
        workspace: &dyn Workspace,
        transcripts: &mut TranscriptUsageReader,
        session_key: &str,
    ) -> SessionUsage {
        let own = self.own(db, transcripts, session_key).unwrap_or_else(SessionUsage::zero);
        add_usage(&own, &self.read_children(db, workspace, transcripts, session_key))
    }

    /// [`Self::read`] for whoever takes a difference: `None` while a part of the
    /// session cannot be read and was never counted.
    pub fn try_read(
        &mut self,
        db: &Connection,
        workspace: &dyn Workspace,
        transcripts: &mut TranscriptUsageReader,
        session_key: &str,
    ) -> Option<SessionUsage> {
        let own = self.own(db, transcripts, session_key);
        let (children, known) = self.children(db, workspace, transcripts, session_key);
        own.filter(|_| known).map(|own| add_usage(&own, &children))
    }

    /// Drops a parent at the end of its task.
    pub fn forget(&mut self, session_key: &str) {
        self.ledger.remove(session_key);
    }
}

#[cfg(test)]
mod unreadable_tests {
    use super::*;

    /// Zero for a transcript that is there and cannot be read made the whole
    /// history count again, as one turn, once it could.
    #[test]
    fn a_transcript_that_cannot_be_read_is_unknown_not_zero() {
        // A directory in the file's place: there, and never readable, even by root.
        let dir = std::env::temp_dir().join(format!("usage-unreadable-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("dir");
        let mut reader = TranscriptUsageReader::default();
        assert_eq!(reader.try_read(&dir), None);
        assert_eq!(reader.read(&dir), SessionUsage::zero());
        assert_eq!(reader.try_read(&dir.join("not-written-yet.jsonl")), Some(SessionUsage::zero()));
        std::fs::remove_dir_all(&dir).expect("removed");
    }
}
