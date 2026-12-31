//! The calls of a Claude Code transcript: `server/usage/transcript-calls.ts` (only
//! what `people` reads of it) and `findClaudeTranscript` of
//! `scripts/lib/usage/claude-transcript-path.ts`. A transcript grows by appending: a later
//! read parses only the new bytes.

use std::borrow::Cow;
use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::fs;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::Deserialize;
use serde_json::Value;

use crate::js;

/// How many recent message ids a repeated block line is checked against.
const RECENT_IDS: usize = 32;
/// Bytes of parsed calls kept across reads, as in Bun; past it the files read
/// longest ago are parsed again when asked.
const CACHED_BYTES: usize = 48 * 1024 * 1024;
/// Files read at once: a cold read waits on the disk more than on the processor.
const READS_AT_ONCE: usize = 8;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Tokens {
    pub input: f64,
    pub output: f64,
    pub cache_write: f64,
    pub cache_read: f64,
}

/// Packed: a week holds hundreds of thousands of them.
#[derive(Clone, Copy, Debug)]
pub struct Call {
    pub ts: i64,
    input: u32,
    output: u32,
    cache_write: u32,
    cache_read: u32,
}

impl Call {
    pub fn tokens(&self) -> Tokens {
        Tokens { input: self.input.into(), output: self.output.into(), cache_write: self.cache_write.into(), cache_read: self.cache_read.into() }
    }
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

/// What was parsed of one transcript, up to a byte. One call per `message.id`:
/// Claude Code writes one line per content block.
#[derive(Clone, Default)]
struct Calls {
    recent: VecDeque<String>,
    calls: Arc<Vec<Call>>,
    /// The byte after the last line counted.
    offset: u64,
    file: Identity,
}

impl Calls {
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
        let count = |name: &str| message.usage[name].as_f64().filter(|v| *v > 0.0).map_or(0, |v| js::round(v).min(f64::from(u32::MAX)) as u32);
        // Alone in here while it grows: whoever counted the last read is done with it, or keeps that.
        Arc::make_mut(&mut self.calls).push(Call {
            ts,
            input: count("input_tokens"),
            output: count("output_tokens"),
            cache_write: count("cache_creation_input_tokens"),
            cache_read: count("cache_read_input_tokens"),
        });
    }

    /// Parses the lines past `offset`, holding one of them at a time.
    fn catch_up(&mut self, file: fs::File) -> std::io::Result<()> {
        let mut reader = BufReader::with_capacity(256 * 1024, file);
        reader.seek(SeekFrom::Start(self.offset))?;
        let mut line = Vec::new();
        loop {
            line.clear();
            let read = reader.read_until(b'\n', &mut line)?;
            let whole = line.strip_suffix(b"\n");
            // A last line with no end yet counts when it is already a whole record.
            if read == 0 || (whole.is_none() && serde_json::from_slice::<serde::de::IgnoredAny>(&line).is_err()) {
                Arc::make_mut(&mut self.calls).shrink_to_fit();
                return Ok(());
            }
            self.line(&String::from_utf8_lossy(whole.unwrap_or(&line)));
            self.offset += read as u64;
        }
    }

    fn weight(&self) -> usize {
        self.calls.len() * std::mem::size_of::<Call>() + 2048
    }
}

/// A file replaced by another under the same name is parsed from its start.
#[derive(Clone, Copy, Default, PartialEq)]
struct Identity(u64);

impl Identity {
    fn of(meta: &fs::Metadata) -> Self {
        #[cfg(unix)]
        return Self(std::os::unix::fs::MetadataExt::ino(meta));
        #[cfg(not(unix))]
        Self(meta.created().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos() as u64))
    }
}

#[derive(Default)]
struct Files {
    /// What was parsed of each file, and in which read it was last asked.
    parsed: HashMap<PathBuf, (u64, Calls)>,
    reads: u64,
    bytes: usize,
}

#[derive(Default)]
pub struct Cache(Mutex<Files>);

