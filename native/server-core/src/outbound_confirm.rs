//! What becomes of a send confirmation whose turn is gone
//! (`shared/outbound-confirm.ts`, OUTBOUND-03).

use serde_json::{Map, Value};

/// The row's error once a Google confirmation lost its turn. Stored, not shown:
/// the client translates it.
pub const CONFIRM_EXPIRED_ERROR: &str = "Scaduta, non è partito niente"; // allow-italian: the stored value both servers write

pub fn is_google_call_tool(name: &str) -> bool {
    name == "google_call" || name.ends_with("__google_call")
}

/// Closes a Google confirmation nobody can execute any more: the call lived in
/// the turn that died. Mails are left out on purpose, their register sends them
/// after a restart.
pub fn expire_google_confirm(tc: &mut Map<String, Value>, now: i64) -> bool {
    let waiting = tc.get("status").and_then(Value::as_str) == Some("waiting_for_input");
    if !waiting || !tc.get("name").and_then(Value::as_str).is_some_and(is_google_call_tool) {
        return false;
    }
    tc.insert("status".into(), "error".into());
    tc.insert("error".into(), CONFIRM_EXPIRED_ERROR.into());
    if tc.get("endedAt").is_none_or(Value::is_null) {
        tc.insert("endedAt".into(), now.into());
    }
    true
}
