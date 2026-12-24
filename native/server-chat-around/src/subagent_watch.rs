//! Delivering sub-agent results into the chat that launched them
//! (`server/lib/subagent-watch.ts`). Two roads: a completion event appearing in
//! the parent's JSONL transcript, and the exit of a spawned child terminal.

use std::collections::HashSet;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, UNIX_EPOCH};

use regex::Regex;
use serde_json::{json, Value};
use topics_server_core::js;

use crate::ports::{SubagentExit, SubagentHost, ExitWake};
use crate::pty_activity::{js_trim, utf16_prefix};

pub const DEFAULT_POLL_MS: u64 = 5_000;
pub const DEFAULT_WATCH_TIMEOUT_MS: i64 = 30 * 60_000;

pub struct WatcherOptions {
    /// `<app data>/agents/main/sessions` in production.
    pub transcript_dir: PathBuf,
    pub poll_interval_ms: u64,
    pub watch_timeout_ms: i64,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl WatcherOptions {
    pub fn new(app_data_dir: &Path) -> Self {
        Self {
            transcript_dir: app_data_dir.join("agents").join("main").join("sessions"),
            poll_interval_ms: DEFAULT_POLL_MS,
            watch_timeout_ms: DEFAULT_WATCH_TIMEOUT_MS,
            now: Arc::new(js::now_ms),
        }
    }
}

struct Watched {
    topic_id: String,
    session_key: String,
    /// `None` until found.
    path: Option<PathBuf>,
    byte_offset: u64,
    last_ino: u64,
    last_mtime_ns: u128,
    created_at: i64,
    delivered: HashSet<String>,
}

#[derive(Default)]
struct State {
    watched: Vec<Watched>,
    delivered_exits: HashSet<String>,
    polling: bool,
}

pub struct SubagentWatcher {
    host: Arc<dyn SubagentHost>,
    options: WatcherOptions,
    state: Mutex<State>,
}

/// The text of a `content` that is a string or an array of blocks.
pub fn extract_text_content(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .map(|b| b.get("text").map(joined).unwrap_or_default())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// A value as `Array.prototype.join` writes it.
fn joined(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => js::number(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(joined).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

const SPACE: &str = r"[\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";

static CHILD_KEY: LazyLock<Regex> = LazyLock::new(|| {
    let not_space = SPACE.replacen('[', "[^", 1);
    Regex::new(&format!(r"session_key:{SPACE}*(agent:{not_space}+)")).expect("constant pattern")
});
static CHILD_RESULT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<<<BEGIN_UNTRUSTED_CHILD_RESULT>>>(.*?)<<<END_UNTRUSTED_CHILD_RESULT>>>").expect("constant pattern"));
static TASK: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"task:{SPACE}*([^\n\r\u{{2028}}\u{{2029}}]+)")).expect("constant pattern"));

#[derive(Debug, Clone, Copy)]
struct Stat {
    size: u64,
    ino: u64,
    mtime_ns: u128,
}

fn stat(path: &Path) -> Option<Stat> {
    let meta = fs::metadata(path).ok()?;
    #[cfg(unix)]
    let ino = std::os::unix::fs::MetadataExt::ino(&meta);
    #[cfg(not(unix))]
    let ino = 0;
    let mtime_ns = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
    Some(Stat { size: meta.len(), ino, mtime_ns })
}

fn jsonl_names(dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    entries.flatten().filter_map(|e| e.file_name().into_string().ok()).filter(|n| n.ends_with(".jsonl")).collect()
}

impl SubagentWatcher {
    pub fn new(host: Arc<dyn SubagentHost>, options: WatcherOptions) -> Arc<Self> {
        Arc::new(Self { host, options, state: Mutex::default() })
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// By name (`<sessionId>-<slug>.jsonl`), else by the first line of the ten newest.
    fn find_session_jsonl(&self, session_key: &str) -> Option<PathBuf> {
        let dir = &self.options.transcript_dir;
        let slug = session_key.replace(':', "-");
        let names = jsonl_names(dir);
        if let Some(name) = names.iter().find(|n| n.contains(&slug)) {
            return Some(dir.join(name));
        }
        let mut recent: Vec<(u128, &String)> = names.iter().filter_map(|n| Some((stat(&dir.join(n))?.mtime_ns, n))).collect();
        recent.sort_by_key(|(mtime, _)| std::cmp::Reverse(*mtime));
        recent.into_iter().take(10).map(|(_, n)| dir.join(n)).find(|path| {
            fs::read(path).is_ok_and(|bytes| {
                let first = bytes.split(|b| *b == b'\n').next().unwrap_or_default();
                String::from_utf8_lossy(first).contains(session_key)
            })
        })
    }

    /// Starts watching a parent's transcript from its end, or pushes back the deadline.
    pub fn watch(self: &Arc<Self>, topic_id: &str, session_key: &str) {
        let now = (self.options.now)();
        {
            let mut state = self.lock();
            if let Some(already) = state.watched.iter_mut().find(|w| w.session_key == session_key) {
                already.created_at = now;
                return;
            }
        }
        let path = self.find_session_jsonl(session_key);
        let at = path.as_deref().and_then(stat);
        self.lock().watched.push(Watched {
            topic_id: topic_id.to_string(),
            session_key: session_key.to_string(),
            path,
            byte_offset: at.map_or(0, |s| s.size),
            last_ino: at.map_or(0, |s| s.ino),
            last_mtime_ns: at.map_or(0, |s| s.mtime_ns),
            created_at: now,
            delivered: HashSet::new(),
        });
        self.start_polling();
    }

    /// The timer, on the current tokio runtime; without one `poll_once` is the only tick.
    fn start_polling(self: &Arc<Self>) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let mut state = self.lock();
        if state.polling {
            return;
        }
        state.polling = true;
        let weak = Arc::downgrade(self);
        let every = Duration::from_millis(self.options.poll_interval_ms.max(1));
        runtime.spawn(async move {
            loop {
                tokio::time::sleep(every).await;
                let Some(watcher) = weak.upgrade() else { return };
                if !watcher.lock().polling {
                    return;
                }
                watcher.poll_once();
            }
        });
    }

