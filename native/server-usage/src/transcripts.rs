//! The calls of a Claude Code transcript: `server/usage/transcript-calls.ts` (only
//! what `people` reads of it) and `findClaudeTranscript` of
//! `server/lib/claude-transcript-path.ts`. A file is parsed again when its size or
//! its date changed; Bun parses only what was appended.

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use serde_json::Value;

use crate::js;

/// How many recent message ids a repeated block line is checked against.
const RECENT_IDS: usize = 32;
/// Parsed calls kept across reads; past it the cache starts over.
const CACHED_CALLS: usize = 500_000;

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

pub fn find(home: &Path, cwd: &str, session_id: &str) -> Option<PathBuf> {
    let root = home.join(".claude").join("projects");
    let file = format!("{session_id}.jsonl");
    let named = |dir: &str| root.join(project_dir_name(dir)).join(&file);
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
    fs::read_dir(&root).ok()?.flatten().map(|entry| entry.path().join(&file)).find(|p| p.exists())
}

/// One call per `message.id`: Claude Code writes one line per content block.
pub fn parse(text: &str) -> Vec<Call> {
    let mut recent: VecDeque<String> = VecDeque::with_capacity(RECENT_IDS);
    let mut calls = Vec::new();
    for line in text.split('\n') {
        if !line.contains("\"usage\"") {
            continue;
        }
        let Ok(o) = serde_json::from_str::<Value>(line) else { continue };
        let usage = &o["message"]["usage"];
        if o["type"] != "assistant" || !usage.is_object() {
            continue;
        }
        if let Some(id) = o["message"]["id"].as_str().or_else(|| o["uuid"].as_str()).filter(|id| !id.is_empty()) {
            if recent.iter().any(|seen| seen == id) {
                continue;
            }
            if recent.len() == RECENT_IDS {
                recent.pop_front();
            }
            recent.push_back(id.to_string());
        }
        let Some(ts) = o["timestamp"].as_str().and_then(js::date_parse) else { continue };
        let count = |name: &str| usage[name].as_f64().filter(|v| *v > 0.0).map_or(0.0, |v| js::round(v).min(f64::from(u32::MAX)));
        calls.push(Call {
            ts,
            tokens: Tokens {
                input: count("input_tokens"),
                output: count("output_tokens"),
                cache_write: count("cache_creation_input_tokens"),
                cache_read: count("cache_read_input_tokens"),
            },
        });
    }
    calls
}

/// The length and date of a file, and what was parsed of it then.
type Parsed = (u64, Option<SystemTime>, Arc<Vec<Call>>);

#[derive(Default)]
pub struct Cache(Mutex<HashMap<PathBuf, Parsed>>);

impl Cache {
    pub fn read(&self, path: &Path) -> Arc<Vec<Call>> {
        let Ok(meta) = fs::metadata(path) else { return Arc::default() };
        let (len, modified) = (meta.len(), meta.modified().ok());
        let mut cache = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((l, m, calls)) = cache.get(path) {
            if *l == len && *m == modified {
                return calls.clone();
            }
        }
        let Ok(bytes) = fs::read(path) else { return Arc::default() };
        let calls = Arc::new(parse(&String::from_utf8_lossy(&bytes)));
        if cache.values().map(|(_, _, c)| c.len()).sum::<usize>() > CACHED_CALLS {
            cache.clear();
        }
        cache.insert(path.to_path_buf(), (len, modified, calls.clone()));
        calls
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
}
