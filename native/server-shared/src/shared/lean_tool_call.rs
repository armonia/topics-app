//! `shared/lean-tool-call.ts`: the copies a tool call does not need on the wire
//! or on disk. `Cow::Borrowed` is where Bun returns the same reference.

use std::borrow::Cow;

use serde_json::{json, Map, Value};
use topics_server_core::js;

use crate::shared::views_util::{get, truthy, utf16_head, utf16_len};

/// How deep we look for the copy inside `detail`.
const MAX_DEPTH: usize = 2;
const TEXT_FIELDS: [&str; 4] = ["output", "content", "result", "text"];
/// The fields inside `detail` that carry large text blobs.
pub const STRIP_FIELDS: [&str; 3] = ["output", "content", "result"];
/// Above this many characters a string travels as a preview.
pub const WIRE_STRING_PREVIEW_CHARS: usize = 512;
/// How much of another session's answer travels with the page: the row that draws
/// it shows three lines without a click (CHAT-AGENTMSG-03), and the answer of a
/// foreground `spawn_agent` opens with up to 300 characters of heading.
pub const ANSWER_PREVIEW_CHARS: usize = 1024;
/// `shared/command-preview.ts`: how much of a command leaves the server. The
/// client reads it into words, and what counts in a chain is often far in.
pub const COMMAND_PREVIEW_CHARS: usize = 2_048;
const PREVIEW_MAX_DEPTH: usize = 6;

fn values(v: &Value) -> Box<dyn Iterator<Item = &Value> + '_> {
    match v {
        Value::Array(items) => Box::new(items.iter()),
        Value::Object(map) => Box::new(map.values()),
        _ => Box::new(std::iter::empty()),
    }
}

/// Is there, inside `value`, a string identical to `needle`?
pub fn contains_same_string(value: &Value, needle: &str, depth: usize) -> bool {
    match value {
        Value::String(s) => s == needle,
        _ if depth >= MAX_DEPTH => false,
        _ => values(value).any(|v| contains_same_string(v, needle, depth + 1)),
    }
}

fn is_object(v: &Value) -> bool {
    v.is_object() || v.is_array()
}

fn without(map: &Map<String, Value>, key: &str) -> Map<String, Value> {
    map.iter().filter(|(k, _)| *k != key).map(|(k, v)| (k.clone(), v.clone())).collect()
}

/// The same tool call without the duplicated `result`.
pub fn lean_tool_call(tc: &Value) -> Cow<'_, Value> {
    let Some(map) = tc.as_object() else { return Cow::Borrowed(tc) };
    match (map.get("detail"), map.get("result").and_then(Value::as_str)) {
        (Some(detail), Some(result)) if !result.is_empty() && is_object(detail) && contains_same_string(detail, result, 0) => {
            Cow::Owned(Value::Object(without(map, "result")))
        }
        _ => Cow::Borrowed(tc),
    }
}

/// `f` over every item, borrowing the whole list when none changed.
fn each<'a>(items: &'a [Value], f: impl Fn(&'a Value) -> Cow<'a, Value>) -> Cow<'a, [Value]> {
    let out: Vec<Cow<'a, Value>> = items.iter().map(f).collect();
    if out.iter().all(|c| matches!(c, Cow::Borrowed(_))) {
        Cow::Borrowed(items)
    } else {
        Cow::Owned(out.into_iter().map(Cow::into_owned).collect())
    }
}

pub fn lean_tool_calls(calls: &[Value]) -> Cow<'_, [Value]> {
    each(calls, lean_tool_call)
}

/// `f` on the `toolCall` of a block.
fn lean_block<'a>(block: &'a Value, f: fn(&Value) -> Cow<'_, Value>) -> Cow<'a, Value> {
    let Some(map) = block.as_object() else { return Cow::Borrowed(block) };
    let Some(tc) = map.get("toolCall").filter(|tc| truthy(Some(tc))) else { return Cow::Borrowed(block) };
    match f(tc) {
        Cow::Borrowed(_) => Cow::Borrowed(block),
        Cow::Owned(lean) => {
            let mut out = map.clone();
            out.insert("toolCall".into(), lean);
            Cow::Owned(Value::Object(out))
        }
    }
}

