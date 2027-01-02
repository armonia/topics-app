//! `server/app-context/message-thread-writes.ts`.

use serde_json::{json, Value};
use topics_server_core::rusqlite::types::Value as SqlValue;

use super::reads::LoadOpts;
use super::row::{self, js_string, nullish, object, or_null, text, truthy, Row};
use super::statements as sql;
use super::{Message, Thread, ThreadError};
use crate::jsx;

/// Who wrote a person's message (migration 095).
#[derive(Debug, Clone, Default)]
pub struct Author {
    pub person_id: Option<String>,
    pub device_id: Option<String>,
}

pub(crate) type Params = Vec<(&'static str, SqlValue)>;

fn optional(value: &Option<String>) -> Value {
    value.clone().map(Value::from).unwrap_or(Value::Null)
}

impl Thread<'_> {
    pub(crate) fn now_iso(&self) -> String {
        jsx::iso_time(self.ports.now_ms())
    }

    /// The meta columns of `insertMessage` and `updateMessage`, `$blocks` included.
    pub(crate) fn meta_params(&self, msg: &Message, column: Option<&SqlValue>) -> Params {
        let mut params: Params = [
            ("latency_ms", "latencyMs"),
            ("usage_prompt_tokens", "usagePromptTokens"),
            ("usage_completion_tokens", "usageCompletionTokens"),
            ("cost_cents", "costCents"),
            ("cache_read_tokens", "cacheReadTokens"),
            ("cache_creation_tokens", "cacheCreationTokens"),
            ("cache_creation_1h_tokens", "cacheCreation1hTokens"),
            ("model", "model"),
            ("author_person_id", "authorPersonId"),
            ("author_device_id", "authorDeviceId"),
            ("end_reason", "endReason"),
            ("client_message_id", "clientMessageId"),
        ]
        .into_iter()
        .map(|(name, key)| (name, nullish(msg.get(key))))
        .collect();
        let blocks = match column {
            Some(value) => value.clone(),
            None => self.ports.blocks_column(present(msg.get("blocks")), false).value,
        };
        params.push(("blocks", blocks));
        params
    }

    /// One row write whose `blocks` may shed its tool output in the same transaction.
    pub(crate) fn write_message(
        &self,
        message_id: &str,
        blocks: Option<&Value>,
        is_final: bool,
        write: &mut dyn FnMut(&SqlValue) -> Result<(), ThreadError>,
    ) -> Result<(), ThreadError> {
        let column = self.ports.blocks_column(present(blocks), is_final);
        self.ports.write_split_row(self.db, message_id, &column, write)
    }

    /// Runs `insertMessage` with `params` plus the meta columns of `meta`.
    pub(crate) fn insert(&self, params: &Params, meta: &Message, column: Option<&SqlValue>) -> Result<(), ThreadError> {
        let mut all = params.clone();
        all.extend(self.meta_params(meta, column));
        row::run_named(self.db, sql::INSERT_MESSAGE, &all)?;
        Ok(())
    }

    fn update(&self, mut params: Params, meta: &Message, column: Option<&SqlValue>) -> Result<(), ThreadError> {
        params.extend(self.meta_params(meta, column));
        row::run_named(self.db, sql::UPDATE_MESSAGE, &params)?;
        Ok(())
    }

    pub(crate) fn max_sort_order(&self, session_key: &str) -> Result<i64, ThreadError> {
        Ok(row::first(self.db, sql::GET_MAX_SORT_ORDER, &[text(session_key)])?.and_then(|r| r.int("max_order")).unwrap_or(-1))
    }

    /// Sort order and parent id for a row appended at the end of the active thread. Only in the
    /// transaction that writes the row: two writers that read the same place make twins.
    fn next_append_slot(&self, session_key: &str) -> Result<(i64, Value), ThreadError> {
        let max_order = self.max_sort_order(session_key)?;
        let parent = self.last_active_id(session_key)?.map(Value::from).unwrap_or(Value::Null);
        Ok((max_order, parent))
    }

    /// The transaction of a writer that appends. The chat is read once BEFORE the write lock is
    /// taken: the first read of a long one takes seconds, and every other writer would wait for it.
    /// Read again inside, it is in memory and still true. Inside an open transaction the lock is
    /// already held, by a caller that did the same.
    pub fn append_transaction<T>(&self, session_key: &str, work: impl FnOnce() -> Result<T, ThreadError>) -> Result<T, ThreadError> {
        if self.db.is_autocommit() {
            self.last_active_id(session_key)?;
        }
        self.transaction(work)
    }

    fn imported_row_params(&self, session_key: &str, msg: &Message, sort_order: i64, live: bool) -> Params {
        let blocks = present(msg.get("blocks"));
        let calls = self.redacted(msg.get("toolCalls"));
        let tool_calls = self.ports.tool_calls_column_for_row(calls.as_ref(), blocks);
        vec![
            ("id", nullish(msg.get("id"))),
            ("session_key", text(session_key)),
            ("role", nullish(msg.get("role"))),
            ("content", if truthy(msg.get("content")) { nullish(msg.get("content")) } else { text("") }),
            ("thinking", or_null(msg.get("thinking"))),
            ("tool_calls", tool_calls.map(SqlValue::Text).unwrap_or(SqlValue::Null)),
            ("media", stringified(msg.get("media"))),
            ("partial", SqlValue::Integer(i64::from(live && truthy(msg.get("partial"))))),
            ("streamed_at", if live { or_null(msg.get("streamedAt")) } else { SqlValue::Null }),
            ("plan_status", or_null(msg.get("planStatus"))),
            ("timestamp", nullish(msg.get("timestamp"))),
            ("sort_order", SqlValue::Integer(sort_order)),
            ("parent_id", or_null(msg.get("parentId"))),
            ("branch_index", if truthy(msg.get("branchIndex")) { nullish(msg.get("branchIndex")) } else { SqlValue::Integer(0) }),
        ]
    }

    pub(crate) fn redacted(&self, value: Option<&Value>) -> Option<Value> {
        value.map(|v| self.ports.redact_deep(v.clone()))
    }

    /// The columns an update leaves as they are, for the writers that own only
    /// content, thinking or tool_calls.
    fn carried_params(msg: &Message) -> Params {
        vec![
            ("media", stringified(msg.get("media"))),
            ("partial", SqlValue::Integer(i64::from(truthy(msg.get("partial"))))),
            ("streamed_at", or_null(msg.get("streamedAt"))),
            ("plan_status", or_null(msg.get("planStatus"))),
        ]
    }

    fn insert_imported(&self, session_key: &str, msg: &Message, sort_order: i64, live: bool, is_final: bool) -> Result<(), ThreadError> {
        let id = msg.get("id").map(js_string).unwrap_or_default();
        self.write_message(&id, msg.get("blocks"), is_final, &mut |column| {
            self.insert(&self.imported_row_params(session_key, msg, sort_order, live), msg, Some(column))
        })
    }

    /// REPLACES the whole session with `messages`, branch choices included.
    pub fn save_local_messages(&self, session_key: &str, messages: &[Message]) -> Result<(), ThreadError> {
        self.transaction(|| {
            row::run(self.db, sql::DELETE_MESSAGES_BY_SESSION, &[text(session_key)])?;
            row::run(self.db, sql::DELETE_ACTIVE_BRANCHES_BY_SESSION, &[text(session_key)])?;
            for (i, msg) in messages.iter().enumerate() {
                self.insert_imported(session_key, msg, i as i64, true, !truthy(msg.get("partial")))?;
            }
            Ok(())
        })
    }

    /// Appends one whole row at the end of the active thread. `blocks` for the
    /// rare rows that are not just text; `client_message_id` is the send's key.
    pub fn append_local_message(
        &self,
        session_key: &str,
        role: &str,
        content: &str,
        author: &Author,
        blocks: Option<&Value>,
        client_message_id: Option<&str>,
    ) -> Result<Message, ThreadError> {
        let id = self.ports.new_id();
        let mut stored = object(json!({
            "id": id,
            "role": role,
            "content": content,
            "timestamp": self.now_iso(),
            "parentId": Value::Null,
            "branchIndex": 0,
            "authorPersonId": optional(&author.person_id),
            "authorDeviceId": optional(&author.device_id),
        }));
        let blocks = blocks.filter(|b| b.as_array().is_some_and(|a| !a.is_empty()));
        if let Some(blocks) = blocks {
            stored.insert("blocks".into(), blocks.clone());
        }
        if let Some(key) = client_message_id.filter(|k| !k.is_empty()) {
            stored.insert("clientMessageId".into(), Value::from(key));
        }
        if role == "assistant" {
            stored.insert("endReason".into(), Value::from("done"));
        }
        let column = self.ports.blocks_column(blocks, true);
        self.append_transaction(session_key, || {
            let (max_order, parent) = self.next_append_slot(session_key)?;
            stored.insert("parentId".into(), parent);
            self.ports.write_split_row(self.db, &id, &column, &mut |column| {
                let params: Params = vec![
                    ("id", text(&id)),
                    ("session_key", text(session_key)),
                    ("role", text(role)),
                    ("content", text(content)),
                    ("partial", SqlValue::Integer(0)),
                    ("timestamp", nullish(stored.get("timestamp"))),
                    ("sort_order", SqlValue::Integer(max_order + 1)),
                    ("parent_id", nullish(stored.get("parentId"))),
                    ("branch_index", SqlValue::Integer(0)),
                ];
                self.insert(&params, &stored, Some(column))
            })
        })?;
        if role == "user" {
            if let Some(topic) = self.ports.close_questions_answered_by(self.db, session_key, content).filter(|t| !t.is_empty()) {
                self.ports.on_questions_answered(&topic);
            }
        }
        Ok(stored)
    }

    /// Appends formed messages (ids and parents decided by the caller), all or none.
    pub fn append_imported_messages(&self, session_key: &str, messages: &[Message]) -> Result<(), ThreadError> {
        if messages.is_empty() {
            return Ok(());
        }
        self.transaction(|| {
            let base = self.max_sort_order(session_key)?;
            for (i, msg) in messages.iter().enumerate() {
                self.insert_imported(session_key, msg, base + 1 + i as i64, false, true)?;
            }
            Ok(())
        })
    }

    pub fn create_partial_message(&self, session_key: &str, role: &str) -> Result<Message, ThreadError> {
        self.append_transaction(session_key, || {
            let (max_order, parent) = self.next_append_slot(session_key)?;
            let id = self.ports.new_id();
            let stored = object(json!({
                "id": id,
                "role": role,
                "content": "",
                "timestamp": self.now_iso(),
                "partial": true,
                "streamedAt": self.now_iso(),
                "parentId": parent,
                "branchIndex": 0,
            }));
            let params: Params = vec![
                ("id", text(&id)),
                ("session_key", text(session_key)),
                ("role", text(role)),
                ("content", text("")),
                ("partial", SqlValue::Integer(1)),
                ("streamed_at", nullish(stored.get("streamedAt"))),
                ("timestamp", nullish(stored.get("timestamp"))),
                ("sort_order", SqlValue::Integer(max_order + 1)),
                ("parent_id", nullish(stored.get("parentId"))),
                ("branch_index", SqlValue::Integer(0)),
            ];
            self.insert(&params, &Message::new(), None)?;
            Ok(stored)
        })
    }

    /// Reattach after a restart: REUSE the surviving row of the turn, body
    /// untouched, or create a fresh partial one.
    pub fn reuse_or_create_partial_for_reattach(&self, session_key: &str) -> Result<Message, ThreadError> {
        self.append_transaction(session_key, || {
            let turn = row::all_named_session(self.db, sql::GET_TURN_ROW, session_key)?;
            let found = match turn {
                Some(found) => Some(found),
                None => row::first(self.db, sql::GET_LAST_MESSAGE, &[text(session_key)])?,
            };
            if let Some(r) = &found {
                if let Some(reused) = self.reused_turn_row(r)? {
                    return Ok(reused);
                }
            }
            let mut created = self.create_partial_message(session_key, "assistant")?;
            created.insert("reusedBody".into(), Value::Bool(false));
            Ok(created)
        })
    }

    fn reused_turn_row(&self, r: &Row) -> Result<Option<Message>, ThreadError> {
        let id = r.string("id");
        if r.json("role") != "assistant" {
            return Ok(None);
        }
        let still_partial = r.int("partial") == Some(1);
        let closed_outside = !still_partial
            && (r.json("end_reason") == "closed-outside" || (r.json("end_reason") != "done" && r.json("latency_ms").is_null()))
            && !self.ports.has_machine_mark(
                r.get("blocks").and_then(|b| self.parse_blocks_column(b, &id, false)).as_ref(),
            );
        if !still_partial && !closed_outside {
            return Ok(None);
        }
        let now = self.now_iso();
        row::run(self.db, "UPDATE messages SET streamed_at = ?, partial = 1, end_reason = NULL WHERE id = ?", &[text(&now), text(&id)])?;
        let or = |name: &str, fallback: Value| if r.json(name).is_null() { fallback } else { r.json(name) };
        Ok(Some(object(json!({
            "id": id,
            "role": "assistant",
            "content": if r.json("content").is_null() { String::new() } else { r.string("content") },
            "timestamp": r.string("timestamp"),
            "partial": true,
            "streamedAt": now,
            "parentId": r.json("parent_id"),
            "branchIndex": or("branch_index", json!(0)),
            "reusedBody": true,
        }))))
    }

    /// A spontaneous turn picks up the "no answer" notice before it, when there is one.
    pub fn reuse_headstone_or_create(&self, session_key: &str) -> Result<Message, ThreadError> {
        self.append_transaction(session_key, || {
            let found = row::first(self.db, sql::GET_LAST_MESSAGE, &[text(session_key)])?;
            let view = found.as_ref().map(|r| {
                let or_empty = |name: &str| if r.json(name).is_null() { String::new() } else { r.string(name) };
                json!({
                    "role": or_empty("role"),
                    "content": or_empty("content"),
                    "toolCallsJson": if r.json("tool_calls").is_null() { Value::Null } else { Value::from(r.string("tool_calls")) },
                    "blocksJson": r.get("blocks").and_then(|b| self.ports.decode_col(b)),
                    "timestamp": or_empty("timestamp"),
                    "partial": r.int("partial") == Some(1),
                })
            });
            let reusable = self.ports.is_reusable_headstone(view.as_ref(), self.ports.now_ms());
            let Some(r) = found.filter(|_| reusable) else { return self.create_partial_message(session_key, "assistant") };
            let (id, now) = (r.string("id"), self.now_iso());
            row::run(
                self.db,
                "UPDATE messages SET content = '', blocks = NULL, tool_calls = NULL, streamed_at = ?, partial = 1, latency_ms = NULL, end_reason = NULL WHERE id = ?",
                &[text(&now), text(&id)],
            )?;
            Ok(object(json!({
                "id": id,
                "role": "assistant",
                "content": "",
                "timestamp": r.string("timestamp"),
                "partial": true,
                "streamedAt": now,
                "parentId": r.json("parent_id"),
                "branchIndex": if r.json("branch_index").is_null() { json!(0) } else { r.json("branch_index") },
            })))
        })
    }

    /// The row a writer patches: the named one of the session, or its last.
    fn target_row(&self, by_id: &str, last: &str, session_key: &str, row_id: Option<&str>) -> Result<Option<Row>, ThreadError> {
        Ok(match row_id.filter(|id| !id.is_empty()) {
            Some(id) => row::first(self.db, by_id, &[text(id), text(session_key)])?,
            None => row::first(self.db, last, &[text(session_key)])?,
        })
    }

    /// Reads the row, changes it and writes it back: in one transaction, or a turn that ends in between is
    /// undone, its row reopened and its last words put back as they were (`carried_params`).
    pub fn update_last_message(&self, session_key: &str, updates: &Message, row_id: Option<&str>) -> Result<Option<Message>, ThreadError> {
        self.transaction(|| self.update_last_message_locked(session_key, updates, row_id))
    }

    fn update_last_message_locked(&self, session_key: &str, updates: &Message, row_id: Option<&str>) -> Result<Option<Message>, ThreadError> {
        let found = self.target_row(sql::GET_MESSAGE_FOR_BODY_UPDATE_BY_ID, sql::GET_LAST_MESSAGE_FOR_BODY_UPDATE, session_key, row_id)?;
        let Some(r) = found else { return Ok(None) };
        let mut msg = self.row_to_message(&r, LoadOpts::LEAN);
        for (key, value) in updates {
            msg.insert(key.clone(), value.clone());
        }
        let id = msg.get("id").map(js_string).unwrap_or_default();
        self.write_message(&id, updates.get("blocks"), !truthy(msg.get("partial")), &mut |column| {
            let when = |key: &str, value: SqlValue| if updates.contains_key(key) { value } else { SqlValue::Null };
            let tool_calls = if updates.contains_key("toolCalls") {
                let calls = self.redacted(msg.get("toolCalls"));
                self.ports
                    .tool_calls_column_for_row(calls.as_ref(), present(updates.get("blocks")))
                    .map(SqlValue::Text)
                    .unwrap_or(SqlValue::Null)
            } else {
                SqlValue::Null
            };
            let mut params: Params = vec![
                ("id", nullish(msg.get("id"))),
                ("content", when("content", if truthy(msg.get("content")) { nullish(msg.get("content")) } else { text("") })),
                ("thinking", when("thinking", or_null(msg.get("thinking")))),
                ("tool_calls", tool_calls),
            ];
            params.extend(Self::carried_params(&msg));
            self.update(params, updates, Some(column))
        })?;
        Ok(Some(msg))
    }

    /// `metaParams({})` updates, the body columns given.
    fn update_body(&self, msg: &Message, content: SqlValue, thinking: SqlValue, tool_calls: SqlValue) -> Result<(), ThreadError> {
        let mut params: Params =
            vec![("id", nullish(msg.get("id"))), ("content", content), ("thinking", thinking), ("tool_calls", tool_calls)];
        params.extend(Self::carried_params(msg));
        self.update(params, &Message::new(), None)
    }

    pub fn append_to_last_message(&self, session_key: &str, content_delta: &str, thinking_delta: Option<&str>) -> Result<Option<Message>, ThreadError> {
        self.transaction(|| self.append_to_last_message_locked(session_key, content_delta, thinking_delta))
    }

    fn append_to_last_message_locked(&self, session_key: &str, content_delta: &str, thinking_delta: Option<&str>) -> Result<Option<Message>, ThreadError> {
        let Some(r) = row::first(self.db, sql::GET_LAST_MESSAGE, &[text(session_key)])? else { return Ok(None) };
        let mut msg = self.row_to_message(&r, LoadOpts::default());
        if !content_delta.is_empty() {
            let content = msg.get("content").map(js_string).unwrap_or_default() + content_delta;
            msg.insert("content".into(), content.into());
        }
        if let Some(delta) = thinking_delta.filter(|d| !d.is_empty()) {
            let before = msg.get("thinking").filter(|v| truthy(Some(v))).map(js_string).unwrap_or_default();
            msg.insert("thinking".into(), (before + delta).into());
        }
        self.update_body(&msg, nullish(msg.get("content")), or_null(msg.get("thinking")), SqlValue::Null)?;
        Ok(Some(msg))
    }

    pub fn finalize_last_message(&self, session_key: &str) -> Result<Option<Message>, ThreadError> {
        self.transaction(|| self.finalize_last_message_locked(session_key))
    }

    fn finalize_last_message_locked(&self, session_key: &str) -> Result<Option<Message>, ThreadError> {
        let Some(r) = row::first(self.db, sql::GET_LAST_MESSAGE, &[text(session_key)])? else { return Ok(None) };
        let mut msg = self.row_to_message(&r, LoadOpts::default());
        msg.shift_remove("partial");
        msg.shift_remove("streamedAt");
        self.update_body(&msg, SqlValue::Null, SqlValue::Null, SqlValue::Null)?;
        Ok(Some(msg))
    }

    /// With `blocks` on the row and the call mirrored there, the column has
    /// nothing to add: skip the write, or clear the old copy once.
    fn tool_column_mode(r: &Row, mirrored_in_blocks: bool) -> ToolColumn {
        match (mirrored_in_blocks && r.int("has_blocks") == Some(1), r.int("has_tool_calls") == Some(1)) {
            (false, _) => ToolColumn::Write,
            (true, true) => ToolColumn::Clear,
            (true, false) => ToolColumn::Skip,
        }
    }

    /// Asked before the lock is taken: a turn comes here at every event, and mostly for nothing.
    fn nothing_to_write(&self, session_key: &str, row_id: Option<&str>) -> Result<bool, ThreadError> {
        let found = self.target_row(sql::GET_MESSAGE_FOR_TOOL_UPDATE_BY_ID, sql::GET_LAST_MESSAGE_FOR_TOOL_UPDATE, session_key, row_id)?;
        Ok(found.is_none_or(|r| matches!(Self::tool_column_mode(&r, true), ToolColumn::Skip)))
    }

    fn tool_calls_text(&self, calls: Option<&Value>) -> SqlValue {
        let calls = self.redacted(calls);
        self.ports.tool_calls_for_disk(calls.as_ref()).map(SqlValue::Text).unwrap_or(SqlValue::Null)
    }

    pub fn add_tool_call_to_last_message(
        &self,
        session_key: &str,
        call: &Value,
        mirrored_in_blocks: bool,
        row_id: Option<&str>,
    ) -> Result<Option<Message>, ThreadError> {
        let work = || self.add_tool_call_to_last_message_locked(session_key, call, mirrored_in_blocks, row_id);
        if mirrored_in_blocks && self.nothing_to_write(session_key, row_id)? { work() } else { self.transaction(work) }
    }

    fn add_tool_call_to_last_message_locked(
        &self,
        session_key: &str,
        call: &Value,
        mirrored_in_blocks: bool,
        row_id: Option<&str>,
    ) -> Result<Option<Message>, ThreadError> {
        let found = self.target_row(sql::GET_MESSAGE_FOR_TOOL_UPDATE_BY_ID, sql::GET_LAST_MESSAGE_FOR_TOOL_UPDATE, session_key, row_id)?;
        let Some(r) = found else { return Ok(None) };
        let mut msg = self.row_to_message(&r, LoadOpts { with_blocks: false, ..LoadOpts::default() });
        if !truthy(msg.get("toolCalls")) {
            msg.insert("toolCalls".into(), json!([]));
        }
        let Some(Value::Array(calls)) = msg.get_mut("toolCalls") else {
            return Err(ThreadError::Type("msg.toolCalls.findIndex is not a function".into()));
        };
        match calls.iter_mut().find(|t| t.get("id") == call.get("id")) {
            Some(existing) => {
                let mut merged = object(existing.clone());
                for (key, value) in object(call.clone()) {
                    merged.insert(key, value);
                }
                *existing = self.ports.keep_first_times(existing, Value::Object(merged));
            }
            None => calls.push(call.clone()),
        }
        let column = match Self::tool_column_mode(&r, mirrored_in_blocks) {
            ToolColumn::Skip => return Ok(Some(msg)),
            ToolColumn::Clear => text("[]"),
            ToolColumn::Write => self.tool_calls_text(msg.get("toolCalls")),
        };
        self.update_body(&msg, SqlValue::Null, SqlValue::Null, column)?;
        Ok(Some(msg))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_tool_call_result(
        &self,
        session_key: &str,
        tool_call_id: &str,
        result: &str,
        error: Option<&str>,
        extra: Option<&Message>,
        mirrored_in_blocks: bool,
        row_id: Option<&str>,
    ) -> Result<Option<Message>, ThreadError> {
        let work = || self.update_tool_call_result_locked(session_key, tool_call_id, result, error, extra, mirrored_in_blocks, row_id);
        if mirrored_in_blocks && self.nothing_to_write(session_key, row_id)? { work() } else { self.transaction(work) }
    }

    #[allow(clippy::too_many_arguments)]
    fn update_tool_call_result_locked(
        &self,
        session_key: &str,
        tool_call_id: &str,
        result: &str,
        error: Option<&str>,
        extra: Option<&Message>,
        mirrored_in_blocks: bool,
        row_id: Option<&str>,
    ) -> Result<Option<Message>, ThreadError> {
        let found = self.target_row(sql::GET_MESSAGE_FOR_TOOL_UPDATE_BY_ID, sql::GET_LAST_MESSAGE_FOR_TOOL_UPDATE, session_key, row_id)?;
        let Some(r) = found else { return Ok(None) };
        let mut msg = self.row_to_message(&r, LoadOpts { with_blocks: false, ..LoadOpts::default() });
        match Self::tool_column_mode(&r, mirrored_in_blocks) {
            ToolColumn::Skip => return Ok(Some(msg)),
            ToolColumn::Clear => {
                self.update_body(&msg, SqlValue::Null, SqlValue::Null, text("[]"))?;
                return Ok(Some(msg));
            }
            ToolColumn::Write => {}
        }
        let Some(tc) = find_call(&mut msg, tool_call_id)? else { return Ok(Some(msg)) };
        tc.insert("result".into(), result.into());
        match error {
            Some(error) => {
                tc.insert("error".into(), error.into());
            }
            None => {
                tc.shift_remove("error");
            }
        }
        tc.insert("status".into(), if error.is_some_and(|e| !e.is_empty()) { "error" } else { "success" }.into());
        for (key, value) in extra.into_iter().flatten() {
            tc.insert(key.clone(), value.clone());
        }
        let column = self.tool_calls_text(msg.get("toolCalls"));
        self.update_body(&msg, SqlValue::Null, SqlValue::Null, column)?;
        Ok(Some(msg))
    }

    /// A patch of one tool call, written on both copies: screens read `blocks`.
    pub fn update_tool_call_fields(
        &self,
        session_key: &str,
        tool_call_id: &str,
        patch: &Message,
        row_id: Option<&str>,
    ) -> Result<Option<Message>, ThreadError> {
        self.transaction(|| self.update_tool_call_fields_locked(session_key, tool_call_id, patch, row_id))
    }

    fn update_tool_call_fields_locked(
        &self,
        session_key: &str,
        tool_call_id: &str,
        patch: &Message,
        row_id: Option<&str>,
    ) -> Result<Option<Message>, ThreadError> {
        let found = self.target_row(sql::GET_MESSAGE_FOR_TOOL_FIELDS_BY_ID, sql::GET_LAST_MESSAGE_FOR_TOOL_FIELDS, session_key, row_id)?;
        let Some(r) = found else { return Ok(None) };
        let mut msg = self.row_to_message(&r, LoadOpts::default());
        // When the column left the calls out, Bun's `toolCalls` are the very
        // objects inside the tool blocks: a patch of one shows in both.
        let shared = !matches!(
            self.row_to_message(&r, LoadOpts { with_blocks: false, ..LoadOpts::default() }).get("toolCalls"),
            Some(Value::Array(calls)) if !calls.is_empty()
        );
        let Some(tc) = find_call(&mut msg, tool_call_id)? else { return Ok(Some(msg)) };
        for (key, value) in patch {
            tc.insert(key.clone(), value.clone());
        }
        if shared {
            let block = msg.get_mut("blocks").and_then(Value::as_array_mut).into_iter().flatten().find(|b| {
                b["kind"] == "tool" && b["toolCall"]["id"] == tool_call_id
            });
            if let Some(call) = block.and_then(|b| b.get_mut("toolCall")).and_then(Value::as_object_mut) {
                for (key, value) in patch {
                    call.insert(key.clone(), value.clone());
                }
            }
        }
        let next_blocks = match msg.get("blocks") {
            Some(Value::Array(blocks)) => Some(Value::Array(
                blocks
                    .iter()
                    .map(|b| {
                        if b.is_null() || (b["kind"] == "tool" && b.get("toolCall").is_none()) {
                            return Err(ThreadError::Type("undefined is not an object (evaluating 'b.toolCall.id')".into()));
                        }
                        if b["kind"] != "tool" || b["toolCall"]["id"] != tool_call_id {
                            return Ok(b.clone());
                        }
                        let mut call = object(b["toolCall"].clone());
                        for (key, value) in patch {
                            call.insert(key.clone(), value.clone());
                        }
                        Ok(json!({ "kind": "tool", "toolCall": call }))
                    })
                    .collect::<Result<Vec<_>, _>>()?,
            )),
            _ => None,
        };
        let id = msg.get("id").map(js_string).unwrap_or_default();
        self.write_message(&id, next_blocks.as_ref(), !truthy(msg.get("partial")), &mut |column| {
            let calls = self.redacted(msg.get("toolCalls"));
            let tool_calls = self
                .ports
                .tool_calls_column_for_row(calls.as_ref(), next_blocks.as_ref().or_else(|| msg.get("blocks")))
                .map(SqlValue::Text)
                .unwrap_or(SqlValue::Null);
            let mut params: Params = vec![("id", nullish(msg.get("id"))), ("tool_calls", tool_calls)];
            params.extend(Self::carried_params(&msg));
            // This writer overrides `$blocks` of `carriedParams`.
            params.extend(self.meta_params(&Message::new(), Some(column)));
            row::run_named(self.db, sql::UPDATE_MESSAGE, &params)?;
            Ok(())
        })?;
        Ok(Some(msg))
    }
}

enum ToolColumn {
    Skip,
    Clear,
    Write,
}

/// `msg.toolCalls?.find(t => t.id === id)`.
fn find_call<'a>(msg: &'a mut Message, id: &str) -> Result<Option<&'a mut Message>, ThreadError> {
    match msg.get_mut("toolCalls") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(calls)) => {
            Ok(calls.iter_mut().find(|t| t.get("id").and_then(Value::as_str) == Some(id)).and_then(Value::as_object_mut))
        }
        Some(_) => Err(ThreadError::Type("msg.toolCalls?.find is not a function".into())),
    }
}

/// `null` and `undefined` blocks are both "no timeline".
fn present(value: Option<&Value>) -> Option<&Value> {
    value.filter(|v| !v.is_null())
}

/// `value ? JSON.stringify(value) : null`.
fn stringified(value: Option<&Value>) -> SqlValue {
    match value {
        Some(v) if truthy(Some(v)) => SqlValue::Text(jsx::stringify(v)),
        _ => SqlValue::Null,
    }
}