impl Cache {
    fn kept(&self) -> MutexGuard<'_, Files> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The calls of one file; the lock is not held while it is read.
    pub fn read(&self, path: &Path) -> Arc<Vec<Call>> {
        let taken = {
            let mut files = self.kept();
            let taken = files.parsed.remove(path).map(|(_, calls)| calls);
            files.bytes -= taken.as_ref().map_or(0, Calls::weight);
            taken
        };
        let Ok(file) = fs::File::open(path) else { return Arc::default() };
        let Ok(meta) = file.metadata() else { return Arc::default() };
        let identity = Identity::of(&meta);
        let mut calls = taken.filter(|c| c.file == identity && c.offset <= meta.len()).unwrap_or(Calls { file: identity, ..Calls::default() });
        if calls.offset < meta.len() && calls.catch_up(file).is_err() {
            return Arc::default();
        }
        let answer = calls.calls.clone();
        let mut files = self.kept();
        files.reads += 1;
        files.bytes += calls.weight();
        let read = files.reads;
        if let Some((_, other)) = files.parsed.insert(path.to_path_buf(), (read, calls)) {
            files.bytes -= other.weight();
        }
        files.make_room(CACHED_BYTES);
        answer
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

impl Files {
    /// Lets the files read longest ago go, a tenth more than needed: the oldest
    /// are looked for once per round and not once per file.
    fn make_room(&mut self, limit: usize) {
        if self.bytes <= limit {
            return;
        }
        let mut oldest: Vec<(u64, PathBuf)> = self.parsed.iter().map(|(path, (read, _))| (*read, path.clone())).collect();
        oldest.sort_unstable();
        // The last one read stays, whatever it weighs.
        oldest.pop();
        for (_, path) in oldest {
            if self.bytes <= limit - limit / 10 {
                return;
            }
            self.bytes -= self.parsed.remove(&path).map_or(0, |(_, calls)| calls.weight());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_blocks_of_one_message_count_once() {
        let line = r#"{"type":"assistant","timestamp":"2026-01-01T00:00:00Z","message":{"id":"m","usage":{"input_tokens":3,"output_tokens":-1}}}"#;
        let mut read = Calls::default();
        [line, line, "{\"usage\": broken"].iter().for_each(|line| read.line(line));
        let calls = read.calls;
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].tokens(), Tokens { input: 3.0, ..Tokens::default() });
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
        let read: Vec<f64> = cache.read_all(&paths).iter().map(|calls| calls[0].tokens().input).collect();
        assert_eq!(read, [2.0, 1.0]);
        let _ = fs::remove_dir_all(&home);
    }

    /// A chat at work writes to its transcript all the time: each count parses what is new.
    #[test]
    fn a_file_that_grew_is_read_from_where_it_was_left() {
        let path = std::env::temp_dir().join(format!("usage-grows-{}.jsonl", std::process::id()));
        let line = |id: &str, tokens: u32| format!(r#"{{"type":"assistant","timestamp":"2026-01-01T00:00:00Z","message":{{"id":"{id}","usage":{{"input_tokens":{tokens}}}}}}}"#);
        let inputs = |calls: &[Call]| calls.iter().map(|c| c.input).collect::<Vec<_>>();
        let cache = Cache::default();
        fs::write(&path, format!("{}\n", line("a", 1))).unwrap();
        assert_eq!(inputs(&cache.read(&path)), [1]);
        // The first line changed under the same size: read again from its start, it would say 7.
        let half = line("b", 2);
        let (written, rest) = half.split_at(40);
        fs::write(&path, format!("{}\n{}\n{written}", line("a", 7), line("a", 1))).unwrap();
        assert_eq!(inputs(&cache.read(&path)), [1], "a block of a message already counted and half a line");
        let append = |text: &str| std::io::Write::write_all(&mut fs::OpenOptions::new().append(true).open(&path).unwrap(), text.as_bytes()).unwrap();
        append(rest);
        assert_eq!(inputs(&cache.read(&path)), [1, 2], "a whole record with no line end yet");
        append(&format!("\n{}\n", line("c", 3)));
        assert_eq!(inputs(&cache.read(&path)), [1, 2, 3]);
        fs::write(&path, format!("{}\n", line("d", 4))).unwrap();
        assert_eq!(inputs(&cache.read(&path)), [4], "shorter than what was read: from the start");
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn the_files_read_longest_ago_make_room() {
        let mut files = Files::default();
        for read in 1..=20 {
            let calls = Calls::default();
            files.bytes += calls.weight();
            files.parsed.insert(PathBuf::from(format!("{read}")), (read, calls));
        }
        files.make_room(10 * 2048);
        let mut left: Vec<u64> = files.parsed.values().map(|(read, _)| *read).collect();
        left.sort_unstable();
        assert_eq!(left, (12..=20).collect::<Vec<_>>());
        assert_eq!(files.bytes, 9 * 2048);
    }
}
