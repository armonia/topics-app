//! `server/routes/history.ts`: the stored thread of a chat, the full detail of
//! one tool call, and find inside a chat.

use rusqlite::Connection;
use serde_json::{json, Value};
use topics_server_core::js;

use crate::topics::previews::not_person_row_sql;
use super::{decoded, js_number, js_string, js_trim, match_route, set, text_of, truthy, Answer};
use crate::policy::{is_turn_still_live, should_consult_broker, BrokerTurnState, HistoryCleanupInput};
use crate::intake::{mark_held_row, HELD_ROWS_SQL};
use crate::ports::{HistoryPorts, MessageColumns};

/// `HISTORY_PAGE_MAX_BYTES` (`shared/history-paging.ts`).
pub const PAGE_MAX_BYTES: usize = 256 * 1024;
/// `CONTEXT_PREFIX` (`shared/prompt-number.ts`).
const CONTEXT_PREFIX: &str = "[Chat messages since your last reply";
/// How many messages after the carrier the tool detail fallback reads.
const CARRIER_RUN_SCAN_LIMIT: i64 = 500;
const FIND_BATCH: usize = 16;
/// In UTF-16 units, as `query.length`.
const FIND_MAX_QUERY: usize = 500;

/// Keeps the tail of `rows` that fits in `budget` serialized units, never fewer
/// than one row; the rows before the one that broke the budget are never shaped.
pub fn tail_within_budget(len: usize, budget: usize, mut to_wire: impl FnMut(usize) -> Value) -> Vec<Value> {
    let mut kept = Vec::new();
    let mut sum = 0;
    for i in (0..len).rev() {
        let wire = to_wire(i);
        sum += js::stringify(&wire).encode_utf16().count();
        if sum > budget {
            if kept.is_empty() {
                kept.push(wire);
            }
            break;
        }
        kept.push(wire);
    }
    kept.reverse();
    kept
}

fn len_of(value: &Value) -> usize {
    match value {
        Value::Array(a) => a.len(),
        Value::String(s) => s.len(),
        _ => 0,
    }
}

/// `array.slice(0, max(0, length - offset))` then, unless everything was asked, `slice(-limit)`.
fn window<T: Clone>(rows: &[T], offset: f64, limit: f64) -> Vec<T> {
    let end = if offset > 0.0 { (rows.len() as f64 - offset).max(0.0) as usize } else { rows.len() };
    let start = if limit.is_finite() { end.saturating_sub(limit as usize) } else { 0 };
    rows.get(start..end).map(<[T]>::to_vec).unwrap_or_default()
}

/// The texts of a provider or transcript `content`: a string, or the text parts joined.
fn content_text(content: &Value) -> Option<String> {
    match content {
        Value::String(s) => Some(s.clone()),
        Value::Array(parts) => {
            if parts.iter().any(Value::is_null) {
                return None;
            }
            Some(
                parts
                    .iter()
                    .filter(|c| c["type"] == "text")
                    .map(|c| match c.get("text") {
                        None | Some(Value::Null) => String::new(),
                        Some(t) => js_string(t),
                    })
                    .collect::<Vec<_>>()
                    .join("\n"),
            )
        }
        _ => Some(String::new()),
    }
}

fn is_real(message: &Value, partials_with_body: &[String]) -> bool {
    message["content"].as_str().is_some_and(|c| !js_trim(c).is_empty())
        || len_of(&message["toolCalls"]) > 0
        || len_of(&message["blocks"]) > 0
        || partials_with_body.iter().any(|id| id == text_of(message, "id"))
}

/// `GET|POST /api/history/:sessionKey`. `body` is `readJSON` of a POST, `null` for a GET.
pub fn history(
    ports: &dyn HistoryPorts,
    method: &str,
    path: &str,
    query: &[(String, String)],
    body: &Value,
) -> Option<Answer> {
    let raw = path.strip_prefix("/api/history/")?;
    let session_key = match decoded(raw) {
        Ok(key) => key,
        Err(answer) => return Some(answer),
    };
    if session_key.is_empty() || (method != "POST" && method != "GET") {
        return None;
    }
    Some(answer(ports, &session_key, query, body))
}

