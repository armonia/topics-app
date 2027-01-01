//! `server/app-context/message-thread-reads.ts`.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, types::Value as SqlValue, Connection};

use super::row::{self, object, sql_to_json, truthy, Row};
use super::statements as sql;
use super::{Message, SkeletonRow, Thread, ThreadError};
use crate::api::HistoryMessage;
use crate::jsx;

/// `MACHINE_TEXT_PREFIXES` of `shared/prompt-number.ts`: how a user row nobody
/// typed opens. A twin of `server-shared`'s, which this crate does not take.
pub const MACHINE_TEXT_PREFIXES: [&str; 6] = [
    "[Chat messages since your last reply",
    "[Topics] The server restarted in the middle of your previous turn.",
    "[Topics] Your previous turn was cut by an error before it finished.",
    "Interrupted again (resume #",
    "LAST TURN on `",
    "<system-reminder>",
];

/// `ThreadLoadOpts`; `Default` is Bun's: everything, tool output included.
#[derive(Debug, Clone, Copy)]
pub struct LoadOpts {
    pub with_blocks: bool,
    pub with_tool_calls: bool,
    pub with_tool_outputs: bool,
}

impl Default for LoadOpts {
    fn default() -> Self {
        Self { with_blocks: true, with_tool_calls: true, with_tool_outputs: true }
    }
}

impl LoadOpts {
    pub const LEAN: LoadOpts = LoadOpts { with_blocks: false, with_tool_calls: false, with_tool_outputs: true };
}

#[derive(Debug)]
pub struct ThreadWindow {
    pub messages: Vec<Message>,
    pub total: usize,
}

/// The active branch of a session as row indexes, with how many siblings each
/// one has. Iterative: a long thread must not cost stack.
fn active_path(db: &Connection, session_key: &str, rows: &[Row]) -> rusqlite::Result<Vec<(usize, usize)>> {
    let key_of = |r: &Row| if r.truthy("parent_id") { Some(r.string("parent_id")) } else { None };
    let mut children: HashMap<Option<String>, Vec<usize>> = HashMap::new();
    for (i, r) in rows.iter().enumerate() {
        children.entry(key_of(r)).or_default().push(i);
    }
    for list in children.values_mut() {
        list.sort_by_key(|&i| rows[i].int("branch_index").unwrap_or(0));
    }

    let select = |parent: &Option<String>| -> rusqlite::Result<Vec<(usize, usize)>> {
        let Some(list) = children.get(parent) else { return Ok(Vec::new()) };
        let mut active: Option<i64> = Some(0);
        if list.len() > 1 {
            let key = parent.clone().unwrap_or_else(|| "__root__".into());
            if let Some(found) = row::first(db, sql::GET_ACTIVE_BRANCH, &[row::text(&key), row::text(session_key)])? {
                active = found.int("active_branch_index");
            }
        }
        let mut selected: Vec<usize> = list.iter().copied().filter(|&i| Some(rows[i].int("branch_index").unwrap_or(0)) == active).collect();
        if selected.is_empty() {
            selected.extend(list.first());
        }
        if selected.len() > 1 {
            eprintln!("[loadActiveThread] {session_key}: {} siblings share a branch_index: including all", selected.len());
        }
        Ok(selected.into_iter().map(|i| (i, list.len())).collect())
    };

    let mut path = Vec::new();
    let mut visited = HashSet::new();
    let mut stack = select(&None)?;
    stack.reverse();
    while let Some((i, siblings)) = stack.pop() {
        let id = rows[i].string("id");
        if !visited.insert(id.clone()) {
            eprintln!("[loadActiveThread] cyclic message chain in {session_key} at {id}: truncating");
            continue;
        }
        path.push((i, siblings));
        let mut next = select(&Some(id))?;
        next.reverse();
        stack.extend(next);
    }
    Ok(path)
}

/// The active thread as the context assembly reads it: role, content, partial, id.
pub fn load_history(db: &Connection, session_key: &str) -> rusqlite::Result<Vec<HistoryMessage>> {
    let rows = row::all(db, sql::GET_MESSAGES_LEAN, &[row::text(session_key)])?;
    let text = |r: &Row, name: &str| if r.json(name).is_null() { String::new() } else { r.string(name) };
    Ok(active_path(db, session_key, &rows)?
        .into_iter()
        .map(|(i, _)| {
            let r = &rows[i];
            HistoryMessage { id: r.string("id"), role: text(r, "role"), content: text(r, "content"), partial: r.truthy("partial") }
        })
        .collect())
}

