//! `lib/process-wait.ts`: wait for the end of a command once, server side.

use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{Map, Value};
use topics_server_core::js;

pub const WAIT_DEFAULT_TIMEOUT_MS: u64 = 120_000;
/// Under the 300 s an HTTP client gives a silent answer.
pub const WAIT_MAX_TIMEOUT_MS: u64 = 240_000;
pub const WAIT_POLL_MS: u64 = 250;

/// `Number(text)` for what a timeout can look like.
fn js_number(text: &str) -> f64 {
    let t = text.trim_matches(super::js_space);
    if t.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if t.len() > 2 && t.get(..2).is_some_and(|p| p.eq_ignore_ascii_case(prefix)) {
            return u64::from_str_radix(&t[2..], radix).map(|n| n as f64).unwrap_or(f64::NAN);
        }
    }
    if t.chars().any(|c| !matches!(c, '0'..='9' | '.' | 'e' | 'E' | '+' | '-')) {
        return if matches!(t, "Infinity" | "+Infinity") { f64::INFINITY } else { f64::NAN };
    }
    t.parse().unwrap_or(f64::NAN)
}

/// `clampWaitTimeout`.
pub fn clamp_wait_timeout(raw: &Value) -> u64 {
    let n = match raw {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => js_number(s),
        _ => f64::NAN,
    };
    if !n.is_finite() || n <= 0.0 {
        return WAIT_DEFAULT_TIMEOUT_MS;
    }
    (n.floor().max(1_000.0) as u64).min(WAIT_MAX_TIMEOUT_MS)
}

/// The common syntax errors in the words Bun's engine writes them.
fn bun_words(pattern: &str, error: &str) -> String {
    let unmatched_close = || {
        let mut open = 0i32;
        let mut chars = pattern.chars();
        while let Some(c) = chars.next() {
            match c {
                '\\' => drop(chars.next()),
                '(' => open += 1,
                ')' if open == 0 => return true,
                ')' => open -= 1,
                _ => {}
            }
        }
        false
    };
    match error {
        "Unbalanced parenthesis" if unmatched_close() => "unmatched parentheses".into(),
        "Unbalanced parenthesis" => "missing )".into(),
        "Unbalanced bracket" => "missing terminating ] for character class".into(),
        "Invalid atom character" if pattern.contains(['*', '+', '?']) => "nothing to repeat".into(),
        "Incomplete escape" if pattern.ends_with('\\') => "\\ at end of pattern".into(),
        other => other.to_string(),
    }
}

/// `compileUntil`: the pattern is JavaScript's, written by a model.
pub fn compile_until(pattern: &Value) -> Result<Option<regress::Regex>, String> {
    let Some(pattern) = pattern.as_str().filter(|p| !p.is_empty()) else { return Ok(None) };
    regress::Regex::with_flags(pattern, "i")
        .map(Some)
        .map_err(|e| format!("until: not a valid regular expression (Invalid regular expression: {})", bun_words(pattern, &e.to_string())))
}

#[derive(Debug, Clone, Default)]
pub struct WaitSlice {
    pub output: String,
    /// The last line without a newline: matched, never accumulated.
    pub pending: Option<String>,
    pub offset: u64,
    pub done: bool,
    pub status: String,
    pub exit_code: Option<i64>,
    pub truncated_lines: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WaitOutcome {
    /// `exit`, `match` or `timeout`.
    pub reason: &'static str,
    pub output: String,
    pub offset: u64,
    pub status: String,
    pub exit_code: Option<i64>,
    pub waited_ms: i64,
    pub truncated_lines: u64,
}

impl WaitOutcome {
    /// The object Bun answers, keys in its order.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("reason".into(), self.reason.into());
        out.insert("output".into(), self.output.clone().into());
        out.insert("offset".into(), self.offset.into());
        out.insert("status".into(), self.status.clone().into());
        if let Some(code) = self.exit_code {
            out.insert("exitCode".into(), code.into());
        }
        out.insert("waitedMs".into(), self.waited_ms.into());
        out.insert("truncatedLines".into(), self.truncated_lines.into());
        Value::Object(out)
    }
}