fn answer(ports: &dyn HistoryPorts, key: &str, query: &[(String, String)], body: &Value) -> Answer {
    let param = |name: &str| -> Value {
        match body.get(name) {
            Some(v) if !v.is_null() => v.clone(),
            _ => query.iter().find(|(k, _)| k == name).map(|(_, v)| Value::String(v.clone())).unwrap_or(Value::Null),
        }
    };
    let raw_limit = param("limit");
    let explicit = !raw_limit.is_null() && raw_limit != "";
    let asked = js_number(&raw_limit);
    let wants_all = explicit && asked.is_finite() && asked <= 0.0;
    let limit = if wants_all {
        f64::INFINITY
    } else if explicit && asked.is_finite() {
        asked.trunc().max(1.0).min(500.0)
    } else {
        50.0
    };
    let raw_offset = param("offset");
    let offset = if raw_offset.is_null() { 0.0 } else { js_number(&raw_offset) };
    let offset = if offset.is_finite() { offset.trunc().max(0.0) } else { 0.0 };
    let before = param("before").as_str().filter(|s| !s.is_empty()).map(str::to_string);

    let capped_read = !wants_all || before.is_some();
    // The row of a turn in flight is written before it is read.
    if before.is_none() {
        ports.flush_turn_body(key);
    }
    let skeleton = capped_read.then(|| ports.load_thread_skeleton(key));
    let mut partial_rows: std::collections::HashMap<String, Value> = Default::default();
    let from_skeleton = skeleton.is_some();
    // The rows a machine wrote, when the skeleton says so of each node.
    let machine: Option<Vec<String>> = skeleton.as_ref().filter(|s| s.iter().any(|n| n.get("machine").is_some())).map(|s| {
        s.iter().filter(|n| truthy(&n["machine"])).map(|n| text_of(n, "id").to_string()).collect()
    });
    let local: Vec<Value> = match skeleton {
        Some(skeleton) => {
            let partials: Vec<Value> = skeleton.iter().filter(|n| truthy(&n["partial"])).cloned().collect();
            for m in ports.load_thread_rows(&partials) {
                partial_rows.insert(text_of(&m, "id").to_string(), m);
            }
            skeleton
                .into_iter()
                .map(|mut n| {
                    if let Some(row) = partial_rows.get(text_of(&n, "id")) {
                        return row.clone();
                    }
                    // The node becomes the stub: one is made per message of the chat.
                    if let Some(stub) = n.as_object_mut() {
                        stub.remove("partial");
                        stub.remove("machine");
                        let envelope = stub.remove("ctxPrefix").is_some_and(|v| truthy(&v));
                        stub.insert("content".into(), if envelope { CONTEXT_PREFIX.into() } else { "".into() });
                        stub.insert("timestamp".into(), "".into());
                        if stub.get("role").is_none_or(Value::is_null) {
                            stub.insert("role".into(), "assistant".into());
                        }
                    }
                    n
                })
                .collect()
        }
        None => ports.load_local_messages(key, MessageColumns { blocks: true, tool_calls: true, tool_outputs: false }),
    };
    // Unknown is not empty: taken as empty, the cleanup below would delete the answers this list keeps.
    let partials_with_body = if capped_read {
        ports.message_ids(
            "SELECT id FROM messages WHERE session_key = ? AND partial = 1 AND ((blocks IS NOT NULL AND length(blocks) > 2) OR (tool_calls IS NOT NULL AND length(tool_calls) > 2))",
            key,
        )
    } else {
        Some(Vec::new())
    };
    let coordinator = ports.is_global_orchestrator_session(key);
    // "Is it streaming?" is not asked of this process's memory alone: see `policy`.
    // Read before the stream: the hold goes once the stream is over.
    let boot_held = ports.boot_held(key);
    let stream_in_memory = ports.is_streaming(key).is_some();
    let has_partial_rows = local.iter().any(|m| truthy(&m["partial"]));
    let broker_state = (!coordinator && !boot_held && should_consult_broker(stream_in_memory, has_partial_rows)).then(|| ports.broker_turn_state(key));
    let active = boot_held || partials_with_body.is_none() || is_turn_still_live(HistoryCleanupInput { stream_in_memory, has_partial_rows, broker_state });
    if broker_state == Some(BrokerTurnState::Open) {
        eprintln!("[History] {key}: the broker says the turn is open, cleanup skipped");
    }
    let partials_with_body = partials_with_body.unwrap_or_default();
    // Moved, not copied: the thread is as long as the chat, the page is not.
    let (mut complete, dropped): (Vec<Value>, Vec<Value>) =
        local.into_iter().partition(|m| active || !truthy(&m["partial"]) || is_real(m, &partials_with_body));
    if !active {
        for m in &dropped {
            ports.delete_message_reparenting(text_of(m, "id"));
        }
        for m in complete.iter_mut().filter(|m| truthy(&m["partial"])) {
            ports.close_partial(text_of(m, "id"));
            set(m, "partial", false.into());
            // The cached partial row is the same object in Bun.
            if let Some(row) = partial_rows.get_mut(text_of(m, "id")) {
                set(row, "partial", false.into());
            }
        }
    }

    if !complete.is_empty() {
        let total = complete.len();
        let cut = before.as_ref().and_then(|b| complete.iter().position(|m| m["id"] == b.as_str())).unwrap_or(total);
        let stubs = window(complete.get(..cut).unwrap_or_default(), offset, limit);
        let page: Vec<Value> = match from_skeleton {
            true => {
                let missing: Vec<Value> = stubs.iter().filter(|m| !partial_rows.contains_key(text_of(m, "id"))).cloned().collect();
                let mut fetched: std::collections::HashMap<String, Value> =
                    ports.load_thread_rows(&missing).into_iter().map(|m| (text_of(&m, "id").to_string(), m)).collect();
                stubs
                    .iter()
                    .filter_map(|m| partial_rows.get(text_of(m, "id")).cloned().or_else(|| fetched.remove(text_of(m, "id"))))
                    .collect()
            }
            false => stubs,
        };
        let machine = machine.unwrap_or_else(|| {
            ports.message_ids(&format!("SELECT id FROM messages WHERE session_key = ? AND role = 'user' AND {}", not_person_row_sql("blocks")), key).unwrap_or_default()
        });
        let numbers = ports.prompt_numbers(&complete, &machine);
        let held = ports.message_ids(HELD_ROWS_SQL, key).unwrap_or_default();
        let stream = ports.is_streaming(key);
        let content = stream.as_ref().and_then(|_| ports.stream_content(key));
        let last = page.len().checked_sub(1);
        let shape = |i: usize, mut row: Value| -> Value {
            mark_held_row(&mut row, &held);
            if let Some(n) = numbers.get(text_of(&row, "id")).filter(|n| truthy(n)) {
                set(&mut row, "promptNumber", n.clone());
            }
            let live = |row: &Value| row["role"] == "assistant" && truthy(&row["partial"]);
            if let Some(content) = content.as_ref().filter(|_| Some(i) == last && live(&row)) {
                if let Some(text) = content.get("content") {
                    set(&mut row, "content", text.clone());
                }
                if truthy(&content["thinking"]) {
                    set(&mut row, "thinking", content["thinking"].clone());
                }
            }
            if stream.is_some() && live(&row) {
                row = ports.as_replayed(row, key);
            }
            if stream.is_some() && Some(i) == last && live(&row) {
                row = ports.with_live_tool_tails(row, key);
            }
            let quota = ports.quota_pct(&row, key);
            let mut row = ports.lean_row(row);
            if let Some(pct) = quota {
                set(&mut row, "quotaPct", json!(pct));
            }
            ports.with_media_sizes(row)
        };
        let orphaned = complete.last().is_some_and(|m| m["role"] == "user");
        let stripped: Vec<Value> = if wants_all {
            let rows = if capped_read { ports.hydrate_message_bodies(page, false) } else { page };
            rows.into_iter().enumerate().map(|(i, m)| shape(i, m)).collect()
        } else {
            tail_within_budget(page.len(), PAGE_MAX_BYTES, |i| {
                let row = page.get(i).cloned().unwrap_or(Value::Null);
                let hydrated = ports.hydrate_message_bodies(vec![row.clone()], false).pop().unwrap_or(row);
                shape(i, hydrated)
            })
        };
        let markers = ports.compaction_markers(key);
        let turn = ports.turn_state(key).filter(truthy);
        let state = stream.as_ref().map(|s| {
            super::object(vec![("startedAt", s.get("startedAt").cloned()), ("isThinking", s.get("isThinking").cloned())])
        });
        let mut body = json!({
            "messages": [], "total": total, "hasOrphanedMessage": orphaned,
            "isStreaming": stream.is_some(), "streamState": state, "compactionMarkers": markers,
        });
        // Put in place, not passed to `json!`: it would copy the whole page.
        set(&mut body, "messages", Value::Array(stripped));
        if let Some(turn) = turn {
            set(&mut body, "turn", turn);
        }
        return Answer::ok(body);
    }

    // The coordinator never falls back to provider or transcript history.
    if coordinator {
        return Answer::ok(json!({ "messages": [], "total": 0 }));
    }
    from_provider(ports, key, wants_all, limit, offset)
        .or_else(|| from_transcript(ports, key, limit, offset))
        .unwrap_or_else(|| Answer::ok(json!({ "messages": [], "total": 0 })))
}

