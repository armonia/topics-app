//! `close-state-tools.ts`: the agent's end-of-work declaration (CHAT-CLOSE-02).

use serde_json::{json, Value};

use crate::http::Tool;
use crate::js;
use crate::server::{fail, Bridge};

/// The kinds an agent can declare; the server reads every other one from its own records.
const DECLARABLE: [&str; 4] = ["pr", "card", "person", "time"];

fn refuse<T>(message: impl std::fmt::Display) -> Tool<T> {
    fail(format!("declare_close_state: {message}"))
}

fn trimmed<'a>(v: &'a Value, key: &str) -> &'a str {
    js::string(v, key).map(js::trim).unwrap_or("")
}

fn is_repo(text: &str) -> bool {
    text.split_once('/').is_some_and(|(owner, name)| !owner.is_empty() && !name.is_empty() && !name.contains('/') && !text.contains(js::is_space))
}

/// `YYYY-MM-DD`, then nothing or a time. The route reads the moment itself.
fn is_iso_moment(text: &str) -> bool {
    let b = text.as_bytes();
    let digits = |from: usize, len: usize| b.get(from..from + len).is_some_and(|p| p.iter().all(u8::is_ascii_digit));
    let part = |from: usize, low: u32, high: u32| text.get(from..from + 2).and_then(|p| p.parse::<u32>().ok()).is_some_and(|n| (low..=high).contains(&n));
    let day = digits(0, 4) && b.get(4) == Some(&b'-') && digits(5, 2) && b.get(7) == Some(&b'-') && digits(8, 2) && part(5, 1, 12) && part(8, 1, 31);
    day && (b.len() == 10 || (matches!(b[10], b'T' | b' ') && part(11, 0, 24) && b.get(13) == Some(&b':') && part(14, 0, 59)))
}

/// One wait as sent to the server: only the fields its kind owns.
fn parse_wait(raw: &Value, index: usize) -> Tool<Value> {
    let at = format!("waits[{index}]");
    if !raw.is_object() {
        return refuse(format!("{at} must be an object"));
    }
    let Some(kind) = js::string(raw, "kind").filter(|k| DECLARABLE.contains(k)) else {
        return refuse(format!("{at}.kind must be one of {}", DECLARABLE.join(", ")));
    };
    let mut wait = json!({ "kind": kind });
    match kind {
        "pr" => {
            let repo = trimmed(raw, "repo");
            if !is_repo(repo) {
                return refuse(format!("{at}.repo (owner/name) is required for a pr wait"));
            }
            let number = match js::field(raw, "number") {
                Some(Value::String(s)) => js::trim(s).parse::<f64>().ok(),
                other => other.and_then(Value::as_f64),
            };
            let Some(number) = number.filter(|n| n.fract() == 0.0 && *n > 0.0) else {
                return refuse(format!("{at}.number (positive integer) is required for a pr wait"));
            };
            wait["repo"] = repo.into();
            wait["number"] = js::value_of(number);
        }
        "card" | "person" => {
            let field = if kind == "card" { "task_id" } else { "who" };
            let value = trimmed(raw, field);
            if value.is_empty() {
                return refuse(format!("{at}.{field} is required for a {kind} wait"));
            }
            wait[field] = value.into();
        }
        _ => {
            let moment = trimmed(raw, "at");
            if !is_iso_moment(moment) {
                return refuse(format!("{at}.at (ISO time) is required for a time wait"));
            }
            wait["at"] = moment.into();
        }
    }
    let note = trimmed(raw, "note");
    if !note.is_empty() {
        wait["note"] = note.into();
    }
    Ok(wait)
}

fn describe_wait(wait: &Value) -> String {
    let kind = js::text(js::field(wait, "kind"));
    if let ("pr", Some(repo), Some(number)) = (kind.as_str(), js::filled(wait, "repo"), js::field(wait, "prNumber").filter(|n| js::truthy(Some(n)))) {
        return format!("pr {repo}#{}", js::text(Some(number)));
    }
    match js::filled(wait, "label").or_else(|| js::filled(wait, "at")) {
        Some(label) => format!("{kind} \"{label}\""),
        None => kind,
    }
}

