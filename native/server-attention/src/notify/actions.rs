//! `shared/notify-actions.ts`: the buttons of a notification and the call each makes.

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::text;

/// Above this a question shows no button at all.
pub const MAX_NOTIFY_ACTIONS: usize = 2;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NotifyAction {
    pub id: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum NotifyVerb {
    Answer { text: String },
    Approve,
    Requeue,
}

#[derive(Debug, Clone, PartialEq)]
pub enum NotifyEvent<'a> {
    /// `None`: the delivery asks nothing. `Some`: the options of its question.
    ReviewReady { question: Option<&'a [String]> },
    Parked,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NotifyActionRequest {
    pub method: &'static str,
    pub path: String,
    pub body: Value,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ActionBundle {
    pub actions: Vec<NotifyAction>,
    pub requests: Map<String, Value>,
}

/// `encodeURIComponent`.
pub fn encode_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// `decodeURIComponent`; `None` where it throws.
fn decode_component(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'%' {
            out.push(bytes[i]);
            i += 1;
            continue;
        }
        let high = (*bytes.get(i + 1)? as char).to_digit(16)?;
        let low = (*bytes.get(i + 2)? as char).to_digit(16)?;
        out.push((high * 16 + low) as u8);
        i += 3;
    }
    String::from_utf8(out).ok()
}

fn action(id: impl Into<String>, title: impl Into<String>) -> NotifyAction {
    NotifyAction { id: id.into(), title: title.into() }
}

pub fn build_notify_actions(event: &NotifyEvent) -> Vec<NotifyAction> {
    match event {
        NotifyEvent::Parked => vec![action("requeue", "Rimetti in coda")],
        NotifyEvent::ReviewReady { question: None } => vec![action("approve", "Approva")],
        NotifyEvent::ReviewReady { question: Some(options) } => {
            let options: Vec<&str> = options.iter().map(|o| text::trim(o)).filter(|o| !o.is_empty()).collect();
            if options.is_empty() || options.len() > MAX_NOTIFY_ACTIONS {
                return Vec::new();
            }
            options.into_iter().map(|o| action(format!("answer:{}", encode_component(o)), o)).collect()
        }
    }
}

pub fn decode_notify_action(id: &str) -> Option<NotifyVerb> {
    match id {
        "approve" => Some(NotifyVerb::Approve),
        "requeue" => Some(NotifyVerb::Requeue),
        _ => {
            let answer = decode_component(id.strip_prefix("answer:")?)?;
            (!text::trim(&answer).is_empty()).then_some(NotifyVerb::Answer { text: answer })
        }
    }
}

/// The paths a push payload may ask the service worker to call.
pub fn is_board_action_path(path: &str) -> bool {
    let segment = |s: &str| !s.is_empty();
    let parts: Vec<&str> = path.split('/').collect();
    match parts.as_slice() {
        ["", "api", "boards", project, "tasks", task] => segment(project) && segment(task),
        ["", "api", "boards", project, "tasks", task, verb] => segment(project) && segment(task) && !verb.is_empty() && verb.bytes().all(|b| b.is_ascii_lowercase() || b == b'-'),
        ["", "api", "projects", project, "quota", verb] => segment(project) && ["continue", "extend", "hold"].contains(verb),
        _ => false,
    }
}

pub fn notify_action_request(verb: &NotifyVerb, project_id: &str, task_id: &str) -> Option<NotifyActionRequest> {
    if project_id.is_empty() || task_id.is_empty() {
        return None;
    }
    let base = format!("/api/boards/{}/tasks/{}", encode_component(project_id), encode_component(task_id));
    Some(match verb {
        NotifyVerb::Answer { text } => NotifyActionRequest { method: "POST", path: format!("{base}/review"), body: json!({ "decision": "reject", "comment": text }) },
        NotifyVerb::Approve => NotifyActionRequest { method: "POST", path: format!("{base}/review"), body: json!({ "decision": "approve" }) },
        NotifyVerb::Requeue => NotifyActionRequest { method: "PATCH", path: base, body: json!({ "status": "todo" }) },
    })
}

pub fn build_notify_action_bundle(event: &NotifyEvent, project_id: &str, task_id: &str) -> ActionBundle {
    let mut bundle = ActionBundle::default();
    for action in build_notify_actions(event) {
        let Some(verb) = decode_notify_action(&action.id) else { continue };
        let Some(request) = notify_action_request(&verb, project_id, task_id) else { continue };
        bundle.requests.insert(action.id.clone(), serde_json::to_value(request).unwrap_or(Value::Null));
        bundle.actions.push(action);
    }
    bundle
}

/// The two buttons of a project's pause alert.
pub fn project_pause_action_bundle(project_id: &str) -> ActionBundle {
    let id = encode_component(project_id);
    let mut bundle = ActionBundle::default();
    for (name, title, verb) in [("quota-continue", "Continua", "continue"), ("quota-hold", "Pausa fino a domani", "hold")] {
        bundle.actions.push(action(name, title));
        bundle.requests.insert(name.into(), json!({ "method": "POST", "path": format!("/api/projects/{id}/quota/{verb}"), "body": {} }));
    }
    bundle
}