/// Migration of the provider's history into the local table.
fn from_provider(ports: &dyn HistoryPorts, key: &str, wants_all: bool, limit: f64, offset: f64) -> Option<Answer> {
    let fetch = if wants_all { 1000.0 } else { limit + offset };
    let data = match ports.provider_history(key, fetch) {
        Ok(data) => data?,
        Err(error) => {
            eprintln!("[Messages] gateway migration failed for {key}: {error}");
            return None;
        }
    };
    let result = &data["result"];
    let list = if truthy(&result["messages"]) { &result["messages"] } else { &result["details"]["messages"] };
    let list = list.as_array().filter(|l| !l.is_empty())?;
    for message in list {
        // A null entry throws in Bun and ends the migration here.
        if message.is_null() {
            return None;
        }
        let Some(role) = message["role"].as_str().filter(|r| *r == "user" || *r == "assistant") else { continue };
        if !truthy(&message["content"]) {
            continue;
        }
        let content = content_text(&message["content"])?;
        if !js_trim(&content).is_empty() && !content.starts_with(CONTEXT_PREFIX) {
            ports.append_local_message(key, role, &content);
        }
    }
    let migrated = ports.load_local_messages(key, MessageColumns { blocks: true, tool_calls: true, tool_outputs: true });
    let total = migrated.len();
    Some(Answer::ok(json!({ "messages": window(&migrated, offset, limit), "total": total })))
}

