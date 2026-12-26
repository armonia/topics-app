//! `server/lib/claude-transcript-title.ts`: a session's current title from its
//! transcript, reading only what was appended since the last call (the reader of
//! `lib/incremental-jsonl-scan.ts`, which no crate offers yet).

use std::collections::VecDeque;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::Value;

use super::util::{is_js_space, js_trim, utf16_prefix};

const MAX_TITLE_LEN: usize = 80;
const CACHE_MAX: usize = 200;

#[derive(Debug, Clone, Default)]
struct Found {
    ai_title: Option<String>,
    last_prompt: Option<String>,
    first_user: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct State {
    offset: u64,
    carry: Vec<u8>,
    found: Found,
}

fn scan_line(found: &mut Found, line: &str) {
    let Ok(event) = serde_json::from_str::<Value>(js_trim(line)) else { return };
    // A prompt that begins with markup is plumbing of the harness.
    let typed = |text: &str| {
        let text = js_trim(text);
        (!text.is_empty() && !text.starts_with('<')).then(|| text.to_string())
    };
    match event.get("type").and_then(Value::as_str) {
        Some("ai-title") => {
            if let Some(title) = event.get("aiTitle").and_then(Value::as_str).map(js_trim).filter(|t| !t.is_empty()) {
                found.ai_title = Some(title.to_string());
            }
        }
        Some("last-prompt") => {
            if let Some(prompt) = event.get("lastPrompt").and_then(Value::as_str).and_then(typed) {
                found.last_prompt = Some(prompt);
            }
        }
        Some("user") if found.first_user.is_none() => {
            let text = match event.get("message").and_then(|m| m.get("content")) {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Array(blocks)) => blocks.iter().map(|b| b.get("text").and_then(Value::as_str).unwrap_or("")).collect::<Vec<_>>().join(" "),
                _ => String::new(),
            };
            found.first_user = typed(&text);
        }
        _ => {}
    }
}

fn choose(found: &Found) -> Option<String> {
    let chosen = found.ai_title.as_ref().or(found.last_prompt.as_ref()).or(found.first_user.as_ref())?;
    let flat = chosen.split(is_js_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    Some(utf16_prefix(&flat, MAX_TITLE_LEN).to_string())
}

/// One per process: the per-path state is kept for the 200 latest transcripts.
#[derive(Default)]
pub struct TitleScanner {
    cache: Mutex<VecDeque<(PathBuf, State)>>,
}

impl TitleScanner {
    /// `None` when the file is unreadable or carries nothing usable yet.
    pub fn title(&self, path: &Path) -> Option<String> {
        let mut file = std::fs::File::open(path).ok()?;
        let meta = file.metadata().ok()?;
        if !meta.is_file() {
            return None;
        }
        let size = meta.len();
        let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        let at = cache.iter().position(|(p, _)| p == path);
        let cached = at.and_then(|at| cache.get(at)).map(|(_, s)| s.clone());
        // First sight, or the file shrank: full rescan.
        let mut state = cached.filter(|s| size >= s.offset).unwrap_or_default();
        if size > state.offset {
            file.seek(SeekFrom::Start(state.offset)).ok()?;
            let mut combined = std::mem::take(&mut state.carry);
            let carried = combined.len();
            file.take(size - state.offset).read_to_end(&mut combined).ok()?;
            let read = combined.len() - carried;
            let keep_from = match combined.iter().rposition(|b| *b == b'\n') {
                Some(last) => {
                    for line in String::from_utf8_lossy(&combined[..last]).split('\n') {
                        scan_line(&mut state.found, line);
                    }
                    last + 1
                }
                None => 0,
            };
            state.carry = combined.split_off(keep_from);
            state.offset += read as u64;
            if let Some(at) = at {
                cache.remove(at);
            }
            cache.push_back((path.to_path_buf(), state.clone()));
            while cache.len() > CACHE_MAX {
                cache.pop_front();
            }
        }
        // A final line with no newline is read without being consumed.
        if !state.carry.is_empty() {
            let mut peek = state.found.clone();
            scan_line(&mut peek, &String::from_utf8_lossy(&state.carry));
            return choose(&peek);
        }
        choose(&state.found)
    }
}