pub fn lean_blocks(blocks: &[Value]) -> Cow<'_, [Value]> {
    each(blocks, |b| lean_block(b, lean_tool_call))
}

fn list<'a>(map: &'a Map<String, Value>, key: &str) -> Option<&'a Vec<Value>> {
    map.get(key).and_then(Value::as_array).filter(|a| !a.is_empty())
}

/// A message ready for the wire: without the two copies the client does not read.
pub fn lean_message_for_wire(m: &Value) -> Cow<'_, Value> {
    let Some(map) = m.as_object().filter(|map| !truthy(map.get("partial"))) else { return Cow::Borrowed(m) };
    let blocks = list(map, "blocks");
    let lean = blocks.map(|b| lean_blocks(b));
    let drop_tool_calls = blocks.is_some() && list(map, "toolCalls").is_some();
    let changed = matches!(lean, Some(Cow::Owned(_)));
    if !changed && !drop_tool_calls {
        return Cow::Borrowed(m);
    }
    let mut out = if drop_tool_calls { without(map, "toolCalls") } else { map.clone() };
    if let Some(Cow::Owned(lean)) = lean {
        out.insert("blocks".into(), lean.into());
    }
    Cow::Owned(Value::Object(out))
}

pub fn lean_messages_for_wire(msgs: &[Value]) -> Cow<'_, [Value]> {
    each(msgs, lean_message_for_wire)
}

/// The `tool_calls` column, or `None` when there is nothing to write.
pub fn tool_calls_for_disk(calls: Option<&[Value]>) -> Option<String> {
    Some(js::stringify(&Value::Array(lean_tool_calls(calls?).into_owned())))
}

pub fn tool_calls_column_for_row(calls: Option<&[Value]>, blocks: Option<&[Value]>) -> Option<String> {
    match calls {
        Some(calls) if !calls.is_empty() && blocks_cover_tool_calls(blocks, calls) => Some("[]".into()),
        _ => tool_calls_for_disk(calls),
    }
}

/// An id as `Set.has` compares it: objects parsed apart are never the same.
fn same_id(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(_) | Value::Object(_), _) => false,
        _ => a == b,
    }
}

fn blocks_cover_tool_calls(blocks: Option<&[Value]>, calls: &[Value]) -> bool {
    let in_blocks: Vec<&Value> = blocks.unwrap_or_default().iter().filter_map(|b| get(b, "toolCall").and_then(|tc| get(tc, "id"))).collect();
    !in_blocks.is_empty() && calls.iter().all(|c| get(c, "id").is_some_and(|id| in_blocks.iter().any(|b| same_id(b, id))))
}

pub fn blocks_for_disk(blocks: Option<&[Value]>) -> Option<String> {
    Some(js::stringify(&Value::Array(lean_blocks(blocks?).into_owned())))
}

/// The outcome of a tool call as text, from whichever field carries it.
pub fn tool_call_result_text(tc: &Value) -> Option<&str> {
    let non_empty = |v: Option<&Value>| v.and_then(Value::as_str).filter(|s| !s.is_empty()).map(|_| ());
    if non_empty(get(tc, "result")).is_some() {
        return get(tc, "result").and_then(Value::as_str);
    }
    let detail = get(tc, "detail")?;
    TEXT_FIELDS.iter().find_map(|f| get(detail, f).and_then(Value::as_str).filter(|s| !s.is_empty()))
}

/// The entries of an object or an array, keyed as `Object.entries` keys them.
fn entries(v: &Value) -> Vec<(String, &Value)> {
    match v {
        Value::Array(items) => items.iter().enumerate().map(|(i, v)| (i.to_string(), v)).collect(),
        Value::Object(map) => map.iter().map(|(k, v)| (k.clone(), v)).collect(),
        _ => Vec::new(),
    }
}