fn describe_declared(wait: &Value) -> String {
    let kind = js::text(js::field(wait, "kind"));
    if kind == "pr" {
        return format!("pr {}#{}", js::text(js::field(wait, "repo")), js::text(js::field(wait, "number")));
    }
    let named = ["task_id", "who", "at"].iter().find_map(|k| js::string(wait, k)).unwrap_or("undefined");
    format!("{kind} \"{named}\"")
}

/// The tool that withdraws each kind of wait a chat makes itself.
fn withdraw_hint(state: &Value) -> String {
    let mut tools: Vec<&str> = Vec::new();
    for wait in js::array(state, "waits").into_iter().flatten() {
        let tool = match js::string(wait, "kind") {
            Some("pr") => "cancel_pr_wait",
            Some("local") => "cancel_local_wait",
            Some("mail") => "cancel_mail_wait",
            _ => continue,
        };
        if !tools.contains(&tool) {
            tools.push(tool);
        }
    }
    if tools.is_empty() {
        return String::new();
    }
    format!(" Withdraw a wait with {}, giving the wait_id returned when you made it.", tools.join(", "))
}

/// What the agent reads back: the server's verdict, not the echo of its own declaration.
fn answer(closable: bool, sent: &[Value], state: Option<&Value>) -> String {
    let Some(state) = state.filter(|s| js::truthy(Some(s))) else {
        return "Declared, but this chat shows no close state (archived, or run by a board card).".into();
    };
    let pending = js::array(state, "waits").into_iter().flatten().map(describe_wait).collect::<Vec<_>>().join(", ");
    let phase = js::string(state, "phase");
    // A turn is always open while this runs, so `working` alone does not mean the declaration failed.
    let working = phase == Some("working");
    if closable {
        return if !pending.is_empty() {
            format!("Declared closable, but still pending: {pending}; close or withdraw them, or declare what you wait for.{}", withdraw_hint(state))
        } else if working {
            "Declared: it shows once this turn ends.".into()
        } else {
            "Declared: the chat can be closed.".into()
        };
    }
    if phase == Some("closable") {
        return "Declared, but nothing you listed is still pending: the chat can be closed.".into();
    }
    // Cards only, and none left while the turn runs: they are over, or each carries its own work.
    if working && pending.is_empty() && sent.iter().all(|w| js::string(w, "kind") == Some("card")) {
        return "Declared: nothing you listed holds this chat, it can be closed once this turn ends.".into();
    }
    let waited = if pending.is_empty() { sent.iter().map(describe_declared).collect::<Vec<_>>().join(", ") } else { pending };
    format!("Declared: waiting for {waited}.{}", if working { " It shows once this turn ends." } else { "" })
}

impl Bridge {
    pub(crate) async fn declare_close_state(&self, args: &Value) -> Tool {
        let closable = match js::string(args, "state") {
            Some("closable") => true,
            Some("waiting") => false,
            _ => return refuse("'state' must be closable or waiting"),
        };
        let reason = trimmed(args, "reason");
        if reason.is_empty() {
            return refuse("'reason' (short string) is required");
        }
        let raw = match js::some(args, "waits") {
            None => &[][..],
            Some(Value::Array(waits)) => waits,
            Some(_) => return refuse("'waits' must be an array"),
        };
        if closable && !raw.is_empty() {
            return refuse("'waits' is not allowed when state is closable");
        }
        if !closable && raw.is_empty() {
            return refuse("'waits' (non-empty array) is required when state is waiting");
        }
        let waits = raw.iter().enumerate().map(|(i, w)| parse_wait(w, i)).collect::<Result<Vec<_>, _>>()?;
        let body = json!({ "state": if closable { "closable" } else { "waiting" }, "reason": reason, "waits": waits });
        let res = self.call("PUT", &self.session_path("/close-state"), Some(&body)).await?;
        Ok(answer(closable, &waits, js::field(&res, "state")))
    }
}
