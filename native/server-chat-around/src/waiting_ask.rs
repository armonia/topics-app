//! "This chat is waiting for you", read from the row (`server/lib/waiting-ask.ts`).

use serde_json::Value;

fn awaiting(call: &Value, live_only: bool) -> bool {
    matches!(call["status"].as_str(), Some("waiting_for_input" | "awaiting_permission")) && !(live_only && call["askerGone"] == true)
}

/// A row that names no waiting status has nobody waiting, and says so without being
/// parsed: the turn ceiling asks the last row, megabytes of it, of every open chat.
fn parsed(json: Option<&str>) -> Vec<Value> {
    match json.filter(|j| j.contains("waiting_for_input") || j.contains("awaiting_permission")).and_then(|j| serde_json::from_str(j).ok()) {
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
