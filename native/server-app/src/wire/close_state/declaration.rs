//! `parseDeclaration` of `server/close-state/service.ts`, and the refusals of
//! the close routes.

use serde_json::Value;
use topics_server_core::js::iso_time;
use topics_server_core::rusqlite::{self, Connection};

use super::facts::{card_wait, find_card, line};
use super::verdict::{at_ms, Declaration, Wait};

const MAX_WAITS: usize = 10;

/// Why a request was refused: status, code and the words.
pub(super) struct Refused(pub u16, pub &'static str, pub String);

impl Refused {
    pub fn invalid(words: impl Into<String>) -> Self {
        Refused(400, "invalid", words.into())
    }
    pub fn not_found(words: &str) -> Self {
        Refused(404, "not_found", words.into())
    }
    pub fn stale(words: impl Into<String>) -> Self {
        Refused(409, "stale", words.into())
    }
    pub fn failed(error: impl std::fmt::Display) -> Self {
        Refused(500, "failed", error.to_string())
    }
}

impl From<rusqlite::Error> for Refused {
    fn from(error: rusqlite::Error) -> Self {
        Refused::failed(error)
    }
}

/// What the agent declared, as typed references, with words the model can act on.
pub(super) fn parse(db: &Connection, body: &Value, now: i64) -> Result<Declaration, Refused> {
    let refuse = |words: String| Err(Refused::invalid(words));
    let state = body["state"].as_str().unwrap_or("");
    if state != "closable" && state != "waiting" {
        return refuse("'state' must be 'closable' or 'waiting'".into());
    }
    let raw = body["waits"].as_array().map(Vec::as_slice).unwrap_or_default();
    if state == "closable" && !raw.is_empty() {
        return refuse("'closable' waits for nothing: declare 'waiting' with these waits, or drop them".into());
    }
    if state == "waiting" && raw.is_empty() {
        return refuse("'waiting' needs 'waits': say what the chat waits for".into());
    }
    if raw.len() > MAX_WAITS {
        return refuse(format!("at most {MAX_WAITS} waits"));
    }
    let mut waits = Vec::new();
    for item in raw {
        let text = |key: &str, max: usize| line(item[key].as_str().unwrap_or(""), max);
        let note = text("note", 160);
        waits.push(match item["kind"].as_str() {
            Some("pr") => {
                let repo = text("repo", 200);
                let number = match &item["number"] {
                    Value::Number(n) => n.as_f64(),
                    Value::String(s) => s.trim().parse().ok(),
                    _ => None,
                };
                match number.filter(|n| n.fract() == 0.0 && *n > 0.0) {
                    Some(number) if is_repo(&repo) => Wait { label: note, ..Wait::pr(&repo, number as i64) },
                    _ => return refuse("a 'pr' wait needs 'repo' (owner/name) and 'number'".into()),
                }
            }
            Some("card") => {
                let id = text("task_id", 64);
                match find_card(db, &id)? {
                    Some(card) => card_wait(&card),
                    None => return refuse(format!("no card '{id}': give its full id")),
                }
            }
            Some("person") => {
                let who = text("who", 160);
                if who.is_empty() {
                    return refuse("a 'person' wait needs 'who'".into());
                }
                let label = if note.is_empty() { who } else { format!("{who}: {note}") };
                Wait::new(format!("person:{}", label.to_lowercase()), "person", label)
            }
            Some("time") => match at_ms(&text("at", 64)).filter(|at| *at > now) {
                Some(at) => {
                    let iso = iso_time(at);
                    Wait { at: Some(iso.clone()), ..Wait::new(format!("time:{iso}"), "time", note) }
                }
                None => return refuse("a 'time' wait needs 'at', a future ISO time".into()),
            },
            _ => return refuse("each wait needs 'kind': pr, card, person or time".into()),
        });
    }
    Ok(Declaration { closable: state == "closable", reason: line(body["reason"].as_str().unwrap_or(""), 300), waits, declared_at: iso_time(now) })
}

fn is_repo(text: &str) -> bool {
    let part = |p: &str| !p.is_empty() && p.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b));
    text.split_once('/').is_some_and(|(owner, name)| part(owner) && part(name))
}
