//! The calls of a Claude Code transcript: `server/usage/transcript-calls.ts` (only
//! what `people` reads of it) and `findClaudeTranscript` of
//! `server/lib/claude-transcript-path.ts`. A file is parsed again when its size or
//! its date changed; Bun parses only what was appended.

use std::borrow::Cow;
use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::SystemTime;

use serde::Deserialize;
use serde_json::Value;

use crate::js;

/// How many recent message ids a repeated block line is checked against.
const RECENT_IDS: usize = 32;
/// Parsed calls kept across reads; past it the cache starts over.
const CACHED_CALLS: usize = 500_000;
/// Files read at once: a cold read waits on the disk more than on the processor.
const READS_AT_ONCE: usize = 8;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Tokens {
    pub input: f64,
    pub output: f64,
    pub cache_write: f64,
    pub cache_read: f64,
}

#[derive(Clone, Copy, Debug)]
pub struct Call {
    pub ts: i64,
    pub tokens: Tokens,
}

/// Every character that is not a letter or a digit becomes `-`, by UTF-16 unit.
pub fn project_dir_name(cwd: &str) -> String {
    cwd.encode_utf16()
        .map(|u| char::from_u32(u32::from(u)).filter(char::is_ascii_alphanumeric).unwrap_or('-'))
        .collect()
}

/// Where the transcripts are. A session filed under no expected folder is looked
/// for in every project: the folders are listed once, not once per session.
pub struct Finder {
    root: PathBuf,
    everywhere: Option<HashMap<OsString, PathBuf>>,
}

impl Finder {
    pub fn new(home: &Path) -> Self {
        Self { root: home.join(".claude").join("projects"), everywhere: None }
    }

    pub fn find(&mut self, cwd: &str, session_id: &str) -> Option<PathBuf> {
        let file = format!("{session_id}.jsonl");
        let named = |dir: &str| self.root.join(project_dir_name(dir)).join(&file);
        // The CLI files a session under the resolved folder; the one asked for may be a link.
        let resolved = fs::canonicalize(cwd).ok().map(|p| {
            let p = p.to_string_lossy().into_owned();
            // Windows: `canonicalize` adds the verbatim prefix, `realpath` does not.
            p.strip_prefix(r"\\?\").map(String::from).unwrap_or(p)
        });
        for dir in resolved.iter().map(String::as_str).chain([cwd]) {
            let candidate = named(dir);
            if candidate.exists() {
                return Some(candidate);
            }
        }
        let root = &self.root;
        self.everywhere.get_or_insert_with(|| list(root)).get(&OsString::from(file)).cloned()
    }
}

/// Every transcript by file name; the first folder listed wins, as in a search.
fn list(root: &Path) -> HashMap<OsString, PathBuf> {
    let mut found = HashMap::new();
    for folder in fs::read_dir(root).into_iter().flatten().flatten() {
        for file in fs::read_dir(folder.path()).into_iter().flatten().flatten() {
            if file.path().extension().is_some_and(|e| e == "jsonl") {
                found.entry(file.file_name()).or_insert_with(|| file.path());
            }
        }
    }
    found
}

/// The fields a call is made of. The content of the line, most of its bytes, is
/// skipped and never built.
#[derive(Deserialize)]
struct Line<'a> {
    #[serde(rename = "type", borrow)]
    kind: Option<Cow<'a, str>>,
    #[serde(default)]
    timestamp: Value,
    #[serde(default)]
    uuid: Value,
    message: Option<Message>,
}

#[derive(Deserialize)]
struct Message {
    #[serde(default)]
    id: Value,
    #[serde(default)]
    usage: Value,
}

/// One call per `message.id`: Claude Code writes one line per content block.
struct Calls {
    recent: VecDeque<String>,
    calls: Vec<Call>,
}

impl Calls {
    fn new() -> Self {
        Self { recent: VecDeque::with_capacity(RECENT_IDS), calls: Vec::new() }
    }

    fn line(&mut self, line: &str) {
        if !line.contains("\"usage\"") {
            return;
        }
        let Ok(o) = serde_json::from_str::<Line<'_>>(line) else { return };
        let Some(message) = o.message.filter(|m| m.usage.is_object()) else { return };
        if o.kind.as_deref() != Some("assistant") {
            return;
        }
        if let Some(id) = message.id.as_str().or_else(|| o.uuid.as_str()).filter(|id| !id.is_empty()) {
            if self.recent.iter().any(|seen| seen == id) {
                return;
            }
            if self.recent.len() == RECENT_IDS {
                self.recent.pop_front();
            }
            self.recent.push_back(id.to_string());
        }
        let Some(ts) = o.timestamp.as_str().and_then(js::date_parse) else { return };
        let count = |name: &str| message.usage[name].as_f64().filter(|v| *v > 0.0).map_or(0.0, |v| js::round(v).min(f64::from(u32::MAX)));
        self.calls.push(Call {
            ts,
            tokens: Tokens {
                input: count("input_tokens"),
                output: count("output_tokens"),
                cache_write: count("cache_creation_input_tokens"),
                cache_read: count("cache_read_input_tokens"),
            },
        });
    }
}