/// The last resort: the transcript file of the session.
fn from_transcript(ports: &dyn HistoryPorts, key: &str, limit: f64, offset: f64) -> Option<Answer> {
    let dir = ports.sessions_dir();
    let store: Value = serde_json::from_slice(&std::fs::read(dir.join("sessions.json")).ok()?).ok()?;
    let session = store.get(key)?.get("sessionId").filter(|id| truthy(id))?;
    let file = topics_server_core::paths::join(&dir, &format!("{}.jsonl", js_string(session)));
    let transcript = match ports.read_transcript(&file) {
        Ok(text) => text?,
        Err(error) => {
            eprintln!("[Messages] JSONL migration failed for {key}: {error}");
            return None;
        }
    };
    let mut messages = Vec::new();
    let mut skipped = 0;
    for line in transcript.split('\n').filter(|l| !l.is_empty()) {
        let parsed = serde_json::from_str::<Value>(line).ok().filter(|d| !d.is_null());
        let Some(entry) = parsed else {
            skipped += 1;
            continue;
        };
        if entry["type"] != "message" || !truthy(&entry["message"]) {
            continue;
        }
        let message = &entry["message"];
        let Some(role) = message["role"].as_str().filter(|r| *r == "user" || *r == "assistant") else { continue };
        let Some(text) = content_text(&message["content"]) else {
            skipped += 1;
            continue;
        };
        if !js_trim(&text).is_empty() && !text.starts_with(CONTEXT_PREFIX) {
            messages.push(super::object(vec![("role", Some(role.into())), ("content", Some(text.into())), ("timestamp", entry.get("timestamp").cloned())]));
        }
    }
    if skipped > 0 {
        eprintln!("[History] migration skipped {skipped} malformed line(s) for session {key}");
    }
    // The one write this transcript ever gets.
    for m in &messages {
        ports.append_local_message(key, text_of(m, "role"), text_of(m, "content"));
    }
    let total = messages.len();
    Some(Answer::ok(json!({ "messages": window(&messages, offset, limit), "total": total })))
}

fn find_tool_call(message: &Value, id: &str) -> Option<Value> {
    let from_blocks = message["blocks"]
        .as_array()
        .and_then(|blocks| blocks.iter().find(|b| b["kind"] == "tool" && b["toolCall"]["id"] == id))
        .map(|b| b["toolCall"].clone());
    from_blocks.or_else(|| message["toolCalls"].as_array()?.iter().find(|c| c["id"] == id).cloned())
}

