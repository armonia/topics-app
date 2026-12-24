//! `server/lib/background-notice.ts`: what a chat's background work changed,
//! said in the chat. The waiting notices and their 500 ms timers are
//! [`BackgroundNotices`]; the host calls [`BackgroundNotices::run_due`].

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::Serialize;
use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, types::Value as SqlValue, Connection};

use crate::ports::{Clock, MessageBlob, NoticeContext};
use crate::shared::provider_hold::truthy;

/// A `background-notice` content block.
pub type BackgroundNotice = Value;
/// "autonomy", "model" or "effort".
pub type OwedChange = String;

/// `indexOf` in the three levels; an unknown one is -1.
fn level(value: &str) -> i32 {
    ["ask", "auto-apply", "yolo"].iter().position(|l| *l == value).map_or(-1, |i| i as i32)
}

pub fn autonomy_change_owed(prev: Option<&str>, next: Option<&str>) -> bool {
    let from = prev.unwrap_or("ask");
    level(next.unwrap_or("ask")) < level(from) || from == "ask"
}

/// `before` has `autonomy` and `model`, `topic` has `autonomyLevel` and `model`.
/// The answer keeps the order autonomy, model, effort.
pub fn owed_changes_of(before: &Value, topic: &Value, effort_changed: bool) -> Vec<(OwedChange, bool)> {
    // `!==`: an absent field and a null one differ.
    let (from, to) = (before.get("autonomy"), topic.get("autonomyLevel"));
    let text = |v: Option<&Value>| v.and_then(Value::as_str).map(str::to_string);
    let autonomy = from != to && autonomy_change_owed(text(from).as_deref(), text(to).as_deref());
    let model = |v: &Value| v.get("model").cloned().unwrap_or(Value::Null);
    vec![("autonomy".into(), autonomy), ("model".into(), model(before) != model(topic)), ("effort".into(), effort_changed)]
}

/// The topic a notice goes to.
#[derive(Clone, Debug)]
pub struct NoticeTarget {
    pub session_key: String,
    pub topic_id: String,
}

#[derive(Clone, Copy, Debug, Serialize, Default, PartialEq)]
pub struct Pending {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending: Option<&'static str>,
}

fn closed_why(why: Option<&Value>) -> &'static str {
    match why {
        None | Some(Value::Null) => "after two hours without news of it",
        Some(v) => match v.as_str() {
            Some("silent") => "after two hours without news of it",
            Some("stuck-turn") => "with a turn that was stuck",
            Some("deadline") => "when the delegation reached its maximum duration",
            Some("superseded") => "with the card's turn, superseded",
            _ => "undefined",
        },
    }
}

/// A value as `Array.prototype.join` and a template write it.
fn js_text(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items.iter().map(|i| if i.is_null() { String::new() } else { js_text(Some(i)) }).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
        Some(other) => topics_server_core::js::stringify(other),
    }
}

/// `Err` where Bun throws: a `closed` notice without a list of tasks.
pub fn background_notice_text(n: &Value) -> Result<String, String> {
    if n.get("event").and_then(Value::as_str) == Some("closed") {
        let tasks = n.get("tasks").and_then(Value::as_array).ok_or("TypeError: n.tasks.join is not a function")?;
        let tasks: Vec<String> = tasks.iter().map(|t| if t.is_null() { String::new() } else { js_text(Some(t)) }).collect();
        let why = if truthy(n.get("cron")) { "two hours after the session cron was armed" } else { closed_why(n.get("why")) };
        return Ok(format!("Background work closed {why}: {}.", tasks.join("; ")));
    }
    Ok(format!(
        "The {} change applies from the first message after the background work ends; until then the running CLI keeps the previous one. Stop ends that work now.",
        js_text(n.get("change"))
    ))
}

/// A chat's row as [`rows_back`] reads it; `decoded` is its blocks parsed.
#[derive(Clone, Debug, Serialize)]
pub struct BackRow {
    pub rowid: i64,
    pub id: String,
    pub role: String,
    pub content: Option<String>,
    #[serde(skip)]
    pub blocks: SqlValue,
    pub timestamp: String,
    pub decoded: Option<Value>,
}