/// `restoreToolCallsFromBlocks`: the tool calls of the timeline, when the column left them out.
pub fn restore_tool_calls_from_blocks(message: &mut Message) {
    let length = |v: Option<&Value>| match v {
        Some(Value::Array(a)) => a.len(),
        Some(Value::String(s)) => s.len(),
        _ => 0,
    };
    if length(message.get("toolCalls")) > 0 || length(message.get("blocks")) == 0 {
        return;
    }
    let from_blocks: Vec<Value> = message
        .get("blocks")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|b| b["kind"] == "tool" && truthy(b.get("toolCall")))
        .map(|b| b["toolCall"].clone())
        .collect();
    if !from_blocks.is_empty() {
        message.insert("toolCalls".into(), Value::Array(from_blocks));
    }
}

impl Thread<'_> {
    /// `sanitizeToolCallDetail`: parsed, degraded to `unknown`, or dropped.
    pub fn sanitize_tool_call_detail(&self, call: Value) -> Value {
        if !call.is_object() || !truthy(call.get("detail")) {
            return call;
        }
        let mut call = object(call);
        let detail = call.get("detail").cloned().unwrap_or(Value::Null);
        match self.ports.parse_tool_call_detail(&detail) {
            Ok(parsed) => {
                call.insert("detail".into(), parsed);
            }
            Err(why) => match detail.get("type").and_then(Value::as_str) {
                Some(kind) if !kind.is_empty() && !self.ports.known_detail_type(kind) => {
                    eprintln!("[NORM-DB] Unknown detail type '{kind}': kept as raw");
                    call.insert("detail".into(), json!({ "type": "unknown", "raw": { "args": detail } }));
                }
                _ => {
                    eprintln!("[NORM-DB] Dropping malformed detail: {why}");
                    call.shift_remove("detail");
                }
            },
        }
        Value::Object(call)
    }

    fn parse_tool_calls_column(&self, raw: &SqlValue) -> Option<Value> {
        let text = self.ports.decode_col(raw).unwrap_or_else(|| "null".into());
        match serde_json::from_str::<Value>(&text) {
            Ok(Value::Array(calls)) => Some(Value::Array(calls.into_iter().map(|c| self.sanitize_tool_call_detail(c)).collect())),
            Ok(other) => Some(other),
            Err(error) => {
                eprintln!("[Store] Failed to parse tool_calls: {error}");
                None
            }
        }
    }

    /// `parseBlocksCol`; `full` puts the stored tool output back.
    pub(crate) fn parse_blocks_column(&self, raw: &SqlValue, message_id: &str, full: bool) -> Option<Value> {
        let text = self.ports.decode_col(raw).unwrap_or_else(|| "null".into());
        let mut parsed = match serde_json::from_str::<Value>(&text) {
            Ok(value @ Value::Array(_)) => value,
            Ok(_) => return None,
            Err(error) => {
                eprintln!("[Store] Failed to parse blocks for message {message_id}: {error}");
                return None;
            }
        };
        if full {
            self.ports.restore_from_store(self.db, message_id, &mut parsed);
        } else {
            self.ports.restore_session_answers(self.db, message_id, &mut parsed);
        }
        for block in parsed.as_array_mut().into_iter().flatten() {
            if block["kind"] == "tool" && truthy(block.get("toolCall")) {
                let call = block["toolCall"].take();
                block["toolCall"] = self.sanitize_tool_call_detail(call);
            }
        }
        Some(parsed)
    }

    pub(crate) fn row_to_message(&self, r: &Row, opts: LoadOpts) -> Message {
        let mut msg = Message::new();
        let id = r.string("id");
        let set = |msg: &mut Message, key: &str, value: Value| {
            msg.insert(key.into(), value);
        };
        for key in ["id", "role", "content", "timestamp"] {
            set(&mut msg, key, r.json(key));
        }
        if r.truthy("thinking") {
            set(&mut msg, "thinking", r.json("thinking"));
        }
        let column = |name: &str| r.get(name).cloned().unwrap_or(SqlValue::Null);
        if r.truthy("tool_calls") && opts.with_tool_calls {
            if let Some(calls) = self.parse_tool_calls_column(&column("tool_calls")) {
                set(&mut msg, "toolCalls", calls);
            }
        }
        if r.truthy("blocks") && opts.with_blocks {
            let full = opts.with_tool_outputs || r.truthy("partial");
            if let Some(blocks) = self.parse_blocks_column(&column("blocks"), &id, full) {
                set(&mut msg, "blocks", blocks);
            }
        }
        restore_tool_calls_from_blocks(&mut msg);
        if r.truthy("media") {
            match serde_json::from_str::<Value>(&r.string("media")) {
                Ok(media) => set(&mut msg, "media", media),
                Err(error) => eprintln!("[Store] Failed to parse media for message {id}: {error}"),
            }
        }
        if r.truthy("partial") {
            set(&mut msg, "partial", Value::Bool(true));
        }
        for (name, key) in [("streamed_at", "streamedAt"), ("plan_status", "planStatus")] {
            if r.truthy(name) {
                set(&mut msg, key, r.json(name));
            }
        }
        if !r.json("parent_id").is_null() {
            set(&mut msg, "parentId", r.json("parent_id"));
        }
        if let Some(index) = r.get("branch_index") {
            set(&mut msg, "branchIndex", sql_to_json(index));
        }
        if !r.json("latency_ms").is_null() {
            set(&mut msg, "latencyMs", r.json("latency_ms"));
        }
        if r.truthy("end_reason") {
            set(&mut msg, "endReason", r.json("end_reason"));
        }
        for (name, key) in [
            ("usage_prompt_tokens", "usagePromptTokens"),
            ("usage_completion_tokens", "usageCompletionTokens"),
            ("cost_cents", "costCents"),
            ("model", "model"),
            ("cache_read_tokens", "cacheReadTokens"),
            ("cache_creation_tokens", "cacheCreationTokens"),
            ("cache_creation_1h_tokens", "cacheCreation1hTokens"),
            ("author_person_id", "authorPersonId"),
            ("author_device_id", "authorDeviceId"),
        ] {
            if !r.json(name).is_null() {
                set(&mut msg, key, r.json(name));
            }
        }
        if r.truthy("client_message_id") {
            set(&mut msg, "clientMessageId", r.json("client_message_id"));
        }
        msg
    }

    /// `loadActiveThread` / `loadLocalMessages`.
    pub fn load_active_thread(&self, session_key: &str, opts: LoadOpts) -> Result<Vec<Message>, ThreadError> {
        let lean = !opts.with_blocks && !opts.with_tool_calls;
        let query = if lean { sql::GET_MESSAGES_LEAN } else { sql::GET_MESSAGES };
        let rows = row::all(self.db, query, &[row::text(session_key)])?;
        Ok(active_path(self.db, session_key, &rows)?
            .into_iter()
            .map(|(i, siblings)| {
                let mut msg = self.row_to_message(&rows[i], opts);
                msg.insert("siblingCount".into(), Value::from(siblings as u64));
                msg.insert("activeBranchIndex".into(), Value::from(rows[i].int("branch_index").unwrap_or(0)));
                msg
            })
            .collect())
    }

    /// The id of the last message of the active thread, from the columns that place the rows.
    pub fn last_active_id(&self, session_key: &str) -> Result<Option<String>, ThreadError> {
        let rows = row::all(self.db, sql::GET_MESSAGE_SKELETON, &[row::text(session_key)])?;
        let last = active_path(self.db, session_key, &rows)?.last().map(|&(i, _)| rows[i].string("id"));
        Ok(last.filter(|id| !id.is_empty()))
    }

    /// The answer written last in a session, as a list of one or none: what the strip of a
    /// running child shows. It is asked every few seconds for each child, whose chat may
    /// hold thousands of messages: the thread is not read to find its end.
    pub fn last_answer(&self, session_key: &str) -> Result<Vec<Message>, ThreadError> {
        let opts = LoadOpts { with_blocks: false, with_tool_calls: false, with_tool_outputs: false };
        let last = row::first(self.db, sql::GET_LAST_ANSWER, &[row::text(session_key)])?;
        Ok(last.iter().map(|r| self.row_to_message(r, opts)).collect())
    }

    /// `loadThreadSkeleton`: nodes `{id, partial, siblingCount, activeBranchIndex[, role, ctxPrefix]}`.
    pub fn load_thread_skeleton(&self, session_key: &str, for_prompts: bool) -> Result<Vec<Message>, ThreadError> {
        self.skeleton(session_key, for_prompts, None)
    }

    /// The skeleton for prompts, each node with `machine` too: whether `machine_sql`,
    /// a condition on a person's row, holds for it. One pass over the thread.
    pub fn load_prompt_skeleton(&self, session_key: &str, machine_sql: &str) -> Result<Vec<Message>, ThreadError> {
        self.skeleton(session_key, true, Some(machine_sql))
    }

    fn skeleton(&self, session_key: &str, for_prompts: bool, machine_sql: Option<&str>) -> Result<Vec<Message>, ThreadError> {
        let query = if for_prompts {
            // How a person's row opens is read beside its shape: a second pass over a
            // long chat costs as much as the first.
            let head = MACHINE_TEXT_PREFIXES.iter().map(|p| p.chars().count()).max().unwrap_or(0);
            let machine = machine_sql.map(|sql| format!(", CASE WHEN role = 'user' THEN {sql} END AS machine")).unwrap_or_default();
            Cow::Owned(format!(
                "SELECT id, parent_id, branch_index, partial, role, CASE WHEN role = 'user' THEN substr(content, 1, {head}) END AS head{machine} FROM messages WHERE session_key = ? ORDER BY sort_order ASC"
            ))
        } else {
            Cow::Borrowed(sql::GET_MESSAGE_SKELETON)
        };
        let optional = |r: &Row, name: &str| (!matches!(r.get(name), None | Some(SqlValue::Null))).then(|| r.string(name));
        let mut envelopes: HashSet<String> = HashSet::new();
        let mut machine: HashSet<String> = HashSet::new();
        let rows: Vec<SkeletonRow> = row::all(self.db, &query, &[row::text(session_key)])?
            .iter()
            .map(|r| {
                let id = r.string("id");
                if matches!(r.get("head"), Some(SqlValue::Text(head)) if MACHINE_TEXT_PREFIXES.iter().any(|p| head.starts_with(p))) {
                    envelopes.insert(id.clone());
                }
                if r.truthy("machine") {
                    machine.insert(id.clone());
                }
                SkeletonRow {
                    parent_id: optional(r, "parent_id"),
                    branch_index: r.int("branch_index"),
                    partial: r.int("partial"),
                    role: optional(r, "role"),
                    id,
                }
            })
            .collect();
        if rows.is_empty() {
            return Ok(Vec::new());
        }
        let active = |key: &str| {
            row::first(self.db, sql::GET_ACTIVE_BRANCH, &[row::text(key), row::text(session_key)])
                .ok()
                .flatten()
                .and_then(|r| r.int("active_branch_index"))
        };
        Ok(self
            .ports
            .walk_active_thread(&rows, &active)
            .into_iter()
            .map(|n| {
                let mut node = object(json!({
                    "id": n.row.id,
                    "partial": n.row.partial.is_some_and(|p| p != 0),
                    "siblingCount": n.sibling_count,
                    "activeBranchIndex": n.active_branch_index,
                }));
                if for_prompts {
                    node.insert("role".into(), n.row.role.clone().map(Value::from).unwrap_or(Value::Null));
                    node.insert("ctxPrefix".into(), Value::Bool(envelopes.contains(&n.row.id)));
                    if machine_sql.is_some() {
                        node.insert("machine".into(), Value::Bool(machine.contains(&n.row.id)));
                    }
                }
                node
            })
            .collect())
    }

    fn rows_by_id(&self, columns: &str, ids: &[String]) -> Result<HashMap<String, Row>, ThreadError> {
        let mut by_id = HashMap::new();
        for chunk in ids.chunks(500) {
            let marks = vec!["?"; chunk.len()].join(",");
            let params: Vec<SqlValue> = chunk.iter().map(|id| row::text(id)).collect();
            for r in row::all(self.db, &format!("SELECT {columns} FROM messages WHERE id IN ({marks})"), &params)? {
                by_id.insert(r.string("id"), r);
            }
        }
        Ok(by_id)
    }

    /// `loadThreadRows`: the lean rows of these nodes, in their order.
    pub fn load_thread_rows(&self, nodes: &[Message]) -> Result<Vec<Message>, ThreadError> {
        let id_of = |n: &Message| n.get("id").map(row::js_string).unwrap_or_default();
        let ids: Vec<String> = nodes.iter().map(id_of).collect();
        let rows = self.rows_by_id(sql::LEAN_MESSAGE_COLUMNS, &ids)?;
        let mut messages = Vec::new();
        for node in nodes {
            let Some(r) = rows.get(&id_of(node)) else { continue };
            let mut msg = self.row_to_message(r, LoadOpts::LEAN);
            for key in ["siblingCount", "activeBranchIndex"] {
                if let Some(value) = node.get(key) {
                    msg.insert(key.into(), value.clone());
                }
            }
            messages.push(msg);
        }
        Ok(messages)
    }

    /// `loadThreadWindow`; `limit` and `offset` keep the meaning of `slice(-limit)`.
    pub fn load_thread_window(&self, session_key: &str, limit: f64, offset: f64) -> Result<ThreadWindow, ThreadError> {
        let thread = self.load_thread_skeleton(session_key, false)?;
        if thread.is_empty() {
            return Ok(ThreadWindow { messages: Vec::new(), total: 0 });
        }
        let mut empty = HashSet::new();
        if thread.iter().any(|n| truthy(n.get("partial"))) {
            for r in row::all(self.db, sql::GET_PARTIAL_CONTENTS, &[row::text(session_key)])? {
                if !r.truthy("content") || jsx::trim(&r.string("content")).is_empty() {
                    empty.insert(r.string("id"));
                }
            }
        }
        let complete: Vec<Message> =
            thread.into_iter().filter(|n| !empty.contains(&n.get("id").map(row::js_string).unwrap_or_default())).collect();
        let total = complete.len();
        let end = if offset > 0.0 { (total as f64 - offset).max(0.0).trunc() as usize } else { total };
        let sliced = &complete[..end.min(total)];
        // `slice(-limit)`.
        let from = -limit;
        let from = if from.is_nan() { 0.0 } else { from.trunc() };
        let start = if from < 0.0 { (sliced.len() as f64 + from).max(0.0) } else { from.min(sliced.len() as f64) } as usize;
        Ok(ThreadWindow { messages: self.load_thread_rows(&sliced[start..])?, total })
    }

    /// `hydrateMessageBodies`: fills `blocks` and `toolCalls` of these messages only.
    /// (`messageBodyHydrator` is the same pass one message at a time.)
    pub fn hydrate_message_bodies(&self, messages: &mut [Message], with_tool_outputs: bool) -> Result<(), ThreadError> {
        let ids: Vec<String> = messages.iter().map(|m| m.get("id").map(row::js_string).unwrap_or_default()).collect();
        let mut rows = self.rows_by_id("id, blocks, tool_calls", &ids)?;
        for (msg, id) in messages.iter_mut().zip(ids) {
            // Decoded once: a second message with the same id finds nothing to do.
            let Some(r) = rows.remove(&id) else { continue };
            self.hydrate_one(msg, &id, &r, with_tool_outputs);
        }
        Ok(())
    }

    fn hydrate_one(&self, msg: &mut Message, id: &str, r: &Row, with_tool_outputs: bool) {
        let column = |name: &str| r.get(name).unwrap_or(&SqlValue::Null);
        if r.truthy("tool_calls") {
            if let Some(calls) = self.parse_tool_calls_column(column("tool_calls")) {
                msg.insert("toolCalls".into(), calls);
            }
        }
        let partial = truthy(msg.get("partial"));
        if r.truthy("blocks") {
            if let Some(blocks) = self.parse_blocks_column(column("blocks"), id, with_tool_outputs || partial) {
                msg.insert("blocks".into(), blocks);
            }
        }
        if !partial {
            restore_tool_calls_from_blocks(msg);
        }
    }

    /// Every row of the session, abandoned branches included.
    pub fn count_messages_by_session(&self, session_key: &str) -> Result<i64, ThreadError> {
        Ok(row::first(self.db, sql::COUNT_MESSAGES_BY_SESSION, &[row::text(session_key)])?.and_then(|r| r.int("n")).unwrap_or(0))
    }
}

/// `getMessagesPath`: the old per-session file, still named by some code.
pub fn messages_path(messages_dir: &str, session_key: &str) -> String {
    let safe: String = session_key
        .chars()
        .flat_map(|c| {
            let keep = c.is_ascii_alphanumeric() || matches!(c, '_' | ':' | '-');
            std::iter::repeat_n(if keep { c } else { '_' }, if keep { 1 } else { c.len_utf16() })
        })
        .collect();
    std::path::Path::new(messages_dir).join(format!("{safe}.json")).to_string_lossy().into_owned()
}
