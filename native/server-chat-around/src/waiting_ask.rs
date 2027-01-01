//! "This chat is waiting for you", read from the row (`server/lib/waiting-ask.ts`).

use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use serde_json::Value;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};

fn awaiting(call: &Value, live_only: bool) -> bool {
    matches!(call["status"].as_str(), Some("waiting_for_input" | "awaiting_permission")) && !(live_only && call["askerGone"] == true)
}

fn names_a_wait(json: &str) -> bool {
    json.contains("waiting_for_input") || json.contains("awaiting_permission")
}

/// A row that names no waiting status has nobody waiting, and says so without being
/// parsed: the turn ceiling asks the last row, megabytes of it, of every open chat.
fn parsed(json: Option<&str>) -> Vec<Value> {
    match json.filter(|j| names_a_wait(j)).and_then(|j| serde_json::from_str(j).ok()) {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    }
}

/// When the wait began (epoch ms), or `None` when no question is on screen.
/// `fallback_now` stands in for a call with no usable timestamp.
pub fn waiting_ask_started_at(tool_calls_json: Option<&str>, blocks_json: Option<&str>, fallback_now: Option<f64>, live_only: bool) -> Option<f64> {
    let calls = parsed(tool_calls_json);
    // `startedAt` of the first waiting call, when it is a number.
    let hit = match calls.iter().find(|c| awaiting(c, live_only)) {
        Some(call) => Some(call["startedAt"].as_f64()),
        None => parsed(blocks_json).iter().find(|b| b["kind"] == "tool" && awaiting(&b["toolCall"], live_only)).map(|b| b["toolCall"]["startedAt"].as_f64()),
    };
    hit?.filter(|at| at.is_finite() && *at > 0.0).or(fallback_now)
}

/// `tool_calls` and `blocks` of a row.
pub type Body = (Option<String>, Option<String>);

/// The last row of each open chat. One where nobody waits is not read again until it
/// changes: the list of the open turns is asked every second, by every window, and each
/// time it read and decompressed megabytes of each of them to learn the same.
pub struct LastRows {
    quiet: Mutex<HashMap<String, Quiet>>,
    holds: Duration,
}

/// The row as it was when nobody waited there.
struct Quiet {
    row: Stamp,
    read: Instant,
}

/// Its id and what the two columns weigh, which the database knows without reading them.
type Stamp = (String, Option<i64>, Option<i64>);

impl Default for LastRows {
    /// Another text of the very same weight is found at the latest after this.
    fn default() -> Self {
        Self::holding(Duration::from_secs(5))
    }
}

impl LastRows {
    pub fn holding(holds: Duration) -> Self {
        LastRows { quiet: Mutex::default(), holds }
    }

    /// The body of the last row of `session_key`, empty when nobody waits there.
    /// `None` for a chat with no row.
    pub fn body(&self, db: &Connection, session_key: &str) -> rusqlite::Result<Option<Body>> {
        let quiet = || self.quiet.lock().unwrap_or_else(PoisonError::into_inner);
        let stamp: Option<Stamp> = db
            .prepare_cached("SELECT id, octet_length(tool_calls), octet_length(blocks) FROM messages WHERE session_key = ? ORDER BY sort_order DESC LIMIT 1")?
            .query_row([session_key], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .optional()?;
        let Some(stamp) = stamp else { return Ok(None) };
        if quiet().get(session_key).is_some_and(|known| known.row == stamp && known.read.elapsed() < self.holds) {
            return Ok(Some((None, None)));
        }
        let read = Instant::now();
        let decode = |v: rusqlite::types::Value| topics_server_db::decode_col(&v).ok().flatten();
        let (calls, blocks) = db.prepare_cached("SELECT tool_calls, blocks FROM messages WHERE id = ?")?.query_row([&stamp.0], |r| Ok((decode(r.get(0)?), decode(r.get(1)?))))?;
        if [&calls, &blocks].into_iter().flatten().any(|text| names_a_wait(text)) {
            quiet().remove(session_key);
            return Ok(Some((calls, blocks)));
        }
        let mut quiet = quiet();
        // The chats of a day, not those of a year.
        quiet.retain(|_, known| known.read.elapsed() < Duration::from_secs(600));
        quiet.insert(session_key.to_owned(), Quiet { row: stamp, read });
        Ok(Some((None, None)))
    }
}