    pub fn stop(&self) {
        self.lock().polling = false;
    }

    pub fn watched_count(&self) -> usize {
        self.lock().watched.len()
    }

    /// One polling round.
    pub fn poll_once(&self) {
        let now = (self.options.now)();
        let mut state = self.lock();
        let timeout = self.options.watch_timeout_ms;
        state.watched.retain(|w| now - w.created_at <= timeout);
        // Deliveries happen with the lock released: the host may call back.
        let mut found = Vec::new();
        for watched in &mut state.watched {
            if watched.path.is_none() {
                watched.path = self.find_session_jsonl(&watched.session_key);
            }
            let Some(path) = watched.path.clone() else { continue };
            let Some(st) = stat(&path) else { continue };
            let replaced = watched.last_ino != 0 && st.ino != watched.last_ino;
            let truncated = st.size < watched.byte_offset;
            let rewritten = watched.last_mtime_ns != 0 && st.mtime_ns > watched.last_mtime_ns && st.size <= watched.byte_offset;
            if replaced || truncated || rewritten {
                watched.byte_offset = 0;
            }
            watched.last_ino = st.ino;
            watched.last_mtime_ns = st.mtime_ns;
            if st.size == watched.byte_offset {
                continue;
            }
            let mut bytes = Vec::new();
            let read = fs::File::open(&path).and_then(|mut file| {
                file.seek(SeekFrom::Start(watched.byte_offset))?;
                file.take(st.size - watched.byte_offset).read_to_end(&mut bytes)
            });
            if read.is_err() {
                continue;
            }
            watched.byte_offset = st.size;
            let text = String::from_utf8_lossy(&bytes);
            let mut lines: Vec<&str> = text.split('\n').collect();
            if !text.ends_with('\n') {
                // The half line is read again whole. Its length is measured on the decoded text, as Bun does.
                if let Some(partial) = lines.pop() {
                    watched.byte_offset = watched.byte_offset.saturating_sub(partial.len() as u64);
                }
            }
            for line in lines {
                if js_trim(line).is_empty() {
                    continue;
                }
                let Ok(entry) = serde_json::from_str::<Value>(line) else { continue };
                if entry.is_null() {
                    continue;
                }
                let message = entry.get("message").filter(|m| truthy(m)).unwrap_or(&entry);
                let text = extract_text_content(message.get("content").unwrap_or(&Value::Null));
                if !text.contains("[Internal task completion event]") {
                    continue;
                }
                let child = CHILD_KEY
                    .captures(&text)
                    .and_then(|c| c.get(1))
                    .map(|m| m.as_str())
                    .unwrap_or_else(|| utf16_prefix(&text, 50));
                if !watched.delivered.insert(child.to_string()) {
                    continue;
                }
                let result = CHILD_RESULT
                    .captures(&text)
                    .and_then(|c| c.get(1))
                    .map(|m| js_trim(m.as_str()))
                    .filter(|r| !r.is_empty())
                    .unwrap_or("(sub-agent completed, no output recovered)")
                    .to_string();
                let task = TASK.captures(&text).and_then(|c| c.get(1)).map(|m| js_trim(m.as_str()).to_string()).unwrap_or_default();
                found.push((watched.session_key.clone(), watched.topic_id.clone(), result, task));
            }
        }
        if state.watched.is_empty() {
            state.polling = false;
        }
        drop(state);
        for (session_key, topic_id, result, task) in found {
            let about = if task.is_empty() { String::new() } else { format!(" ({})", utf16_prefix(&task, 80)) };
            let content = format!("📋 **Sub-agent result{about}:**\n\n{result}");
            let Ok(id) = self.host.append_assistant_message(&session_key, &content, None) else { continue };
            self.host.broadcast_to_all(json!({
                "type": "message:new", "sessionKey": session_key, "topicId": topic_id, "role": "assistant",
                "messageId": id, "content": content, "preview": utf16_prefix(&result, 100),
            }));
            self.host.bump_unread(&topic_id);
        }
    }

