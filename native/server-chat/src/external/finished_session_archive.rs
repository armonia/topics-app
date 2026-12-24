//! `server/services/finished-session-archive.ts`: a chat that said it is done,
//! and has been quiet since, gets archived.

use std::collections::HashSet;

use serde_json::Value;
use topics_server_core::rusqlite::{self, Connection};

use super::util::{is_js_space, js_trim, parse_iso_ms, JS_WS};
use crate::ports::ToolDetails;

/// How long a finished chat must sit untouched.
pub const FINISHED_IDLE_MS: i64 = 30 * 60_000;

/// Used while the install has not written its own list.
pub const DEFAULT_FINISHED_PHRASES: [&str; 2] = ["you can close this", "puoi chiuderla"]; // allow-italian: a phrase chats really end with

const VETOES: [&str; 7] = ["non chiuderla", "non puoi chiuderla", "do not close", "don't close", "dont close", "can't close", "cannot close"]; // allow-italian: the opposite phrases chats write
const PENDING_CHOICE: [&str; 4] = ["da decidere", "ok / ok ma", "ok/ok ma", "to decide"]; // allow-italian: the choice block chats write
const CONDITIONS: [&str; 7] = ["se", "quando", "appena", "if", "when", "once", "unless"]; // allow-italian: words that make the phrase a promise
const QUOTES: [char; 8] = ['"', '\'', '«', '»', '“', '”', '‘', '’'];

/// One phrase per line or comma separated, lowercase.
pub fn parse_phrases(raw: Option<&str>) -> Vec<String> {
    raw.unwrap_or("").split(['\n', ',']).map(|p| js_trim(p).to_lowercase()).filter(|p| !p.is_empty()).collect()
}

/// Lowercase, no code, one space between words, one "\n" between lines.
pub fn normalize_message(text: &str) -> String {
    let patterns = [
        (r"```(?s:.*?)(?:```|\z)".to_string(), "\n"),
        (r"`[^`\n]*`".to_string(), " "),
        (r"(?-u:\b)https?://(?:[^\t\n\x0B\x0C\r \u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}])+".to_string(), " "),
        (r"[ \t]+".to_string(), " "),
        (format!(r" ?\n{JS_WS}*"), "\n"),
    ];
    let mut out = text.to_lowercase();
    for (pattern, with) in patterns {
        if let Ok(re) = regex::Regex::new(&pattern) {
            out = re.replace_all(&out, with).into_owned();
        }
    }
    js_trim(&out).to_string()
}

