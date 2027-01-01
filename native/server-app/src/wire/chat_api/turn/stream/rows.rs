//! The row of the answer: how it is read, written and compacted.

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_chat::turn::shared_message_blob::decode_col;
use topics_server_chat_api::ports::{StreamPorts, TurnBody};
use topics_server_chat_around::reattach_merge::{AdoptedRow, MergePhase};
use topics_server_core::js::{stringify};
use topics_server_core::rusqlite::{self, OptionalExtension};
use topics_server_db::activity_log;
use topics_server_db::compaction_markers::{insert_compaction_marker_if_new, NewMarker};
use topics_server_db::session_context::{record_session_context, Measure};
use topics_server_db::SystemEnv;

use super::super::ports::{lock, Ports};
use super::*;

impl Ports {
    pub(super) fn open_partial_row(&self, session_key: &str, kind: &str) -> Value {
        let row = self.thread("open partial row", |t| match kind {
            "reattach" => t.reuse_or_create_partial_for_reattach(session_key),
            "woken" => t.reuse_headstone_or_create(session_key),
            _ => t.create_partial_message(session_key, "assistant"),
        });
        let Some(mut row) = row else { return Value::Null };
        {
            let mut unsaved = lock(&self.body.unsaved);
            unsaved.row_id = row.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
        }
        if let Some(born) = row.get("timestamp").and_then(Value::as_str).map(topics_server_shared::services::daemon_state::date_parse).filter(|t| t.is_finite()) {
            row.insert("timestamp".into(), json!(born as i64));
        }
        Value::Object(row)
    }

    pub(super) fn read_row_body(&self, row_id: &str) -> Option<Value> {
        let row = self.db("row body", |db| {
            db.query_row("SELECT content, thinking, tool_calls, blocks FROM messages WHERE id = ?", [row_id], |r| {
                let text = |i: usize| -> rusqlite::Result<Option<String>> { Ok(decode_col(r.get_ref(i)?).ok().flatten()) };
                Ok((text(0)?, text(1)?, text(2)?, text(3)?))
            })
            .optional()
        })??;
        let (content, thinking, tool_calls, blocks) = row;
        // The output of a tool is stored apart: put it back before anyone merges.
        let blocks = blocks.map(|text| match serde_json::from_str::<Value>(&text) {
            Ok(mut blocks) => {
                self.db("tool output of a row", |db| {
                    self.prompt.thread_ports().restore_from_store(db, row_id, &mut blocks);
                    Ok(())
                });
                stringify(&blocks)
            }
            Err(_) => text,
        });
        Some(json!({ "content": content.unwrap_or_default(), "thinking": thinking, "toolCallsJson": tool_calls, "blocksJson": blocks }))
    }

    pub(super) fn update_message(&self, session_key: &str, patch: Value, row_id: Option<&str>) -> Option<Value> {
        let mut patch = map(patch);
        let closes = patch.shift_remove("clearsPartial").is_some();
        if closes {
            patch.insert("partial".into(), Value::Bool(false));
            patch.insert("streamedAt".into(), Value::Null);
        }
        if patch.contains_key("blocks") && row_id.is_none_or(|id| lock(&self.body.unsaved).row_id == id) {
            // The timeline of this write is newer than the one a timer still holds.
            self.body.dispose();
        }
        match self.thread_result(|t| t.update_last_message(session_key, &patch, row_id)) {
            Ok(row) => row.map(Value::Object),
            Err(error) => {
                eprintln!("[chat] update row: {error}");
                // The last write of a turn has nobody after it to say it again.
                if closes && (error.contains("locked") || error.contains("busy")) {
                    self.write_when_free(session_key.to_string(), patch, row_id.map(str::to_string));
                }
                None
            }
        }
    }

    pub(super) fn set_row_tool_calls(&self, row_id: &str, tool_calls_json: Value) {
        let text = match tool_calls_json {
            Value::String(text) => Some(text),
            Value::Null => None,
            other => Some(stringify(&other)),
        };
        lock(&self.body.unsaved).calls_mirrored = false;
        self.db("tool calls of a row", |db| db.execute("UPDATE messages SET tool_calls = ? WHERE id = ?", rusqlite::params![text, row_id]));
    }