pub trait Clock: Send {
    fn now_ms(&mut self) -> i64 {
        js::now_ms()
    }
    fn sleep(&mut self, ms: u64) -> impl Future<Output = ()> + Send {
        tokio::time::sleep(Duration::from_millis(ms))
    }
}

pub struct WallClock;
impl Clock for WallClock {}

/// `awaitProcess`: stops at the first of exit, a match of `until`, or the deadline.
pub async fn await_process(
    mut read: impl FnMut(u64) -> WaitSlice + Send,
    offset: u64,
    until: Option<&regress::Regex>,
    timeout_ms: u64,
    poll_ms: u64,
    clock: &mut impl Clock,
) -> WaitOutcome {
    let started = clock.now_ms();
    let mut cursor = offset;
    let mut acc = String::new();
    let mut truncated = 0;
    let mut drained = false;
    loop {
        let slice = read(cursor);
        cursor = slice.offset;
        acc.push_str(&slice.output);
        truncated += slice.truncated_lines;
        let pending = slice.pending.unwrap_or_default();
        let matched = until.is_some_and(|re| re.find(&format!("{acc}{pending}")).is_some());
        let reason = if matched {
            "match"
        } else if slice.done {
            // One more round: the readers may not have emptied the last chunk.
            if !drained {
                drained = true;
                clock.sleep(poll_ms).await;
                continue;
            }
            "exit"
        } else if clock.now_ms() - started >= timeout_ms as i64 {
            "timeout"
        } else {
            clock.sleep(poll_ms).await;
            continue;
        };
        return WaitOutcome {
            reason,
            output: acc + &pending,
            offset: cursor,
            status: slice.status,
            exit_code: slice.exit_code,
            waited_ms: clock.now_ms() - started,
            truncated_lines: truncated,
        };
    }
}

struct Watch {
    id: u64,
    process_id: String,
    label: String,
    until: Option<String>,
    session_key: Option<String>,
    started_at: String,
}

static WATCHES: Mutex<Vec<Watch>> = Mutex::new(Vec::new());
static SEQUENCE: AtomicU64 = AtomicU64::new(0);

fn watches() -> std::sync::MutexGuard<'static, Vec<Watch>> {
    WATCHES.lock().unwrap_or_else(|p| p.into_inner())
}

/// Closes its watch when dropped.
#[must_use]
pub struct OpenWatch {
    id: u64,
    pub watch_id: String,
    pub expires_at: String,
}

impl Drop for OpenWatch {
    fn drop(&mut self) {
        let id = self.id;
        watches().retain(|w| w.id != id);
    }
}

/// `openWatch`: somebody is waiting on a process.
pub fn open_watch(process_id: &str, label: &str, until: Option<&str>, session_key: Option<&str>, timeout_ms: u64, now: Option<i64>) -> OpenWatch {
    let now = now.unwrap_or_else(js::now_ms);
    let id = SEQUENCE.fetch_add(1, Ordering::Relaxed) + 1;
    let filled = |v: Option<&str>| v.filter(|v| !v.is_empty()).map(str::to_string);
    watches().push(Watch {
        id,
        process_id: process_id.into(),
        label: label.into(),
        until: filled(until),
        session_key: filled(session_key),
        started_at: js::iso_time(now),
    });
    OpenWatch { id, watch_id: format!("w{id}"), expires_at: js::iso_time(now + timeout_ms as i64) }
}

/// `watchesForProcess`, as the panel reads them.
pub fn watches_for_process(process_id: &str) -> Vec<Value> {
    watches()
        .iter()
        .filter(|w| w.process_id == process_id)
        .map(|w| {
            let mut out = Map::new();
            out.insert("label".into(), w.label.clone().into());
            out.insert("since".into(), w.started_at.clone().into());
            if let Some(until) = &w.until {
                out.insert("until".into(), until.clone().into());
            }
            Value::Object(out)
        })
        .collect()
}

/// `isWatchedBySession`.
pub fn is_watched_by_session(process_id: &str, session_key: &str) -> bool {
    watches().iter().any(|w| w.process_id == process_id && w.session_key.as_deref() == Some(session_key))
}

/// `closeWatchesOfSession`: the turn is over, nobody there takes an outcome.
pub fn close_watches_of_session(session_key: &str) {
    watches().retain(|w| w.session_key.as_deref() != Some(session_key));
}