/// Every long string cut to its head; `removed` counts the characters cut.
fn preview_long_strings(value: &Value, depth: usize, removed: &mut usize) -> Value {
    match value {
        Value::String(s) => {
            let len = utf16_len(s);
            if len <= WIRE_STRING_PREVIEW_CHARS {
                return value.clone();
            }
            *removed += len - WIRE_STRING_PREVIEW_CHARS;
            utf16_head(s, WIRE_STRING_PREVIEW_CHARS).into()
        }
        Value::Array(items) if depth < PREVIEW_MAX_DEPTH => items.iter().map(|v| preview_long_strings(v, depth + 1, removed)).collect(),
        Value::Object(map) if depth < PREVIEW_MAX_DEPTH => {
            Value::Object(map.iter().map(|(k, v)| (k.clone(), preview_long_strings(v, depth + 1, removed))).collect())
        }
        _ => value.clone(),
    }
}

/// Does the `result` of this call hold the words of another session, or what
/// became of a message sent to one (held, not sent)? That is the one output a
/// closed row draws, so it keeps its beginning on the wire.
pub fn holds_session_answer(tc: &Value) -> bool {
    let detail = &tc["detail"];
    match detail["type"].as_str() {
        Some("agent_message") => detail.get("via").is_some(),
        Some("sub_agent") => detail["via"] == "spawn_agent",
        _ => false,
    }
}

/// The command among a tool's arguments, cut to what travels and with its lines
/// (a heredoc is told by them).
pub fn command_preview(input: &Value) -> Option<String> {
    let command = input["command"].as_str()?.trim();
    (!command.is_empty()).then(|| utf16_head(command, COMMAND_PREVIEW_CHARS).to_string())
}

/// `tc` without its `movedOutput` mark: the mark is storage, never wire.
fn without_moved_mark(tc: Cow<'_, Value>) -> Cow<'_, Value> {
    match tc.as_object() {
        Some(map) if map.contains_key("movedOutput") => Cow::Owned(Value::Object(without(map, "movedOutput"))),
        _ => tc,
    }
}

/// `detail` as the history wire carries it.
pub fn strip_detail_text(tc: &Value) -> Cow<'_, Value> {
    let Some(det) = get(tc, "detail").filter(|d| is_object(d)) else { return without_moved_mark(Cow::Borrowed(tc)) };
    let moved = get(tc, "movedOutput").and_then(|m| get(m, "detail")).filter(|m| truthy(Some(m)));
    let kind = get(det, "type").and_then(Value::as_str);
    let (plan, shell) = (kind == Some("plan"), kind == Some("shell"));
    let mut bytes = 0.0_f64;
    let mut new_det = Map::new();
    let answers = holds_session_answer(tc);
    for (k, v) in entries(det) {
        if let Some(s) = v.as_str().filter(|s| answers && k == "result" && !s.is_empty()) {
            bytes += utf16_len(s).saturating_sub(ANSWER_PREVIEW_CHARS) as f64;
            new_det.insert(k, utf16_head(s, ANSWER_PREVIEW_CHARS).into());
            continue;
        }
        let strip = STRIP_FIELDS.contains(&k.as_str());
        if let Some(s) = v.as_str().filter(|s| strip && !s.is_empty()) {
            bytes += utf16_len(s) as f64;
            new_det.insert(k, "".into());
            continue;
        }
        // A field whose text left the row counts what it held.
        if let Some(held) = moved.and_then(|m| get(m, &k)).and_then(Value::as_f64).filter(|_| v.as_str() == Some("")) {
            bytes += held;
            new_det.insert(k, "".into());
            continue;
        }
        if plan && k == "text" {
            new_det.insert(k, v.clone());
            continue;
        }
        // The closed row reads the command of a shell into words: it alone keeps more of its head.
        if let Some(command) = v.as_str().filter(|_| shell && k == "command") {
            bytes += utf16_len(command).saturating_sub(COMMAND_PREVIEW_CHARS) as f64;
            new_det.insert(k, utf16_head(command, COMMAND_PREVIEW_CHARS).into());
            continue;
        }
        let mut removed = 0;
        let previewed = preview_long_strings(v, 0, &mut removed);
        bytes += removed as f64;
        new_det.insert(k, previewed);
    }
    if bytes == 0.0 {
        return without_moved_mark(Cow::Borrowed(tc));
    }
    let mut out = tc.as_object().cloned().unwrap_or_default();
    out.insert("detail".into(), Value::Object(new_det));
    out.insert("detailBytes".into(), bytes.into());
    without_moved_mark(Cow::Owned(Value::Object(out)))
}

