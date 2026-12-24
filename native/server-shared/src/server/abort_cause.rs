//! `server/lib/abort-cause.ts`: who stopped a turn.
//!
//! Bun marks a request it built itself on the object; here [`InternalRequest`]
//! is that mark, and `internal` is whether a request is one.

use serde_json::{json, Value};

/// `SEND_NOW_STOP_CAUSE` of `shared/types.ts` (group g1 of this crate).
const SEND_NOW_STOP_CAUSE: &str = "send-now";

pub const MACHINE_STOP_CAUSE_LIST: [&str; 3] = ["stall", "superseded", "wall-clock"];

/// The header that carries the cause on a route the person also uses.
pub const STOP_CAUSE_HEADER: &str = "x-topics-stop-cause";

/// "stall", "superseded" or "wall-clock".
pub type MachineStopCause = String;
/// "user" or a [`MachineStopCause`].
pub type StopCause = String;

pub fn is_machine_stop(cause: &Value) -> bool {
    cause.as_str().is_some_and(|c| MACHINE_STOP_CAUSE_LIST.contains(&c))
}

pub fn is_wanted_stop(cause: &Value) -> bool {
    cause.as_str() == Some("user") || is_machine_stop(cause)
}

/// What a tool still open says when the machine stopped its turn (stored text).
pub fn machine_stop_tool_error(cause: &str) -> Option<&'static str> {
    match cause {
        "stall" => Some("Fermato: il turno è stato riciclato perché sembrava fermo"),
        "superseded" => Some("Fermato: il lavoro della card è già atterrato o è passato altrove"),
        "wall-clock" => Some("Fermato: la delega ha raggiunto la durata massima"),
        _ => None,
    }
}

/// A request the server builds for its own routes.
#[derive(Clone, Debug)]
pub struct InternalRequest {
    pub method: &'static str,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

/// Who stopped the turn: `declared` counts only on a request the server built.
pub fn stop_cause_of(internal: bool, declared: &Value) -> StopCause {
    match declared.as_str() {
        Some(cause) if internal && MACHINE_STOP_CAUSE_LIST.contains(&cause) => cause.to_string(),
        _ => "user".to_string(),
    }
}

pub fn stop_reaches_subagents(internal: bool, declared: &Value) -> bool {
    stop_cause_of(internal, declared) == "user" && declared.as_str() != Some(SEND_NOW_STOP_CAUSE)
}

pub fn internal_abort_request(session_key: &str, cause: &str) -> InternalRequest {
    InternalRequest {
        method: "POST",
        url: "http://localhost/api/chat/abort".to_string(),
        headers: vec![("Content-Type".to_string(), "application/json".to_string())],
        body: topics_server_core::js::stringify(&json!({ "sessionKey": session_key, "cause": cause })),
    }
}