/// A client coalesces work-only messages and asks every row with the first one's id.
fn find_in_following(ports: &dyn HistoryPorts, db: &Connection, carrier: &str, id: &str) -> rusqlite::Result<Option<Value>> {
    use rusqlite::OptionalExtension;
    let at = db
        .query_row("SELECT session_key, sort_order FROM messages WHERE id = ?", [carrier], |r| {
            Ok((r.get::<_, rusqlite::types::Value>(0)?, r.get::<_, rusqlite::types::Value>(1)?))
        })
        .optional()?;
    let Some((session, order)) = at else { return Ok(None) };
    let mut statement = db.prepare("SELECT id, blocks, tool_calls FROM messages WHERE session_key = ? AND sort_order > ? ORDER BY sort_order ASC LIMIT ?")?;
    let mut rows = statement.query(rusqlite::params![session, order, CARRIER_RUN_SCAN_LIMIT])?;
    while let Some(row) = rows.next()? {
        // A cheap text probe first: only the row that mentions the id is parsed.
        let mentions = |column: rusqlite::types::Value| ports.decode_column(column).is_some_and(|t| t.contains(id));
        if !mentions(row.get(1)?) && !mentions(row.get(2)?) {
            continue;
        }
        let found = ports.get_message_by_id(&row.get::<_, String>(0)?).and_then(|m| find_tool_call(&m, id));
        if found.is_some() {
            return Ok(found);
        }
    }
    Ok(None)
}

/// `GET /api/messages/:messageId/tool/:toolCallId/detail`.
pub fn tool_detail(ports: &dyn HistoryPorts, db: &Connection, method: &str, path: &str) -> Option<Answer> {
    if method != "GET" {
        return None;
    }
    let params = match match_route(path, "/api/messages/:messageId/tool/:toolCallId/detail") {
        Ok(params) => params?,
        Err(answer) => return Some(answer),
    };
    let [message_id, call_id] = params.as_slice() else { return None };
    let Some(message) = ports.get_message_by_id(message_id) else { return Some(Answer::error(404, "message not found")) };
    let found = match find_tool_call(&message, call_id) {
        Some(call) => Some(call),
        None => match find_in_following(ports, db, message_id, call_id) {
            Ok(found) => found,
            Err(error) => return Some(Answer::error(500, &error.to_string())),
        },
    };
    Some(match found {
        Some(call) => Answer::ok(json!({ "detail": call["detail"], "args": call["args"] })),
        None => Answer::error(404, "tool call not found"),
    })
}

/// `POST /api/history-find`. Dropping the request stops the walk between two batches.
pub fn history_find(ports: &dyn HistoryPorts, method: &str, path: &str, body: &Value) -> Option<Answer> {
    if path != "/api/history-find" || method != "POST" {
        return None;
    }
    let key = text_of(body, "sessionKey");
    let query = text_of(body, "query");
    let match_case = body["matchCase"] == true;
    if key.is_empty() {
        return Some(Answer::error(400, "sessionKey required"));
    }
    if query.encode_utf16().count() > FIND_MAX_QUERY {
        return Some(Answer::error(400, "query too long"));
    }
    let mut result = json!({ "total": 0, "hits": [], "truncated": false });
    if query.is_empty() {
        return Some(Answer::ok(result));
    }
    ports.flush_turn_body(key);
    let lean = ports.load_local_messages(key, MessageColumns { blocks: false, tool_calls: false, tool_outputs: true });
    for batch in lean.chunks(FIND_BATCH) {
        let slice = ports.hydrate_message_bodies(batch.to_vec(), true);
        ports.append_chat_find(&mut result, &slice, query, match_case);
    }
    Some(Answer::ok(result))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_budget_keeps_the_tail_and_never_fewer_than_one_row() {
        let rows = ["aaaa", "bbbb", "cccc"];
        let shaped = std::cell::RefCell::new(Vec::new());
        let kept = tail_within_budget(rows.len(), 12, |i| {
            shaped.borrow_mut().push(i);
            rows[i].into()
        });
        assert_eq!(kept, vec![Value::from("bbbb"), Value::from("cccc")]);
        // The row that broke the budget is read, those before it never.
        assert_eq!(*shaped.borrow(), [2, 1, 0]);
        assert_eq!(tail_within_budget(3, 1, |i| rows[i].into()).len(), 1);
    }

    #[test]
    fn the_window_is_slice_after_slice() {
        let rows = [1, 2, 3, 4];
        assert_eq!(window(&rows, 1.0, 2.0), [2, 3]);
        assert_eq!(window(&rows, 9.0, 2.0), [0; 0]);
        assert_eq!(window(&rows, 0.0, f64::INFINITY), rows);
    }
}