pub fn parse(text: &str) -> Vec<Call> {
    let mut calls = Calls::new();
    text.split('\n').for_each(|line| calls.line(line));
    calls.calls
}

/// `parse` of a file, holding one line of it at a time.
fn parse_file(path: &Path) -> std::io::Result<Vec<Call>> {
    let mut reader = BufReader::with_capacity(256 * 1024, fs::File::open(path)?);
    let (mut calls, mut line) = (Calls::new(), Vec::new());
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line)? == 0 {
            return Ok(calls.calls);
        }
        let bytes = line.strip_suffix(b"\n").unwrap_or(&line);
        calls.line(&String::from_utf8_lossy(bytes));
    }
}

/// The length and date of a file, and what was parsed of it then.
type Parsed = (u64, Option<SystemTime>, Arc<Vec<Call>>);

#[derive(Default)]
pub struct Cache(Mutex<HashMap<PathBuf, Parsed>>);

impl Cache {
    fn kept(&self) -> MutexGuard<'_, HashMap<PathBuf, Parsed>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The calls of one file; the lock is not held while it is read.
    pub fn read(&self, path: &Path) -> Arc<Vec<Call>> {
        let Ok(meta) = fs::metadata(path) else { return Arc::default() };
        let (len, modified) = (meta.len(), meta.modified().ok());
        if let Some((l, m, calls)) = self.kept().get(path) {
            if *l == len && *m == modified {
                return calls.clone();
            }
        }
        let Ok(calls) = parse_file(path) else { return Arc::default() };
        let calls = Arc::new(calls);
        let mut cache = self.kept();
        if cache.values().map(|(_, _, c)| c.len()).sum::<usize>() > CACHED_CALLS {
            cache.clear();
        }
        cache.insert(path.to_path_buf(), (len, modified, calls.clone()));
        calls
    }

    /// `read` of every file, several at once, answered in the order asked.
    pub fn read_all(&self, paths: &[&Path]) -> Vec<Arc<Vec<Call>>> {
        let next = AtomicUsize::new(0);
        let out: Vec<Mutex<Arc<Vec<Call>>>> = paths.iter().map(|_| Mutex::default()).collect();
        std::thread::scope(|scope| {
            for _ in 0..READS_AT_ONCE.min(paths.len()) {
                scope.spawn(|| loop {
                    let at = next.fetch_add(1, Ordering::Relaxed);
                    let Some((path, slot)) = paths.get(at).zip(out.get(at)) else { return };
                    let calls = self.read(path);
                    *slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = calls;
                });
            }
        });
        out.into_iter().map(|slot| slot.into_inner().unwrap_or_else(|poisoned| poisoned.into_inner())).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_blocks_of_one_message_count_once() {
        let line = r#"{"type":"assistant","timestamp":"2026-01-01T00:00:00Z","message":{"id":"m","usage":{"input_tokens":3,"output_tokens":-1}}}"#;
        let calls = parse(&format!("{line}\n{line}\n{{\"usage\": broken\n"));
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].tokens, Tokens { input: 3.0, ..Tokens::default() });
        assert_eq!(project_dir_name("/a/b_c.d 😀"), "-a-b-c-d---");
    }

    #[test]
    fn a_session_is_found_wherever_it_is_filed_and_read_in_the_order_asked() {
        let home = std::env::temp_dir().join(format!("usage-transcripts-{}", std::process::id()));
        let _ = fs::remove_dir_all(&home);
        let projects = home.join(".claude").join("projects");
        for (folder, id, tokens) in [("-work-alpha", "a", 1), ("-elsewhere", "b", 2)] {
            fs::create_dir_all(projects.join(folder)).unwrap();
            let line = format!(r#"{{"type":"assistant","timestamp":"2026-01-01T00:00:00Z","message":{{"content":[{{"usage":1}}],"usage":{{"input_tokens":{tokens}}}}}}}"#);
            fs::write(projects.join(folder).join(format!("{id}.jsonl")), line).unwrap();
        }
        let mut finder = Finder::new(&home);
        let found: Vec<PathBuf> = ["b", "gone", "a"].iter().filter_map(|id| finder.find("/work/alpha", id)).collect();
        let paths: Vec<&Path> = found.iter().map(PathBuf::as_path).collect();
        let cache = Cache::default();
        let read: Vec<f64> = cache.read_all(&paths).iter().map(|calls| calls[0].tokens.input).collect();
        assert_eq!(read, [2.0, 1.0]);
        let _ = fs::remove_dir_all(&home);
    }
}