/// `args` as the history wire carries them.
pub fn strip_args_text(tc: &Value) -> Cow<'_, Value> {
    let (Some(map), Some(args)) = (tc.as_object(), get(tc, "args")) else { return Cow::Borrowed(tc) };
    let mut removed = 0;
    let previewed = preview_long_strings(args, 0, &mut removed);
    if removed == 0 {
        return Cow::Borrowed(tc);
    }
    let mut out = map.clone();
    out.insert("args".into(), previewed);
    out.insert("argsBytes".into(), removed.into());
    Cow::Owned(Value::Object(out))
}

/// A tool call as `GET /api/history` ships it. A call that writes to another
/// session is drawn as the message it is, with its first lines and the answer's
/// in sight: `cutFields` names the texts that travel as their beginning, so the
/// row offers the rest only on a text that has more to show.
pub fn lean_tool_call_for_history(tc: &Value) -> Cow<'_, Value> {
    let lean = lean_call(tc);
    let message = tc["detail"]["type"] == "agent_message";
    if !message && !holds_session_answer(tc) {
        return lean;
    }
    let mut cut: Vec<&str> = ["message", "result"].into_iter().filter(|k| tc["detail"].get(*k) != lean["detail"].get(*k)).collect();
    // The task given to a sub-agent is in its `args` alone.
    let prompt = tc["args"]["prompt"].as_str().filter(|_| !message);
    if prompt.is_some_and(|p| utf16_len(p) > WIRE_STRING_PREVIEW_CHARS) {
        cut.push("prompt");
    }
    if cut.is_empty() && prompt.is_none() {
        return lean;
    }
    let mut out = lean.into_owned();
    if let Some(prompt) = prompt {
        out["args"] = json!({ "prompt": utf16_head(prompt, WIRE_STRING_PREVIEW_CHARS) });
    } else if !message {
        return Cow::Owned(out);
    }
    if !cut.is_empty() {
        out["cutFields"] = cut.into();
    }
    Cow::Owned(out)
}

fn lean_call(tc: &Value) -> Cow<'_, Value> {
    let lean = match strip_detail_text(tc) {
        Cow::Borrowed(same) => strip_args_text(same),
        Cow::Owned(stripped) => Cow::Owned(strip_args_text(&stripped).into_owned()),
    };
    let typed = get(&lean, "detail").and_then(|d| get(d, "type")).and_then(Value::as_str).is_some_and(|t| t != "unknown");
    let (true, Some(args), Some(map)) = (typed, get(&lean, "args"), lean.as_object()) else { return lean };
    let mut out = map.clone();
    let description = get(args, "description").and_then(Value::as_str).filter(|d| !d.is_empty());
    if let (Some(det), Some(description)) = (map.get("detail").and_then(Value::as_object), description) {
        if det.get("type").and_then(Value::as_str) == Some("shell") && !det.contains_key("description") {
            let mut det = det.clone();
            det.insert("description".into(), description.into());
            out.insert("detail".into(), Value::Object(det));
        }
    }
    out.insert("args".into(), Value::Object(Map::new()));
    Cow::Owned(Value::Object(out))
}

/// `value` in its lean form, moved when nothing changes.
fn lean_in_place(value: &mut Value, lean: fn(&Value) -> Cow<'_, Value>) {
    let owned = match lean(value) {
        Cow::Owned(owned) => Some(owned),
        Cow::Borrowed(_) => None,
    };
    if let Some(owned) = owned {
        *value = owned;
    }
}

/// [`lean_message_for_wire`] then [`lean_messages_for_history`] on a row the
/// caller owns: what stays as it is, is not copied. A row weighs kilobytes and a
/// chat has thousands.
pub fn lean_row_for_history(mut row: Value) -> Value {
    let Some(map) = row.as_object_mut().filter(|map| !truthy(map.get("partial"))) else { return row };
    if list(map, "blocks").is_some() && list(map, "toolCalls").is_some() {
        // `retain` keeps the order of the keys, `remove` would not.
        map.retain(|key, _| key != "toolCalls");
    }
    for block in map.get_mut("blocks").and_then(Value::as_array_mut).into_iter().flatten() {
        if let Some(call) = block.get_mut("toolCall").filter(|call| truthy(Some(call))) {
            lean_in_place(call, lean_tool_call);
            lean_in_place(call, lean_tool_call_for_history);
        }
    }
    for call in map.get_mut("toolCalls").and_then(Value::as_array_mut).into_iter().flatten() {
        lean_in_place(call, lean_tool_call_for_history);
    }
    row
}

