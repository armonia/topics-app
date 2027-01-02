//! `boot/headless-turns.ts`: how a turn nobody is watching (a card's, a
//! reattach after a restart, a wake) is started and followed to its end.

use serde_json::{json, Map, Value};

use super::js_values::length;
use crate::ports::{HeadlessHost, HeadlessResponse};

pub const DEFAULT_STALL_IDLE_MS: i64 = 5 * 60_000;

fn cancelled(cause: &str, detail: String) -> Value {
    json!({ "end": "cancelled", "cause": cause, "detail": detail })
}

fn provider_error(detail: String) -> Value {
    json!({ "end": "error", "cause": "provider-error", "detail": detail })
}

fn normal_end() -> Value {
    json!({ "end": "end_turn" })
}

/// An error answer of the route is not a turn that ended normally.
pub fn rejected_turn(status: u16, what: &str) -> Option<Value> {
    match status {
        200..=299 => None,
        409 => Some(cancelled("turn-in-flight", format!("POST {what} → HTTP 409 (stream già in volo)"))),
        _ => Some(provider_error(format!("POST {what} → HTTP {status}"))),
    }
}

fn last_units(text: &str, count: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    String::from_utf16_lossy(&units[units.len().saturating_sub(count)..])
}

/// The transcript tail the stall judge reads; `None` when there is nothing.
pub fn stall_transcript_tail(messages: &[Value]) -> Option<String> {
    if messages.is_empty() {
        return None;
    }
    let tail: Vec<String> = messages[messages.len().saturating_sub(6)..]
        .iter()
        .map(|message| {
            let text = match message.get("content") {
                Some(Value::String(text)) => text.clone(),
                None | Some(Value::Null) => "\"\"".to_string(),
                Some(other) => topics_server_core::js::stringify(other),
            };
            let text = if length(&text) > 1500 { last_units(&text, 1500) } else { text };
            format!("{}: {text}", message.get("role").and_then(Value::as_str).unwrap_or("undefined"))
        })
        .collect();
    Some(last_units(&tail.join("\n---\n"), 6000)).filter(|t| !t.is_empty())
}

/// The line logged when the stall watch rearms.
pub fn rearm_message(reason: &str, session_key: &str) -> String {
    let why = match reason {
        "human" => "a person is in the loop (question or permission), their time doesn't count",
        "freeze" => "one of its commands is frozen by the swap brake, that wait is ours",
        "background" => "its background work is still running, the judge is not asked",
        "subagent" => "it waits in the foreground for a sub-agent, that wait is ours",
        "tool" => "a tool call is still running, the judge is not asked",
        "checks" => "our pre-review checks are running for its card, that wait is ours",
        _ => "judge says alive, still watching",
    };
    format!("[turn] stall watch rearmed on {session_key}: {why}")
}

#[derive(Debug, Clone, Copy, Default)]
pub struct HeadlessOptions {
    pub timeout_ms: i64,
    pub idle_ms: Option<i64>,
}

/// One watcher for both headless entries. Every chunk is a sign of life; the
/// end is the one the route deposited.
fn watch_body(host: &dyn HeadlessHost, mut response: HeadlessResponse, session_key: &str, options: HeadlessOptions, tag: &str) -> Result<Value, String> {
    let idle = options.idle_ms.unwrap_or(DEFAULT_STALL_IDLE_MS);
    let started = topics_server_core::js::now_ms();
    let mut watch = host.arm_stall(session_key, idle);
    let drained = loop {
        match response.body.read() {
            Ok(Some(chunk)) => {
                // A ping is no sign of life.
                if !host.is_sse_comment_only(&chunk) {
                    watch.note_activity();
                }
            }
            Ok(None) => break Ok(()),
            Err(error) => break Err(error),
        }
    };
    let stuck = watch.stuck();
    watch.clear();
    response.body.cancel();
    let elapsed = topics_server_core::js::now_ms() - started;
    if options.timeout_ms > 0 && elapsed > options.timeout_ms {
        eprintln!("[turn] {session_key}{tag}: over dispatchTimeoutMin - reporting only, no cut ({}min elapsed)", (elapsed + 30_000) / 60_000);
    }
    drained?;
    // The stall verdict is ours: it outranks whatever end was deposited.
    if stuck {
        host.take_turn_end(session_key);
        return Ok(cancelled("stall", format!("idle stall detector{tag}: judge found the session stuck (idle {idle}ms)")));
    }
    Ok(host.take_turn_end(session_key).unwrap_or_else(normal_end))
}