/// A chat's rows from the newest back, below `rowid`, read 20 at a time.
pub struct RowsBack<'a> {
    db: &'a Connection,
    blobs: &'a dyn MessageBlob,
    session_key: String,
    below: i64,
    page: VecDeque<BackRow>,
    done: bool,
}

pub fn rows_back<'a>(db: &'a Connection, blobs: &'a dyn MessageBlob, session_key: &str, rowid: Option<i64>) -> RowsBack<'a> {
    let below = rowid.unwrap_or(9_007_199_254_740_991);
    RowsBack { db, blobs, session_key: session_key.to_string(), below, page: VecDeque::new(), done: false }
}

impl RowsBack<'_> {
    fn read_page(&mut self) -> rusqlite::Result<()> {
        let mut statement = self.db.prepare_cached(
            "SELECT rowid, id, role, content, blocks, timestamp FROM messages WHERE session_key = ? AND rowid < ? ORDER BY rowid DESC LIMIT 20",
        )?;
        let blobs = self.blobs;
        let rows = statement.query_map(rusqlite::params![self.session_key, self.below], |r| {
            let decoded = blobs
                .decode_col(r.get_ref(4)?)
                .ok()
                .and_then(|text| serde_json::from_str::<Value>(text.as_deref().unwrap_or("null")).ok())
                .filter(|v| !v.is_null());
            Ok(BackRow {
                rowid: r.get(0)?,
                id: r.get(1)?,
                role: r.get(2)?,
                content: r.get(3)?,
                blocks: r.get(4)?,
                timestamp: r.get(5)?,
                decoded,
            })
        })?;
        self.page = rows.collect::<rusqlite::Result<_>>()?;
        self.done = self.page.len() < 20;
        if let Some(last) = self.page.back() {
            self.below = last.rowid;
        }
        Ok(())
    }
}

impl Iterator for RowsBack<'_> {
    type Item = rusqlite::Result<BackRow>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.page.is_empty() && !self.done {
            if let Err(error) = self.read_page() {
                self.done = true;
                return Some(Err(error));
            }
        }
        self.page.pop_front().map(Ok)
    }
}

/// Is this row a background notice and nothing else?
pub fn is_background_notice_row(blocks: Option<&Value>) -> bool {
    blocks.and_then(Value::as_array).is_some_and(|blocks| {
        !blocks.is_empty() && blocks.iter().all(|b| b.get("kind").and_then(Value::as_str) == Some("background-notice"))
    })
}

const NOTICE_WAIT_CAP_MS: i64 = 30 * 60_000;
const NOTICE_WAIT_STEP_MS: i64 = 500;

struct Waiting {
    due: i64,
    seq: u64,
    target: NoticeTarget,
    notice: Value,
    waited: i64,
}

#[derive(Default)]
struct State {
    /// The closed-work notices waiting for their turn to close, by session.
    closed: HashMap<String, Vec<(u64, Value)>>,
    waiting: Vec<Waiting>,
    seq: u64,
}

pub struct BackgroundNotices {
    clock: Arc<dyn Clock>,
    ctx: Arc<dyn NoticeContext>,
    state: Mutex<State>,
}