    /// The result as an assistant row with its card: the fallback of the wake, and
    /// the whole delivery when no wake is wired.
    fn write_result_row(&self, exit: &SubagentExit) -> Result<(), String> {
        let Some(mut topic) = self.host.topic_by_session_key(&exit.parent_session_key) else { return Ok(()) };
        let language = self.host.report_language();
        let body = self.host.exit_body(&exit.info, &language);
        let content = self.host.exit_message(&exit.info, &language);
        let card = self.host.result_card(&self.host.exit_result(&exit.info));
        let blocks = json!([{ "kind": "subagent-result", "results": [card] }]);
        let id = self.host.append_assistant_message(&exit.parent_session_key, &content, Some(&blocks))?;
        let topic_id = topic["id"].as_str().unwrap_or_default().to_string();
        self.host.broadcast_to_all(json!({
            "type": "message:new", "sessionKey": exit.parent_session_key, "topicId": topic["id"], "role": "assistant",
            "messageId": id, "content": content, "preview": utf16_prefix(&body, 100), "blocks": blocks,
        }));
        // The unread bump comes after `topic:updated`: the client applies them in order.
        if let Some(fields) = topic.as_object_mut() {
            fields.insert("updatedAt".into(), Value::String(js::iso_time((self.options.now)())));
        }
        self.host.save_topic(&topic)?;
        self.host.broadcast_to_all(json!({ "type": "topic:updated", "topic": topic }));
        self.host.bump_unread(&topic_id);
        Ok(())
    }

    /// A spawned child has exited: its result reaches the parent chat.
    pub fn deliver_exit(self: &Arc<Self>, exit: SubagentExit) -> Result<(), String> {
        if !exit.parent_session_key.starts_with("topic:") {
            return Ok(());
        }
        let result = self.host.exit_result(&exit.info);
        let key = self.host.result_key(&result);
        let settle = {
            let settle = exit.settle.clone();
            move || {
                if let Some(settle) = &settle {
                    settle()
                }
            }
        };
        let waking = self.host.can_wake();
        // With a wake wired the wake itself ignores a result already on its way.
        if !waking && !self.lock().delivered_exits.insert(key) {
            settle();
            return Ok(());
        }
        if self.host.topic_by_session_key(&exit.parent_session_key).is_none() {
            settle();
            return Ok(());
        }
        if waking {
            let me = self.clone();
            let (row, mark) = (exit.clone(), exit.mark_row_written.clone());
            self.host.request_wake(ExitWake {
                parent_session_key: exit.parent_session_key.clone(),
                result,
                write_row: Arc::new(move || me.write_result_row(&row)),
                settle: Arc::new(settle),
                row_written: exit.row_written,
                note_row_written: Arc::new(move || {
                    if let Some(mark) = &mark {
                        mark()
                    }
                }),
            });
            return Ok(());
        }
        self.write_result_row(&exit)?;
        settle();
        Ok(())
    }
}