/// The row of the turn a refusal says is running already.
fn row_of_refusal(response: &mut HeadlessResponse) -> Option<String> {
    let mut body = Vec::new();
    while let Ok(Some(chunk)) = response.body.read() {
        body.extend(chunk);
    }
    serde_json::from_slice::<Value>(&body).ok()?["messageId"].as_str().filter(|id| !id.is_empty()).map(str::to_string)
}

fn start(host: &dyn HeadlessHost, session_key: &str, body: Map<String, Value>, what: &str) -> Result<Result<HeadlessResponse, Value>, String> {
    Ok(start_or_row(host, session_key, body, what)?.map_err(|(end, _)| end))
}

/// A refused turn is its end, and the row of the one in its place.
type Refused = (Value, Option<String>);

fn start_or_row(host: &dyn HeadlessHost, session_key: &str, body: Map<String, Value>, what: &str) -> Result<Result<HeadlessResponse, Refused>, String> {
    // A deposited end nobody took belongs to an older turn.
    host.take_turn_end(session_key);
    let body = topics_server_core::js::stringify(&Value::Object(body));
    let Some(mut response) = host.post_chat(&body)? else {
        let leg = what.strip_prefix("/api/chat").unwrap_or("");
        return Ok(Err((provider_error(format!("no stream from /api/chat{leg}")), None)));
    };
    Ok(match rejected_turn(response.status, what) {
        Some(end) => Err((end, row_of_refusal(&mut response))),
        None => Ok(response),
    })
}

fn object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

/// A fresh turn of an agent, with the message `content`.
pub fn run_headless_turn(host: &dyn HeadlessHost, session_key: &str, content: &str, options: HeadlessOptions, context_mode: Option<&str>, dispatched_for: &[String]) -> Result<Value, String> {
    let mut body = object(json!({
        "sessionKey": session_key,
        "messages": [{ "role": "user", "content": content }],
        "contextMode": context_mode.unwrap_or("full"),
        "dispatched": true,
    }));
    if !dispatched_for.is_empty() {
        body.insert("dispatchedFor".into(), json!(dispatched_for));
    }
    match start(host, session_key, body, "/api/chat")? {
        Err(end) => Ok(end),
        Ok(response) => watch_body(host, response, session_key, options, ""),
    }
}

/// Adopts the turn that survived a restart: no user message, the provider
/// declared, `dispatched` only for the dispatcher's own card turns.
pub fn run_headless_reattach(host: &dyn HeadlessHost, session_key: &str, options: HeadlessOptions, provider: Option<&str>, dispatched: bool) -> Result<Value, String> {
    let mut body = object(json!({ "sessionKey": session_key, "messages": [], "mode": "reattach" }));
    if dispatched {
        body.insert("dispatched".into(), json!(true));
    }
    body.insert("provider".into(), json!(provider.unwrap_or("claude-code")));
    let since = topics_server_core::js::now_ms();
    match start_or_row(host, session_key, body, "/api/chat (reattach)")? {
        // Somebody follows it already: its end is theirs, not «never started», which would send the card's turn again.
        Err((end, row)) if end["cause"] == "turn-in-flight" => {
            Ok(host.follow_live(session_key, row.as_deref(), since, options.idle_ms.unwrap_or(DEFAULT_STALL_IDLE_MS)).unwrap_or(end))
        }
        Err((end, _)) => Ok(end),
        Ok(response) => watch_body(host, response, session_key, options, " (reattach)"),
    }
}

/// The turn the CLI opens by itself (a monitor delivering).
pub fn run_headless_woken(host: &dyn HeadlessHost, session_key: &str, source: &[Value]) -> Result<Value, String> {
    let mut body = object(json!({ "sessionKey": session_key, "messages": [], "mode": "woken", "provider": "claude-code" }));
    if !source.is_empty() {
        body.insert("wokenSource".into(), Value::from(source.to_vec()));
    }
    match start(host, session_key, body, "/api/chat (woken)")? {
        Err(end) => Ok(end),
        Ok(mut response) => {
            while response.body.read()?.is_some() {}
            Ok(host.take_turn_end(session_key).unwrap_or_else(normal_end))
        }
    }
}

/// Stops a turn from inside the server; best effort.
pub fn abort_headless_turn(host: &dyn HeadlessHost, session_key: &str, cause: &str) {
    let _ = host.abort(session_key, cause);
}

/// Which provider still runs a turn for this session, if any.
pub fn live_turn_owner(host: &dyn HeadlessHost, session_key: &str) -> Option<&'static str> {
    let claims: Vec<(&'static str, bool)> = ["topics", "claude-code"].into_iter().filter_map(|name| Some((name, host.live_claim(name, session_key)?))).collect();
    host.pick_turn_owner(&claims)
}