impl BackgroundNotices {
    pub fn new(clock: Arc<dyn Clock>, ctx: Arc<dyn NoticeContext>) -> Self {
        Self { clock, ctx, state: Mutex::default() }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Apply a spawn-time change to the chat's CLI and say which ones wait.
    /// `refresh` gets the owed changes; its `Ok(Some("deferred-background"))`
    /// is the only outcome that writes notices.
    pub fn refresh_and_say(
        &self,
        refresh: impl FnOnce(&str, &[OwedChange]) -> Result<Option<String>, String>,
        target: &NoticeTarget,
        owed: &[(OwedChange, bool)],
    ) -> Result<Pending, String> {
        let changes: Vec<OwedChange> = owed.iter().filter(|(_, on)| *on).map(|(c, _)| c.clone()).collect();
        let outcome = refresh(&target.session_key, &changes).unwrap_or_else(|error| {
            eprintln!("[topics] refreshSessionConfig failed for {}: {error}", target.session_key);
            None
        });
        self.notice_owed_changes(target, outcome.as_deref(), &changes)
    }

    /// One line for each change a config route could not apply.
    pub fn notice_owed_changes(&self, target: &NoticeTarget, outcome: Option<&str>, changes: &[OwedChange]) -> Result<Pending, String> {
        if outcome != Some("deferred-background") {
            return Ok(Pending::default());
        }
        for change in ["autonomy", "model", "effort"] {
            if changes.iter().any(|c| c == change) {
                self.post_background_notice(target, &json!({ "kind": "background-notice", "event": "deferred", "change": change }))?;
            }
        }
        Ok(Pending { pending: Some("background-work") })
    }

    /// Take this session's closed-work notices still waiting.
    pub fn take_closed_notices(&self, session_key: &str) -> Vec<BackgroundNotice> {
        self.state().closed.remove(session_key).unwrap_or_default().into_iter().map(|(_, n)| n).collect()
    }

    /// Write the row and push it, once the session's open turn has closed.
    pub fn post_background_notice(&self, target: &NoticeTarget, facts: &Value) -> Result<(), String> {
        let text = background_notice_text(facts)?;
        let mut notice = facts.as_object().cloned().unwrap_or_default();
        notice.insert("text".into(), Value::String(text));
        let notice = Value::Object(notice);
        let seq = {
            let mut state = self.state();
            state.seq += 1;
            let seq = state.seq;
            if notice.get("event").and_then(Value::as_str) == Some("closed") {
                state.closed.entry(target.session_key.clone()).or_default().push((seq, notice.clone()));
            }
            seq
        };
        self.write_when_turn_closes(seq, target.clone(), notice, 0);
        Ok(())
    }

    fn write_when_turn_closes(&self, seq: u64, target: NoticeTarget, notice: Value, waited: i64) {
        if self.ctx.has_active_stream(&target.session_key) && waited < NOTICE_WAIT_CAP_MS {
            let due = self.clock.now_ms() + NOTICE_WAIT_STEP_MS;
            self.state().waiting.push(Waiting { due, seq, target, notice, waited: waited + NOTICE_WAIT_STEP_MS });
            return;
        }
        if notice.get("event").and_then(Value::as_str) == Some("closed") {
            let mut state = self.state();
            let Some(queue) = state.closed.get_mut(&target.session_key) else { return };
            let Some(at) = queue.iter().position(|(n, _)| *n == seq) else { return };
            queue.remove(at);
            if queue.is_empty() {
                state.closed.remove(&target.session_key);
            }
        }
        match self.ctx.append_local_message(&target.session_key, "assistant", "", std::slice::from_ref(&notice)) {
            Ok(id) => self.ctx.broadcast_to_all(json!({
                "type": "message:new", "topicId": target.topic_id, "sessionKey": target.session_key, "role": "assistant",
                "messageId": id, "content": notice.get("text"), "preview": "", "blocks": [notice],
            })),
            Err(error) => eprintln!("[background] cannot write the notice for {}: {error}", target.session_key),
        }
    }

    pub fn next_deadline(&self) -> Option<i64> {
        self.state().waiting.iter().map(|w| w.due).min()
    }

    pub fn run_due(&self) {
        loop {
            let now = self.clock.now_ms();
            let due = {
                let mut state = self.state();
                let first = state.waiting.iter().enumerate().filter(|(_, w)| w.due <= now).min_by_key(|(_, w)| (w.due, w.seq));
                first.map(|(at, _)| at).map(|at| state.waiting.remove(at))
            };
            let Some(w) = due else { return };
            self.write_when_turn_closes(w.seq, w.target, w.notice, w.waited);
        }
    }
}
