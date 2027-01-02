//! What the agent declared at the end of its work: read as typed references,
//! and stored one row per chat.

use serde_json::Value;
use topics_server_core::js::iso_time;
use topics_server_core::rusqlite::{params, Connection};

use super::reader::{card_wait, find_card, one_line};
use super::verdict::{CloseWait, Declaration, WaitKind};
use crate::external::util::js_number;

const MAX_WAITS: usize = 10;

/// A request the route turns away: the words go back to the model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CloseRefused {
    Invalid(String),
    NotFound(&'static str),
    Stale(String),
    /// The database, not the request.
    Failed(String),
}

impl CloseRefused {
    pub fn failed(error: impl std::fmt::Display) -> Self {
        Self::Failed(error.to_string())
    }
}

fn line(value: &Value, max: usize) -> String {
    value.as_str().map(|v| one_line(v, max)).unwrap_or_default()
}

fn is_repo(text: &str) -> bool {
    let part = |p: &str| !p.is_empty() && p.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b));
    text.split_once('/').is_some_and(|(owner, name)| part(owner) && part(name))
}

/// `Number(v)` when it is a positive integer.
fn positive_integer(value: &Value) -> Option<i64> {
    let n = match value {
        Value::Number(n) => n.as_f64()?,
        Value::String(s) => js_number(s),
        _ => return None,
    };
    (n.fract() == 0.0 && n > 0.0 && n < 9e15).then_some(n as i64)
}

fn wait_of(db: &Connection, raw: &Value, now: i64, own_work: bool, date: &dyn Fn(&str) -> Option<i64>) -> Result<CloseWait, CloseRefused> {
    let refuse = |m: String| Err(CloseRefused::Invalid(m));
    let note = line(&raw["note"], 160);
    match raw["kind"].as_str() {
        Some("pr") => {
            let repo = line(&raw["repo"], 200);
            let Some(number) = positive_integer(&raw["number"]).filter(|_| is_repo(&repo)) else {
                return refuse("a 'pr' wait needs 'repo' (owner/name) and 'number'".into());
            };
            Ok(CloseWait { label: note, ..CloseWait::pr(&repo, number) })
        }
        Some("card") => {
            let id = line(&raw["task_id"], 64);
            match find_card(db, &id).map_err(CloseRefused::failed)? {
                Some(card) => Ok(card_wait(&card)),
                None => refuse(format!("no card '{id}': give its full id")),
            }
        }
        Some("person") => {
            let who = line(&raw["who"], 160);
            if who.is_empty() {
                return refuse("a 'person' wait needs 'who'".into());
            }
            let after_work = raw["after_work"].as_bool();
            if own_work && after_work.is_none() {
                return refuse(format!(
                    "this chat still waits for work of its own: on the wait for '{who}' say 'after_work': true if they are needed only once that work is over \
                     (they are not called before), false if they are needed now"
                ));
            }
            let label = if note.is_empty() { who } else { format!("{who}: {note}") };
            Ok(CloseWait { after_work: after_work == Some(true), ..CloseWait::new(format!("person:{}", label.to_lowercase()), WaitKind::Person, label) })
        }
        Some("time") => {
            let Some(at) = date(&line(&raw["at"], 64)).filter(|at| *at > now) else {
                return refuse("a 'time' wait needs 'at', a future ISO time".into());
            };
            let iso = iso_time(at);
            Ok(CloseWait { at: Some(iso.clone()), ..CloseWait::new(format!("time:{iso}"), WaitKind::Time, note) })
        }
        _ => refuse("each wait needs 'kind': pr, card, person or time".into()),
    }
}

/// `date` is `Date.parse` in the zone of this computer. `own_work`: something the chat started still goes and wakes it.
pub fn parse_declaration(db: &Connection, body: &Value, now: i64, own_work: bool, date: &dyn Fn(&str) -> Option<i64>) -> Result<Declaration, CloseRefused> {
    let refuse = |m: &str| Err(CloseRefused::Invalid(m.into()));
    let closable = match body["state"].as_str() {
        Some("closable") => true,
        Some("waiting") => false,
        _ => return refuse("'state' must be 'closable' or 'waiting'"),
    };
    let raw = body["waits"].as_array().map(Vec::as_slice).unwrap_or_default();
    if closable && !raw.is_empty() {
        return refuse("'closable' waits for nothing: declare 'waiting' with these waits, or drop them");
    }
    if !closable && raw.is_empty() {
        return refuse("'waiting' needs 'waits': say what the chat waits for");
    }
    if raw.len() > MAX_WAITS {
        return refuse("at most 10 waits");
    }
    let waits = raw.iter().map(|w| wait_of(db, w, now, own_work, date)).collect::<Result<_, _>>()?;
    Ok(Declaration { closable, reason: line(&body["reason"], 300), waits, declared_at: iso_time(now), owner_ruled: None })
}

pub fn store_declaration(db: &Connection, topic_id: &str, d: &Declaration) -> Result<(), CloseRefused> {
    let waits = serde_json::to_string(&d.waits).map_err(CloseRefused::failed)?;
    db.execute(
        "INSERT INTO chat_close_declarations (topic_id, state, reason, waits_json, declared_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(topic_id) DO UPDATE SET state = excluded.state, reason = excluded.reason, waits_json = excluded.waits_json, declared_at = excluded.declared_at,
           owner_ruling = NULL, owner_ruled_message = NULL, owner_ruled_said_at = NULL, owner_asks = 0",
        params![topic_id, if d.closable { "closable" } else { "waiting" }, d.reason, waits, d.declared_at],
    )
    .map_err(CloseRefused::failed)?;
    Ok(())
}
