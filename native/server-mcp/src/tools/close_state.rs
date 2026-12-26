//! `close-state-tools.ts`: the agent's end-of-work declaration.

use serde_json::{json, Map, Value};

use crate::http::Tool;
use crate::js;
use crate::server::{fail, Bridge};

/// The kinds an agent can declare; the others are read by the server.
const DECLARABLE_KINDS: [&str; 4] = ["pr", "card", "person", "time"];

fn text(v: &Value, key: &str) -> String {
    js::string(v, key).map_or("", js::trim).to_string()
}

/// One wait as sent to the server: only the fields its kind owns.
fn parse_wait(input: &Value, index: usize) -> Tool<Value> {
    let refuse = |what: String| fail(format!("declare_close_state: waits[{index}]{what}"));
    if !input.is_object() {
        return refuse(" must be an object".into());
    }
    let Some(kind) = js::string(input, "kind").filter(|k| DECLARABLE_KINDS.contains(k)) else {
        return refuse(format!(".kind must be one of {}", DECLARABLE_KINDS.join(", ")));
    };
    let mut wait = Map::new();
    wait.insert("kind".into(), json!(kind));
    match kind {
        "pr" => {
            let repo = text(input, "repo");
            let owner_and_name = repo.split_once('/').is_some_and(|(owner, name)| {
                !owner.is_empty() && !name.is_empty() && !name.contains('/') && !repo.chars().any(js::is_space)
            });
            if !owner_and_name {
                return refuse(".repo (owner/name) is required for a pr wait".into());
            }
            // `Number(input.number)`: a numeric string counts.
            let number = js::num(input, "number").or_else(|| js::string(input, "number").and_then(|s| js::trim(s).parse().ok()));
            let Some(number) = number.filter(|n| n.fract() == 0.0 && *n > 0.0) else {
                return refuse(".number (positive integer) is required for a pr wait".into());
            };
            wait.insert("repo".into(), json!(repo));
            wait.insert("number".into(), js::value_of(number));
        }
        "card" | "person" => {
            let field = if kind == "card" { "task_id" } else { "who" };
            let value = text(input, field);
            if value.is_empty() {
                return refuse(format!(".{field} is required for a {kind} wait"));
            }
            wait.insert(field.into(), json!(value));
        }
        _ => {
            // The server reads the moment; here only its shape is asked for.
            let at = text(input, "at");
            let dated = at.len() >= 10 && at.bytes().take(10).enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() });
            if !dated {
                return refuse(".at (ISO time) is required for a time wait".into());
            }
            wait.insert("at".into(), json!(at));
        }
    }
    let note = text(input, "note");
    if !note.is_empty() {
        wait.insert("note".into(), json!(note));
    }
    Ok(Value::Object(wait))
}

/// A wait as the server's verdict names it.
fn describe_wait(wait: &Value) -> String {
    let kind = js::string(wait, "kind").unwrap_or("");
    if let (true, Some(repo), Some(number)) = (kind == "pr", js::filled(wait, "repo"), js::num(wait, "prNumber").filter(|n| *n != 0.0)) {
        return format!("pr {repo}#{}", js::number_text(number));
    }
    match js::filled(wait, "label").or_else(|| js::filled(wait, "at")) {
        Some(label) => format!("{kind} \"{label}\""),
        None => kind.to_string(),
    }
}

fn describe_declared(wait: &Value) -> String {
    let kind = js::string(wait, "kind").unwrap_or("");
    if kind == "pr" {
        return format!("pr {}#{}", text(wait, "repo"), js::text(js::field(wait, "number")));
    }
    let named = ["task_id", "who", "at"].iter().find_map(|k| js::string(wait, k)).unwrap_or("");
    format!("{kind} \"{named}\"")
}

/// What the agent reads back: the server's verdict, not its own declaration.
fn answer(declared: &str, sent: &[Value], state: Option<&Value>) -> String {
    let Some(state) = state else {
        return "Declared, but this chat shows no close state (archived, or run by a board card).".into();
    };
    let pending = js::array(state, "waits").into_iter().flatten().map(describe_wait).collect::<Vec<_>>().join(", ");
    let phase = js::string(state, "phase").unwrap_or("");
    // A turn is always open while this runs: `working` alone is not a failure.
    let later = if phase == "working" { " It shows once this turn ends." } else { "" };
    if declared == "closable" {
        if !pending.is_empty() {
            return format!("Declared closable, but still pending: {pending}; close or withdraw them, or declare what you wait for.");
        }
        return if phase == "working" { "Declared: it shows once this turn ends." } else { "Declared: the chat can be closed." }.into();
    }
    if phase == "closable" {
        return "Declared, but nothing you listed is still pending: the chat can be closed.".into();
    }
    let waited = if pending.is_empty() { sent.iter().map(describe_declared).collect::<Vec<_>>().join(", ") } else { pending };
    format!("Declared: waiting for {waited}.{later}")
}

impl Bridge {
    pub(crate) async fn declare_close_state(&self, args: &Value) -> Tool {
        let refuse = |what: &str| fail(format!("declare_close_state: {what}"));
        let Some(declared) = js::string(args, "state").filter(|s| matches!(*s, "closable" | "waiting")) else {
            return refuse("'state' must be closable or waiting");
        };
        let reason = text(args, "reason");
        if reason.is_empty() {
            return refuse("'reason' (short string) is required");
        }
        let none = Vec::new();
        let raw = match js::some(args, "waits") {
            None => &none,
            Some(Value::Array(list)) => list,
            Some(_) => return refuse("'waits' must be an array"),
        };
        if declared == "closable" && !raw.is_empty() {
            return refuse("'waits' is not allowed when state is closable");
        }
        if declared == "waiting" && raw.is_empty() {
            return refuse("'waits' (non-empty array) is required when state is waiting");
        }
        let waits = raw.iter().enumerate().map(|(i, w)| parse_wait(w, i)).collect::<Tool<Vec<_>>>()?;
        let body = json!({ "state": declared, "reason": reason, "waits": waits });
        let res = self.call("PUT", &self.session_path("/close-state"), Some(&body)).await?;
        Ok(answer(declared, &waits, js::some(&res, "state")))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{answer, parse_wait};

    /// The words are `callDeclareCloseState`'s.
    #[test]
    fn the_declaration_is_read_back_as_the_servers_verdict() {
        let sent = [parse_wait(&json!({ "kind": "pr", "repo": " acme/widgets ", "number": "12", "task_id": "x" }), 0).unwrap()];
        assert_eq!(sent[0], json!({ "kind": "pr", "repo": "acme/widgets", "number": 12 }));
        let working = json!({ "phase": "working", "waits": [] });
        assert_eq!(answer("waiting", &sent, Some(&working)), "Declared: waiting for pr acme/widgets#12. It shows once this turn ends.");
        let pending = json!({ "phase": "waiting", "waits": [{ "kind": "question", "label": "" }] });
        assert_eq!(answer("closable", &[], Some(&pending)), "Declared closable, but still pending: question; close or withdraw them, or declare what you wait for.");
        let refused = parse_wait(&json!({ "kind": "person" }), 1).unwrap_err();
        assert_eq!(refused.message, "declare_close_state: waits[1].who is required for a person wait");
    }
}