/// Every tool call of a message list in its history-wire form.
pub fn lean_messages_for_history(msgs: &[Value]) -> Cow<'_, [Value]> {
    each(msgs, |m| {
        let Some(map) = m.as_object().filter(|map| !truthy(map.get("partial"))) else { return Cow::Borrowed(m) };
        let blocks = list(map, "blocks").map(|b| each(b, |block| lean_block(block, lean_tool_call_for_history)));
        let calls = list(map, "toolCalls").map(|c| each(c, lean_tool_call_for_history));
        if !matches!(blocks, Some(Cow::Owned(_))) && !matches!(calls, Some(Cow::Owned(_))) {
            return Cow::Borrowed(m);
        }
        let mut out = map.clone();
        if let Some(Cow::Owned(blocks)) = blocks {
            out.insert("blocks".into(), blocks.into());
        }
        if let Some(Cow::Owned(calls)) = calls {
            out.insert("toolCalls".into(), calls.into());
        }
        Cow::Owned(Value::Object(out))
    })
}

#[cfg(test)]
mod row_tests {
    use super::*;
    use serde_json::json;

    /// CHAT-DOING-01: what counts in a long command is often past its first 512 characters.
    #[test]
    fn a_shell_command_keeps_more_of_its_head_than_the_rest() {
        let long = "x".repeat(COMMAND_PREVIEW_CHARS + 500);
        let call = json!({ "id": "a", "name": "Bash", "args": {}, "detail": { "type": "shell", "command": long, "cwd": long } });
        let lean = strip_detail_text(&call);
        assert_eq!(lean["detail"]["command"].as_str().unwrap().len(), COMMAND_PREVIEW_CHARS);
        assert_eq!(lean["detail"]["cwd"].as_str().unwrap().len(), WIRE_STRING_PREVIEW_CHARS);
        assert_eq!(lean["detailBytes"].as_f64(), Some((500 + long.len() - WIRE_STRING_PREVIEW_CHARS) as f64));
        assert_eq!(command_preview(&json!({ "command": format!("  one\ntwo {long}") })).unwrap().len(), COMMAND_PREVIEW_CHARS);
        assert_eq!(command_preview(&json!({ "command": " one\ntwo " })).as_deref(), Some("one\ntwo"));
        assert!(command_preview(&json!({ "command": "  " })).is_none() && command_preview(&Value::Null).is_none());
    }

    /// The owned road writes what the two borrowing passes write, key order included.
    #[test]
    fn an_owned_row_is_leaned_as_a_borrowed_one() {
        let long = "x".repeat(4_000);
        let typed = json!({ "id": "a", "name": "Bash", "args": { "command": long, "description": "d" }, "result": long, "detail": { "type": "shell", "command": long, "output": long } });
        let plain = json!({ "id": "b", "name": "Other", "args": {}, "status": "success" });
        let rows = [
            json!({ "id": "1", "role": "assistant", "toolCalls": [typed, plain], "content": "c", "blocks": [{ "type": "text", "text": long }, { "type": "tool", "toolCall": typed }, { "type": "tool", "toolCall": plain }], "after": 1 }),
            json!({ "id": "2", "toolCalls": [typed], "blocks": [], "after": 1 }),
            json!({ "id": "3", "partial": true, "toolCalls": [typed], "blocks": [{ "type": "tool", "toolCall": typed }] }),
            json!({ "id": "4", "content": "only words" }),
            json!("not a row"),
        ];
        for row in rows {
            let wire = lean_message_for_wire(&row).into_owned();
            let borrowed = lean_messages_for_history(std::slice::from_ref(&wire))[0].clone();
            assert_eq!(lean_row_for_history(row.clone()).to_string(), borrowed.to_string(), "{}", row["id"]);
        }
    }
}