    pub(super) fn persist_body(&self, body: TurnBody<'_>, with_text: bool, blocks_bytes: usize, force: bool) {
        let mut replayed = None;
        // Halfway through a replay the row must not shrink under what it held.
        let blocks = if let Some(snapshot) = body.reattach_snapshot {
            let row = self.adopted_row(body.row_id, snapshot);
            // A window that connects now is shown the replay so far: the same timeline, not a copy of it.
            let view = Arc::new(row.view(body.blocks));
            self.show_replay(body.session_key, body.row_id, view.clone());
            let (content, thinking) = row.text(body.content, Some(body.thinking), MergePhase::Progress);
            replayed = Some((content, thinking.unwrap_or_default()));
            row.kept(body.blocks).unwrap_or(view)
        } else {
            Arc::new(body.blocks.to_vec())
        };
        let waits = |status: Option<&str>| self.is_awaiting_human(status) || status == Some("awaiting_permission");
        let asking = blocks.iter().any(|b| b["kind"] == "tool" && waits(b["toolCall"]["status"].as_str()));
        let changed_hands = {
            let mut unsaved = lock(&self.body.unsaved);
            unsaved.session_key = body.session_key.to_string();
            unsaved.row_id = body.row_id.to_string();
            unsaved.owes_text |= with_text || replayed.is_some();
            unsaved.blocks = blocks;
            unsaved.replayed = replayed;
            // The timeline already holds the whole text, written with it or not.
            unsaved.written = body.content.to_string();
            unsaved.content = body.content.to_string();
            unsaved.thinking = body.thinking.to_string();
            unsaved.size = blocks_bytes as f64;
            let before = std::mem::replace(&mut unsaved.asking, asking);
            before != asking
        };
        // Readers ask the row whether a chat waits for a person: that is never late.
        self.body.persist(force || changed_hands);
    }

    fn show_replay(&self, session_key: &str, row_id: &str, view: Arc<Vec<Value>>) {
        if let Some(stream) = self.prompt.streams().entry_mut(session_key).filter(|s| s.message_id == row_id) {
            stream.replayed_blocks = Some(view);
            stream.replayed_tail.clear();
        }
    }

    /// A turn taken back is shown as its replay from the start, not from its first write: before
    /// that a window got the row of the last server, and the pieces after it with a hole between.
    pub(super) fn open_replay(&self, session_key: &str, row_id: &str, snapshot: &Value, blocks: &[Value]) {
        let view = Arc::new(self.adopted_row(row_id, snapshot).view(blocks));
        self.show_replay(session_key, row_id, view);
    }

    /// The row this turn took back, read at the first event only.
    fn adopted_row(&self, row_id: &str, snapshot: &Value) -> Arc<AdoptedRow> {
        let mut live = lock(&self.live);
        if let Some((_, row)) = live.adopted.as_ref().filter(|(id, _)| id == row_id) {
            return row.clone();
        }
        let row = Arc::new(AdoptedRow::read(snapshot_of(snapshot)));
        live.adopted = Some((row_id.to_string(), row.clone()));
        row
    }

    pub(super) fn insert_compaction(&self, session_key: &str, topic_id: Option<&str>, after_message_id: Option<&str>, marker: Value) -> Option<Value> {
        let marker = NewMarker {
            session_key: session_key.to_string(),
            topic_id: topic_id.map(str::to_string),
            after_message_id: after_message_id.map(str::to_string),
            trigger: marker["trigger"].as_str().unwrap_or("unknown").to_string(),
            pre_tokens: marker["preTokens"].as_f64(),
            post_tokens: marker["postTokens"].as_f64(),
        };
        let written = self.db("compaction marker", |db| Ok(insert_compaction_marker_if_new(db, &SystemEnv, &marker)))?;
        match written {
            Ok(m) => Some(marker_value(&m)),
            Err(error) => {
                eprintln!("[chat] compaction of {session_key} not written: {error}");
                None
            }
        }
    }

    pub(super) fn record_session_context(&self, row: Value) {
        let measure = Measure {
            session_key: row["sessionKey"].as_str().unwrap_or_default().to_string(),
            used_tokens: row["usedTokens"].as_f64().unwrap_or(0.0),
            window_tokens: row["windowTokens"].as_f64().unwrap_or(0.0),
            estimated: row["estimated"] == true,
            model: row["model"].as_str().map(str::to_string),
        };
        self.db("context size", |db| {
            record_session_context(db, &SystemEnv, &measure);
            Ok(())
        });
    }

    pub(super) fn log_stream(&self, kind: &str, entry: Value) {
        let text = |name: &str| entry[name].as_str().map(str::to_string);
        let number = |name: &str| entry[name].as_f64();
        let context = activity_log::StreamContext {
            session_key: text("sessionKey").unwrap_or_default(),
            topic_id: text("topicId"),
            duration_ms: number("durationMs"),
            tool_call_count: number("toolCallCount"),
            sub_agent_parent_count: number("subAgentParentCount"),
            prompt_tokens: number("promptTokens"),
            completion_tokens: number("completionTokens"),
            cost_cents: number("costCents"),
            error_message: text("errorMessage"),
            extra: entry["extra"].as_object().cloned().unwrap_or_default(),
        };
        self.db("activity log", |db| {
            match kind {
                "soft_timeout" => activity_log::log_stream_soft_timeout(db, &SystemEnv, &context),
                "hard_timeout" => activity_log::log_stream_hard_timeout(db, &SystemEnv, &context),
                "error" => activity_log::log_stream_error(db, &SystemEnv, &context),
                "complete" => activity_log::log_stream_complete(db, &SystemEnv, &context),
                "aborted" => activity_log::log_stream_aborted(db, &SystemEnv, &context, text("title").as_deref()),
                "recovered" => activity_log::log_stream_recovered(db, &SystemEnv, &context),
                other => eprintln!("[chat] unknown activity kind {other}"),
            }
            Ok(())
        });
    }
}