/// Does the last assistant message say the chat is done?
pub fn says_finished(text: &str, phrases: &[String]) -> bool {
    let low = normalize_message(text);
    if VETOES.iter().chain(&PENDING_CHOICE).any(|v| low.contains(v)) || low.contains('?') {
        return false;
    }
    // A phrase may wrap across a line.
    let flat = low.replace('\n', " ");
    let Ok(words_split) = regex::Regex::new(r"[^\p{L}']+") else { return false };
    let markup = |c: char| c == '*' || c == '_';
    for phrase in phrases.iter().filter(|p| !p.is_empty()) {
        let mut from = 0;
        while let Some(found) = flat.get(from..).and_then(|rest| rest.find(phrase.as_str())) {
            let at = from + found;
            from = at + flat[at..].chars().next().map_or(1, char::len_utf8);
            let before = low[..at].trim_end_matches(markup);
            if before.ends_with(QUOTES) {
                continue; // quoted: cited, not said
            }
            let opening = low[..at].rfind(['.', '!', '?', '\n']).map_or(0, |i| i + 1);
            if words_split.split(&low[opening..at]).any(|w| CONDITIONS.contains(&w)) {
                continue; // a promise, not an end
            }
            let after = low[at + phrase.len()..].trim_start_matches(markup);
            if after.is_empty() || after.starts_with(['.', '!', '\n']) {
                return true;
            }
        }
    }
    false
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishedCandidate {
    pub topic_id: String,
    pub session_key: String,
    pub last_text: String,
    pub last_at: String,
}

/// The topics to archive now: the last word says "done" and is old enough.
pub fn pick_finished(candidates: &[FinishedCandidate], phrases: &[String], now: i64, idle_ms: i64) -> Vec<String> {
    if phrases.is_empty() {
        return Vec::new();
    }
    candidates
        .iter()
        .filter(|c| parse_iso_ms(c.last_at.trim_matches(is_js_space)).is_some_and(|at| now - at >= idle_ms))
        .filter(|c| says_finished(&c.last_text, phrases))
        .map(|c| c.topic_id.clone())
        .collect()
}

/// Open topics whose last message (by sort order, then time) is an assistant one.
pub const LAST_ASSISTANT_SQL: &str = "SELECT t.id AS topicId, t.session_key AS sessionKey, m.content AS lastText, m.timestamp AS lastAt
       FROM topics t JOIN messages m ON m.rowid = (
              SELECT n.rowid FROM messages n WHERE n.session_key = t.session_key
                 AND n.sort_order = (SELECT MAX(x.sort_order) FROM messages x WHERE x.session_key = t.session_key)
               ORDER BY n.timestamp IS NULL DESC, n.timestamp DESC, n.rowid DESC LIMIT 1)
      WHERE t.archived = 0 AND m.role = 'assistant'";

pub fn last_assistant_messages(db: &Connection) -> rusqlite::Result<Vec<FinishedCandidate>> {
    let mut query = db.prepare(LAST_ASSISTANT_SQL)?;
    let rows = query
        .query_map([], |r| {
            Ok(FinishedCandidate {
                topic_id: r.get(0)?,
                session_key: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                last_text: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                last_at: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
            })
        })?
        .collect();
    rows
}

/// What the server knows of a session's live work, one probe per source.
pub trait LiveProbes {
    fn turn_running(&self, session_key: &str) -> bool;
    fn cli_background(&self, session_key: &str) -> bool;
    fn child_agent(&self, session_key: &str) -> bool;
    fn command_running(&self, session_key: &str) -> bool;
    fn open_todos(&self, session_key: &str) -> bool;
}

pub fn session_is_live(probes: &dyn LiveProbes, session_key: &str) -> bool {
    probes.turn_running(session_key)
        || probes.cli_background(session_key)
        || probes.child_agent(session_key)
        || probes.command_running(session_key)
        || probes.open_todos(session_key)
}

fn is_todo_write(name: &str) -> bool {
    name.eq_ignore_ascii_case("todowrite") || name.eq_ignore_ascii_case("todo_write")
}

/// The session's latest whole todo list has an item not completed.
pub fn has_open_todos(db: &Connection, session_key: &str, details: &dyn ToolDetails) -> rusqlite::Result<bool> {
    let mut query = db.prepare(
        "SELECT tool_calls FROM messages WHERE session_key = ? AND tool_calls IS NOT NULL
            AND (lower(tool_calls) LIKE '%\"name\":\"todowrite\"%' OR lower(tool_calls) LIKE '%\"name\":\"todo_write\"%')
          ORDER BY sort_order DESC, rowid DESC LIMIT 1",
    )?;
    let rows: Vec<Vec<u8>> = query
        .query_map([session_key], |r| Ok(r.get_ref(0)?.as_bytes().map(<[u8]>::to_vec).unwrap_or_default()))?
        .collect::<rusqlite::Result<_>>()?;
    let Some(text) = rows.first() else { return Ok(false) };
    let calls: Vec<Value> = serde_json::from_slice(text).unwrap_or_default();
    let Some((name, call)) = calls
        .iter()
        .filter_map(|c| Some((c.get("name").and_then(Value::as_str).filter(|n| is_todo_write(n))?, c)))
        .next_back()
    else {
        return Ok(false);
    };
    let detail = details.derive_tool_detail(name, call.get("args"));
    Ok(detail.get("type").and_then(Value::as_str) == Some("todo")
        && detail
            .get("items")
            .and_then(Value::as_array)
            .is_some_and(|items| items.iter().any(|i| i.get("status").and_then(Value::as_str) != Some("completed"))))
}

/// One pass; returns the ids archived. A failure on one topic never stops the others.
pub fn sweep_finished_sessions(
    db: &Connection,
    phrases: &[String],
    now: i64,
    is_live: &dyn Fn(&str) -> bool,
    archive: &dyn Fn(&str) -> Result<(), String>,
    log: &dyn Fn(String),
) -> rusqlite::Result<Vec<String>> {
    if phrases.is_empty() {
        return Ok(Vec::new());
    }
    let candidates = last_assistant_messages(db)?;
    let picked: HashSet<String> = pick_finished(&candidates, phrases, now, FINISHED_IDLE_MS).into_iter().collect();
    let ids: Vec<&String> = candidates.iter().filter(|c| picked.contains(&c.topic_id) && !is_live(&c.session_key)).map(|c| &c.topic_id).collect();
    let mut done = Vec::new();
    for id in ids {
        match archive(id) {
            Ok(()) => done.push(id.clone()),
            Err(error) => log(format!("[finished-session] archive {id} failed: {error}")),
        }
    }
    Ok(done)
}
