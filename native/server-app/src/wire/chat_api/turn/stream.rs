//! `StreamPorts`: everything the streaming half of a turn does to the server.

use std::sync::Arc;

use serde_json::{json, Map, Value};
use topics_server_chat::api::{declared_wait, open_questions, KeptPartials, TurnBodyFlushers};
use topics_server_chat::resume::{plan_approval, resume_sweep_clock};
use topics_server_chat::turn::interrupted_turn_block;
use topics_server_chat::external::chat_turn_origin;
use topics_server_chat::turn::shared_message_blob::decode_col;
use topics_server_chat_api::api::TurnMessage;
use topics_server_chat_api::intake as notices;
use topics_server_chat_api::ports::{StreamPorts, TurnBody};
use topics_server_chat_around::goal_continuation::{self, GoalContinuation, TurnEnd as GoalTurnEnd};
use topics_server_chat_around::hook_continuation::{continue_after_turn_end_hook, goal_bought_turn, HookContinuationInput};
use topics_server_chat_around::ports::{AbortCauses, RowCodec};
use topics_server_chat_around::subagent_watch::SubagentWatcher;
use topics_server_chat_around::{control_tools, goals};
use topics_server_chat_around::live_tool_tail::cap_live_tool_tail;
use topics_server_chat_around::reattach_merge::{self, MergePhase, ReattachProduced, RowSnapshot};
use topics_server_chat_around::{crashed_turn_notice, final_text_tail, soft_timer_suspension, tool_call_times, tool_finalize_status, user_row_marks};
use topics_server_claude_code::provider::usage_limit::parse_claude_usage_limit;
use topics_server_claude_code::turn::background_shell::classify_shell_tool_result;
use topics_server_core::js::{iso_time, stringify};
use topics_server_core::rusqlite::types::ValueRef;
use topics_server_core::rusqlite::{self, OptionalExtension};
use topics_server_db::activity_log;
use topics_server_db::compaction_markers::{backfill_post_tokens, insert_compaction_marker_if_new, NewMarker};
use topics_server_db::session_context::{record_session_context, Measure};
use topics_server_db::SystemEnv;
use topics_server_fleet::api::commands::{Commands, NewShell};
use topics_server_metering::money::api::TurnUsage;
use topics_server_metering::money::pricing;
use topics_server_native_agent::subagent::NativeSubagents;
use topics_server_prompt::{EndStreamOpts, Message};
use topics_server_providers::{AbortReason, Capability, StopCause};
use topics_server_shared::server::provider_hold::{HoldRequest, ProviderHolds};
use topics_server_shared::server::{abort_cause, cancelled_notice};
use topics_server_shared::services::lifecycle_hooks::LifecycleHooks;

use super::{around, background};
use super::ports::{lock, skipped, Ports};
use crate::wire::browser::pages;
use crate::wire::chat::TurnEnds;
use crate::wire::chat_around::AskPictures;
use crate::wire::fleet::processes;
use crate::wire::metering::money::message_quota_pct;
use crate::wire::providers::plan_limits;

/// How a row's compressed columns are read.
pub(crate) struct Columns;

impl RowCodec for Columns {
    fn decompress(&self, blob: &[u8]) -> Result<String, String> {
        decode_col(ValueRef::Blob(blob)).map(Option::unwrap_or_default)
    }

    fn machine_row_kinds(&self) -> Vec<String> {
        topics_server_shared::shared::prompt_number::MACHINE_ROW_KINDS.iter().map(|k| k.to_string()).collect()
    }
}

struct Stops;

impl AbortCauses for Stops {
    fn machine_stop_tool_error(&self, cause: &str) -> Option<String> {
        abort_cause::machine_stop_tool_error(cause).map(str::to_string)
    }
}

impl Ports {
    /// The registry of processes; a shell it does not hear of is a missing row, not a failed turn.
    fn commands(&self) -> Option<Arc<Commands>> {
        let commands = self.app.services.find::<Commands>();
        if commands.is_none() {
            skipped("server-fleet::Commands (background shells)");
        }
        commands
    }
}

pub(super) fn abort_reason(cause: &str) -> AbortReason {
    match cause {
        "watchdog" => AbortReason::Watchdog,
        "wall-clock" => AbortReason::WallClock,
        "stall" => AbortReason::Stall,
        "server-shutdown" => AbortReason::ServerShutdown,
        "superseded" => AbortReason::Superseded,
        _ => AbortReason::User,
    }
}

impl Ports {
    /// Runs a write of `tool_calls` unless the column has nothing to add. Once a write
    /// found the timeline on the row, the column is empty and stays so.
    fn mirrored_call(&self, write: impl FnOnce() -> bool) {
        let has_blocks = {
            let unsaved = lock(&self.body.unsaved);
            if unsaved.calls_mirrored {
                return;
            }
            unsaved.has_blocks
        };
        if write() && has_blocks {
            lock(&self.body.unsaved).calls_mirrored = true;
        }
    }
}

struct Details;

impl topics_server_shared::ports::ToolDetailDeps for Details {
    fn batch_edit_unified_diff(&self, edits: &[Value]) -> Result<String, String> {
        Ok(topics_server_worktrees::git::batch_edit_unified_diff(edits))
    }

    fn task_tool_call(&self, _name: &str, _args: Option<&Value>, _result: Option<&str>) -> Option<Value> {
        None
    }
}

fn map(value: Value) -> Message {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

/// The calls kept on a row, changed in place.
pub(super) fn patch_tool_calls(ports: &Ports, session_key: &str, row_id: &str, change: impl FnOnce(&mut Vec<Value>)) {
    let row = ports.thread("tool calls of a row", |t| t.get_message_by_id(row_id)).flatten();
    let mut calls = row.and_then(|r| r.get("toolCalls").and_then(Value::as_array).cloned()).unwrap_or_default();
    change(&mut calls);
    let updates = map(json!({ "toolCalls": calls }));
    ports.thread("write tool calls", |t| t.update_last_message(session_key, &updates, Some(row_id)));
}

/// Merges a patch into one tool call; a `null` removes the key.
pub(super) fn patch_tool(ports: &Ports, session_key: &str, tool_call_id: &str, patch: Value, row_id: Option<&str>) {
    let row_id = match row_id {
        Some(row) => Some(row.to_string()),
        None => StreamPorts::last_message_id(ports, session_key),
    };
    let Some(row_id) = row_id else { return };
    patch_tool_calls(ports, session_key, &row_id, |calls| {
        for call in calls.iter_mut().filter(|c| c["id"] == tool_call_id) {
            let (Some(call), Some(patch)) = (call.as_object_mut(), patch.as_object()) else { continue };
            for (key, value) in patch {
                match value {
                    Value::Null => call.remove(key),
                    value => call.insert(key.clone(), value.clone()),
                };
            }
        }
    });
}

fn snapshot_of(row: &Value) -> RowSnapshot {
    let text = |name: &str| row[name].as_str().map(str::to_string);
    RowSnapshot { content: text("content").unwrap_or_default(), thinking: text("thinking"), tool_calls_json: text("toolCallsJson"), blocks_json: text("blocksJson") }
}

fn merged(snapshot: &Value, current: &Value, phase: MergePhase) -> Value {
    let produced = ReattachProduced {
        content: current["content"].as_str().unwrap_or_default().to_string(),
        thinking: current["thinking"].as_str().map(str::to_string),
        tracked_tools: current["trackedTools"].as_u64().unwrap_or(0) as usize,
        blocks: current["blocks"].as_array().cloned().unwrap_or_default(),
    };
    let merge = reattach_merge::merge_reattached_row(&snapshot_of(snapshot), &produced, phase);
    let mut out = current.clone();
    out["content"] = merge.content.into();
    match merge.thinking {
        Some(thinking) => out["thinking"] = thinking.into(),
        None => out["thinking"] = Value::Null,
    }
    if let Some(blocks) = merge.blocks {
        out["blocks"] = Value::Array(blocks);
    }
    if let Some(calls) = merge.tool_calls_json.and_then(|c| serde_json::from_str::<Value>(&c).ok()) {
        out["toolCalls"] = calls;
    }
    out
}

impl StreamPorts for Ports {
    fn quota_pct(&self, figures: &Value, provider: Option<&str>) -> Option<f64> {
        message_quota_pct(&self.app, figures, provider)
    }

    fn effective_policy(&self, topic: &Value) -> Option<&'static str> {
        self.db("permission policy", |db| Ok(crate::wire::chat_api::effective_policy(db, topic)))?
    }

    fn now_ms(&self) -> i64 {
        self.now()
    }

    fn server_cwd(&self) -> String {
        self.app.root.to_string_lossy().into_owned()
    }

    fn broadcast_all(&self, frame: Value) {
        self.publish(frame);
    }

    fn broadcast_topic(&self, _topic_id: &str, frame: Value) {
        self.publish(frame);
    }

    fn sse(&self, data: &str) {
        self.queue_sse(format!("data: {data}\n\n").into_bytes());
    }

    fn stop_ping(&self) {
        if let Some(ping) = lock(&self.live).ping.take() {
            ping.abort();
        }
    }

    fn close_client(&self) {
        self.close_sse();
    }

    fn is_streaming(&self, session_key: &str) -> bool {
        self.prompt.streams().is_streaming(session_key).is_some()
    }

    fn start_stream(&self, session_key: &str, message_id: &str, survives_restart: bool, broker_keeps: bool) {
        let inbox = lock(&self.live).inbox.clone();
        let abort = inbox.map(|inbox| {
            Arc::new(move || {
                let _ = inbox.send(TurnMessage::ExternalAbort);
            }) as Arc<dyn Fn() + Send + Sync>
        });
        self.thread("start stream", |t| {
            self.prompt.streams().start_stream(t, session_key, message_id, abort, survives_restart, broker_keeps);
            Ok(())
        });
    }

    fn end_stream(&self, session_key: &str, row_id: &str, keep_awaiting: &[String]) -> Vec<Value> {
        let opts = EndStreamOpts { keep_awaiting: keep_awaiting.to_vec(), row_id: Some(row_id.to_string()), ..EndStreamOpts::default() };
        self.thread("end stream", |t| Ok(self.prompt.streams().end_stream(t, session_key, &opts))).unwrap_or_default()
    }

    fn update_stream_content(&self, session_key: &str, content: &str, thinking: &str) {
        {
            let mut unsaved = lock(&self.body.unsaved);
            unsaved.content = content.to_string();
            unsaved.thinking = thinking.to_string();
        }
        self.prompt.streams().update_stream_content(self.now(), session_key, content, thinking);
    }

    fn update_stream_activity(&self, session_key: &str) {
        self.prompt.streams().update_stream_activity(self.now(), session_key, None);
    }

    fn set_stream_slow(&self, session_key: &str, slow: bool) {
        if let Some(stream) = self.prompt.streams().entry_mut(session_key) {
            stream.slow = slow;
        }
    }

    fn set_stream_retry(&self, session_key: &str, retry: Option<Value>) {
        if let Some(stream) = self.prompt.streams().entry_mut(session_key) {
            stream.retry = retry;
        }
    }

    fn set_stream_unattended(&self, session_key: &str) {
        if let Some(stream) = self.prompt.streams().entry_mut(session_key) {
            stream.unattended = true;
        }
    }

    fn stream_unattended(&self, session_key: &str) -> bool {
        self.prompt.streams().is_streaming(session_key).is_some_and(|s| s.unattended)
    }

    fn keep_stream_panel(&self, session_key: &str, tool_call_id: &str) {
        if let Some(stream) = self.prompt.streams().entry_mut(session_key) {
            stream.panels.insert(tool_call_id.to_string());
        }
    }

    fn take_stream_panel(&self, session_key: &str, tool_call_id: &str) -> bool {
        self.prompt.streams().entry_mut(session_key).is_some_and(|s| s.panels.remove(tool_call_id))
    }

    fn remember_live_tool_tail(&self, session_key: &str, tool_call_id: &str, partial: &str) {
        if let Some(stream) = self.prompt.streams().entry_mut(session_key) {
            stream.live_tool_tails.insert(tool_call_id.to_string(), cap_live_tool_tail(partial).to_string());
        }
    }

    fn forget_live_tool_tail(&self, session_key: &str, tool_call_id: &str) {
        if let Some(stream) = self.prompt.streams().entry_mut(session_key) {
            stream.live_tool_tails.remove(tool_call_id);
        }
    }

    fn close_kept_partials(&self, session_key: &str) {
        let Some(kept) = self.app.services.find::<KeptPartials>() else { return skipped("server-chat::KeptPartials") };
        self.db("kept partials", |db| kept.close_kept_partials(db, session_key));
    }

    fn open_partial_row(&self, session_key: &str, kind: &str) -> Value {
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

    fn read_row_body(&self, row_id: &str) -> Option<Value> {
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

    fn last_message_id(&self, session_key: &str) -> Option<String> {
        self.db("last row", |db| db.query_row("SELECT id FROM messages WHERE session_key = ? ORDER BY sort_order DESC LIMIT 1", [session_key], |r| r.get(0)).optional())?
    }

    fn update_message(&self, session_key: &str, patch: Value, row_id: Option<&str>) -> Option<Value> {
        let mut patch = map(patch);
        if patch.shift_remove("clearsPartial").is_some() {
            patch.insert("partial".into(), Value::Bool(false));
            patch.insert("streamedAt".into(), Value::Null);
        }
        if patch.contains_key("blocks") && row_id.is_none_or(|id| lock(&self.body.unsaved).row_id == id) {
            // The timeline of this write is newer than the one a timer still holds.
            self.body.dispose();
        }
        self.thread("update row", |t| t.update_last_message(session_key, &patch, row_id))?.map(Value::Object)
    }

    fn close_row_as_error(&self, row_id: &str) {
        topics_server_chat_api::ports::IntakePort::close_crashed_row(self, row_id, None);
    }

    fn set_row_tool_calls(&self, row_id: &str, tool_calls_json: Value) {
        let text = match tool_calls_json {
            Value::String(text) => Some(text),
            Value::Null => None,
            other => Some(stringify(&other)),
        };
        lock(&self.body.unsaved).calls_mirrored = false;
        self.db("tool calls of a row", |db| db.execute("UPDATE messages SET tool_calls = ? WHERE id = ?", rusqlite::params![text, row_id]));
    }

    /// The cheap writer, as Bun's `mirroredInBlocks`: once the timeline is on the row
    /// the call lives there, and rewriting the column at every event costs the turn squared.
    fn add_tool_call(&self, session_key: &str, tool_call: Value, row_id: &str) {
        self.mirrored_call(|| {
            self.thread("add a tool call", |t| t.add_tool_call_to_last_message(session_key, &tool_call, true, Some(row_id))).is_some()
        });
    }

    fn update_tool_result(&self, session_key: &str, tool_call_id: &str, result: &str, error: Option<&str>, ended_at: i64, row_id: &str) {
        let extra = map(json!({ "endedAt": ended_at }));
        self.mirrored_call(|| {
            self.thread("result of a tool call", |t| t.update_tool_call_result(session_key, tool_call_id, result, error, Some(&extra), true, Some(row_id))).is_some()
        });
    }

    fn update_tool_fields(&self, session_key: &str, tool_call_id: &str, patch: Value, row_id: &str) {
        self.mirrored_call(|| {
            patch_tool(self, session_key, tool_call_id, patch, Some(row_id));
            // This one fills the column: the next event empties it again.
            false
        });
    }

    fn discard_if_empty_turn(&self, session_key: &str, message: Option<Value>) -> Option<String> {
        topics_server_chat_api::ports::IntakePort::discard_if_empty_turn(self, session_key, message.as_ref())
    }

    fn append_assistant_message(&self, session_key: &str, content: &str) -> Value {
        topics_server_chat_api::ports::IntakePort::append_local_message(self, session_key, "assistant", &content.into(), None, None, None).unwrap_or_else(|error| {
            eprintln!("[chat] a notice of {session_key} was not written: {error}");
            Value::Null
        })
    }

    fn persist_body(&self, body: TurnBody<'_>, with_text: bool, blocks_bytes: usize, force: bool) {
        let (mut blocks, mut replayed) = (None, None);
        // Halfway through a replay the row must not shrink under what it held.
        if let Some(snapshot) = body.reattach_snapshot {
            // A window that connects now is shown the replay so far.
            let view = reattach_merge::replayed_view(Some(&snapshot_of(snapshot)), body.blocks);
            if let Some(stream) = self.prompt.streams().entry_mut(body.session_key).filter(|s| s.message_id == body.row_id) {
                stream.replayed_blocks = Some(view);
            }
            let current = json!({ "content": body.content, "thinking": body.thinking, "trackedTools": body.tracked_tools, "blocks": body.blocks });
            let mut whole = merged(snapshot, &current, MergePhase::Progress);
            let text = |key: &str| whole[key].as_str().unwrap_or_default().to_string();
            replayed = Some((text("content"), text("thinking")));
            if let Value::Array(merged) = whole["blocks"].take() {
                blocks = Some(merged);
            }
        }
        let blocks = blocks.unwrap_or_else(|| body.blocks.to_vec());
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

    fn dispose_body(&self) {
        self.body.dispose();
    }

    fn register_body_flush(&self, session_key: &str) {
        let Some(flushers) = self.app.services.find::<TurnBodyFlushers>() else { return skipped("server-chat::TurnBodyFlushers") };
        lock(&self.body.unsaved).session_key = session_key.to_string();
        lock(&self.live).flush = Some(flushers.register(session_key, self.body.clone()));
    }

    fn release_body_flush(&self, _session_key: &str) {
        let registration = lock(&self.live).flush.take();
        if let (Some(flushers), Some(registration)) = (self.app.services.find::<TurnBodyFlushers>(), registration) {
            flushers.unregister(&registration);
        }
    }

    fn stop_turn_body(&self, row_id: &str) {
        if let Some(flushers) = self.app.services.find::<TurnBodyFlushers>() {
            flushers.stop_turn_body_of(Some(row_id));
        }
    }

    fn late_answer_open(&self) -> bool {
        false
    }

    fn open_compaction(&self, session_key: &str) -> bool {
        self.db("open compaction", |db| {
            db.query_row("SELECT 1 FROM compaction_markers WHERE session_key = ? AND post_tokens IS NULL LIMIT 1", [session_key], |_| Ok(())).optional()
        })
        .flatten()
        .is_some()
    }

    fn insert_compaction(&self, session_key: &str, topic_id: Option<&str>, after_message_id: Option<&str>, marker: Value) -> Option<Value> {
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

    fn backfill_post_tokens(&self, session_key: &str, tokens: f64) -> Option<Value> {
        self.db("post tokens of a compaction", |db| {
            Ok(backfill_post_tokens(db, &SystemEnv, session_key, tokens).map_err(|e| eprintln!("[compaction] {e}")).ok().flatten())
        })
        .flatten()
        .map(|m| marker_value(&m))
    }

    fn record_session_context(&self, row: Value) {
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

    fn record_prompt_size(&self, topic_id: &str, tokens: f64) {
        self.db("prompt size", |db| Ok(topics_server_db::auto_model::record_prompt_size(db, topic_id, tokens).map_err(|e| eprintln!("[chat] prompt size: {e}"))));
    }

    fn finalize_turn_activity(&self, topic: &Value, _visible: Option<bool>) {
        let Some(id) = topic["id"].as_str() else { return };
        if let Some(fresh) = topics_server_chat_api::ports::IntakePort::touch_topic_activity(self, id, &iso_time(self.now())) {
            self.publish(json!({ "type": "topic:updated", "topic": fresh }));
        }
    }

    fn save_topic(&self, topic: &Value) {
        topics_server_chat_api::ports::IntakePort::save_topic(self, topic);
    }

    fn update_unread(&self, topic_id: &str) {
        topics_server_chat_api::ports::IntakePort::update_unread_count(self, topic_id);
    }

    fn watch_subagents(&self, topic_id: &str, session_key: &str) {
        match self.app.services.find::<SubagentWatcher>() {
            Some(watcher) => watcher.watch(topic_id, session_key),
            None => skipped("server-chat-around::SubagentWatcher"),
        }
    }

    fn detect_localhost(&self, scan_window: &str, topic: Option<&Value>) {
        self.localhost_auto_nav(scan_window, topic);
    }

    fn auto_bind_project(&self, topic: &Value) {
        around::auto_bind(self, topic);
    }

    fn resolve_topic_cwd(&self, topic: &Value) -> Option<String> {
        topics_server_chat_api::ports::IntakePort::resolve_topic_cwd(self, topic)
    }

    fn board_owns_session(&self, session_key: &str) -> bool {
        self.topic_by_session_key(session_key)
            .and_then(|t| t["id"].as_str().map(str::to_string))
            .is_some_and(|id| topics_server_chat_api::ports::IntakePort::running_task_owns_topic(self, &id))
    }

    fn attach_media(&self, request: Value) {
        around::attach_media(self, &request);
    }

    fn get_active_goal(&self, topic_id: &str) -> Option<Value> {
        self.db("active goal", |db| Ok(goals::get_active_goal(db, topic_id).map_err(|e| eprintln!("[goal] {e:?}")).ok().flatten())).flatten()
    }

    fn replace_goal_steps(&self, goal_id: &str, steps: Value) {
        let steps = steps.as_array().cloned().unwrap_or_default();
        self.db("goal steps", |db| {
            if let Err(error) = goals::replace_steps(db, goal_id, &steps, self.now()) {
                eprintln!("[goal] steps of {goal_id}: {error:?}");
            }
            Ok(())
        });
    }

    fn session_has_open_question(&self, session_key: &str) -> bool {
        topics_server_chat_api::ports::IntakePort::open_questions(self, session_key).is_ok_and(|q| !q.is_empty())
    }

    fn chat_is_open(&self, _topic_id: Option<&str>) -> bool {
        // The hub does not say which chats its windows have open.
        skipped("server-hub::LocalHub::chat_is_open (a wake's question is not shown to who watches)");
        false
    }

    fn start_turn_attention(&self, topic: Option<&Value>, board_agent: bool) {
        notices::start_turn_attention(self, topic, board_agent);
    }

    fn end_turn_attention(&self, topic: &Value, frame: Value, extra: Value) {
        let background = Some(extra["background"].clone()).filter(|b| !b.is_null());
        notices::end_turn_attention(self, Some(topic), &frame, background, extra["preview"].as_str());
    }

    fn background_for_attention(&self, session_key: &str, own_wake: Option<&str>) -> Option<Value> {
        let provider = self.provider().map(|p| p.name().to_string()).unwrap_or_default();
        topics_server_chat_api::api::background_for_attention(self, &provider, session_key, own_wake)
    }

    fn plan_approval_opened(&self, session_key: &str, tool_call_id: &str, text: &str) {
        around::plan_opened(self, session_key, tool_call_id, text);
    }

    fn log_stream(&self, kind: &str, entry: Value) {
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

    fn classify_shell(&self, detail: Option<&Value>, result: &str, is_error: bool) -> Option<Value> {
        serde_json::to_value(classify_shell_tool_result(detail, Some(result), is_error)?).ok()
    }

    fn register_shell(&self, shell: Value) {
        let Some(commands) = self.commands() else { return };
        let text = |name: &str| shell[name].as_str().map(str::to_string);
        let id = commands.register_background_shell(NewShell {
            session_key: text("sessionKey").unwrap_or_default(),
            topic_id: text("topicId"),
            shell_id: text("shellId").unwrap_or_default(),
            command: text("command").unwrap_or_default(),
            cwd: text("cwd").unwrap_or_default(),
            owner_pid: shell["ownerPid"].as_u64().and_then(|p| u32::try_from(p).ok()),
            output_path: text("outputPath"),
        });
        // Its process is there now: looked up at once, not at the detector's next pass.
        processes::resolve_shell(commands, id);
    }

    fn note_shell_output(&self, session_key: &str, shell_id: &str, output: Value) {
        let Some(commands) = self.commands() else { return };
        let exit_code = output["exitCode"].as_f64().map(|code| code as i64);
        commands.note_background_shell_output(session_key, shell_id, output["output"].as_str(), output["status"].as_str(), exit_code);
    }

    fn close_shell(&self, session_key: &str, shell_id: &str) {
        let Some(commands) = self.commands() else { return };
        commands.close_background_shell(session_key, shell_id, "killed", None);
    }

    fn session_cli_pid(&self, session_key: &str) -> Option<i64> {
        topics_server_providers::core::procs::session_cli_pid(session_key).map(i64::from)
    }

    fn provider_has_capability(&self, capability: &str) -> bool {
        let wanted: Option<Capability> = serde_json::from_str(&Value::from(capability).to_string()).ok();
        wanted.is_some_and(|c| self.provider().is_some_and(|p| p.capabilities().contains(&c)))
    }

    fn provider_process_alive(&self, session_key: &str) -> bool {
        self.provider().is_some_and(|p| p.is_turn_process_alive(session_key) == Some(true))
    }

    fn provider_resync(&self, session_key: &str) {
        let Some(provider) = self.provider() else { return };
        let key = session_key.to_string();
        tokio::spawn(async move {
            if provider.resync_stream(&key).await {
                eprintln!("[StreamWS] Resync issued for {key}: recovering the stream if it was detached");
            }
        });
    }

    fn provider_unregister_handler(&self, session_key: &str) {
        let (provider, handler) = {
            let live = lock(&self.live);
            (live.provider.clone(), live.handler.clone())
        };
        if let Some(provider) = provider {
            provider.unregister_stream_handler(session_key, handler.as_ref());
        }
    }

    fn provider_abort(&self, session_key: &str, reason: &str) {
        let Some(provider) = self.provider() else { return };
        let reason = abort_reason(reason);
        let key = session_key.to_string();
        tokio::spawn(async move {
            if let Err(error) = provider.abort(&key, None, reason).await {
                eprintln!("[chat] abort of {key} failed: {error}");
            }
        });
    }

    fn provider_survives_restart(&self) -> bool {
        self.provider().is_some_and(|p| p.reattaches())
    }

    fn turn_survives_restart(&self, provider_reattaches: bool, board_card: bool) -> bool {
        topics_server_chat_api::ports::IntakePort::turn_survives_restart(self, provider_reattaches, board_card)
    }

    fn runs_browser_tools_itself(&self, provider: &str) -> bool {
        !super::intake::passthrough(provider)
    }

    fn is_passthrough_provider(&self, provider: &str) -> bool {
        super::intake::passthrough(provider)
    }

    fn is_control_tool(&self, name: &str) -> bool {
        control_tools::is_control_tool(name)
    }

    fn dispatch_browser_tool(&self, tool_call_id: &str, name: &str, args: &Value, topic: &Value) {
        let Some(inbox) = lock(&self.live).inbox.clone() else { return };
        let (app, id, name, args) = (self.app.clone(), tool_call_id.to_string(), name.to_string(), args.clone());
        let context = self.browser_context_id(topic);
        tokio::spawn(async move {
            let outcome = pages::dispatch(&app, &name, args.clone(), &context).await.map(|result| opened_context(&name, result, &context));
            // A closed inbox is a turn that is over.
            let _ = inbox.send(TurnMessage::BrowserToolDone { id, name, args, outcome });
        });
    }

    fn dispatch_control_tool(&self, tool_call_id: &str, name: &str, args: &Value, topic: &Value) {
        let outcome = around::control_tool(self, name, args, topic);
        if let Some(inbox) = lock(&self.live).inbox.clone() {
            // A closed inbox is a turn that is over.
            let _ = inbox.send(TurnMessage::ControlToolDone { id: tool_call_id.to_string(), outcome });
        }
    }

    fn browser_context_id(&self, topic: &Value) -> String {
        context_of(topic)
    }

    fn mark_browser_navigated(&self, topic_id: &str) {
        lock(&super::router_state(&self.app).navigated).insert(topic_id.to_string());
    }

    fn clear_runtime_hold(&self, provider: &str) {
        match self.app.services.find::<ProviderHolds>() {
            Some(holds) => holds.clear_runtime_hold(provider),
            None => skipped("server-shared::ProviderHolds"),
        }
    }

    fn parse_codex_usage_limit(&self, error: &str) -> Option<Value> {
        serde_json::to_value(plan_limits::codex_limit(&self.app, error)?).ok()
    }

    fn parse_claude_usage_limit(&self, error: &str) -> Option<Value> {
        serde_json::to_value(parse_claude_usage_limit(error, self.now())?).ok()
    }

    fn set_provider_hold(&self, hold: Value) {
        let Some(holds) = self.app.services.find::<ProviderHolds>() else { return skipped("server-shared::ProviderHolds") };
        let request = HoldRequest {
            until_ms: hold["untilMs"].as_f64().unwrap_or_default(),
            window: hold["window"].as_str().unwrap_or_default(),
            reason: hold["reason"].as_str().unwrap_or_default(),
            provider: hold["provider"].as_str(),
        };
        holds.set_provider_hold(request, holds.now());
    }

    fn remember_codex_hold_login(&self) {
        plan_limits::remember_codex_login();
    }

    fn hold_label(&self, until_ms: &Value) -> String {
        until_ms.as_i64().map(iso_time).unwrap_or_default()
    }

    fn provider_hold_key(&self, provider: &str) -> String {
        topics_server_providers::registry::small::provider_hold_key(provider).unwrap_or(provider).to_string()
    }

    fn is_billing_failed(&self, error: &str) -> bool {
        topics_server_providers::registry::small::is_billing_failed_error(Some(error))
    }

    fn hold_for_billing_failure(&self, provider: &str) -> Value {
        let Some(holds) = self.app.services.find::<ProviderHolds>() else {
            skipped("server-shared::ProviderHolds");
            return Value::Null;
        };
        serde_json::to_value(holds.hold_for_billing_failure(provider, holds.now())).unwrap_or(Value::Null)
    }

    fn apply_usage_fallback(&self, error: &str, current: &str, topic: &Value) -> Option<(String, Value)> {
        plan_limits::fallback(&self.app, error, current, topic)
    }

    fn fallback_notice(&self, from: &str, to: &str) -> String {
        topics_server_providers::registry::small::fallback_notice(from, to)
    }

    fn trailing_fallback_notice(&self, error: &str) -> Option<String> {
        Some(topics_server_providers::registry::small::trailing_fallback_notice(error).to_string()).filter(|n| !n.is_empty())
    }

    fn nudge_resume_soon(&self) {
        resume_sweep_clock::nudge_resume_soon();
    }

    fn cancelled(&self, cause: &str, detail: Option<&str>) -> Value {
        let mut end = json!({ "end": "cancelled", "cause": cause });
        if let Some(detail) = detail {
            end["detail"] = detail.into();
        }
        end
    }

    /// Before the route answers: whoever sent the turn asks then whether it opened.
    fn record_turn_start(&self, session_key: &str, turn_id: &str, by_person: bool, key: &Value) {
        let Some(natives) = self.app.services.find::<NativeSubagents>() else {
            return skipped("server-native-agent::NativeSubagents (the start of a child's turn)");
        };
        if let Err(error) = around::blocking(|| natives.on_turn_start(session_key, turn_id, by_person, key.as_str())) {
            eprintln!("[subagent-native] {session_key}: the start of a turn was not recorded: {error}");
        }
    }

    fn record_turn_end(&self, session_key: &str, info: Value) {
        match self.app.services.find::<TurnEnds>() {
            Some(ends) => ends.record(session_key, info.clone()),
            None => skipped("server-chat::TurnEnds"),
        }
        if let Some(ledger) = self.ledger() {
            lock(&ledger).note_end(session_key, topics_server_chat::api::TurnEnd { stopped: info["cause"] == "user", awaits_human: false });
        }
        if let Some(ended) = self.turn_ends() {
            ended.announce(session_key);
        }
    }

    fn read_turn_end(&self, session_key: &str) -> Option<Value> {
        let (info, at) = self.app.services.find::<TurnEnds>()?.read(session_key)?;
        Some(json!({ "info": info, "atMs": at }))
    }

    fn classify_turn_error(&self, message: &str) -> Value {
        serde_json::to_value(topics_server_providers::core::stop_reason::classify_turn_error(message, None::<StopCause>)).unwrap_or(Value::Null)
    }

    fn is_machine_stop(&self, cause: Option<&str>) -> bool {
        cause.is_some_and(|c| abort_cause::machine_stop_tool_error(c).is_some())
    }

    fn is_acp_stop_reason(&self, end: &str) -> bool {
        matches!(end, "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled")
    }

    fn append_interrupted_verdict(&self, blocks: &[Value], text: &str, cause: &str) -> Value {
        let mut blocks = blocks.to_vec();
        interrupted_turn_block::append_interrupted_verdict(&mut blocks, text, cause, &iso_time(self.now()));
        Value::Array(blocks)
    }

    fn cancelled_notice(&self, info: &Value, _has_produced: bool, _resumes_by_itself: bool) -> Option<String> {
        let info: cancelled_notice::TurnEndInfo = serde_json::from_str(&info.to_string()).ok()?;
        cancelled_notice::cancelled_notice(&info).map(str::to_string)
    }

    fn outage_cut_picked_up(&self, _session_key: &str, _row_id: &str, _topic_id: Option<&str>) -> bool {
        false
    }

    fn outage_cut_not_resent(&self, cause: Option<&str>, blocks: &[Value], direct_answer: &dyn Fn() -> bool) -> bool {
        cancelled_notice::outage_cut_not_resent(&cause.map_or(Value::Null, Value::from), Some(blocks), direct_answer)
    }

    fn resumes_by_itself(&self, cause: Option<&str>, blocks: &[Value], direct_answer: &dyn Fn() -> bool) -> bool {
        cancelled_notice::resumes_by_itself(&cause.map_or(Value::Null, Value::from), Some(blocks), direct_answer)
    }

    fn abort_log_title(&self, info: &Value) -> String {
        let title = if info["cause"] == "user" { cancelled_notice::USER_ABORT_LOG_TITLE } else { cancelled_notice::STOP_PRESSED_LOG_TITLE };
        title.to_string()
    }

    fn readable_error(&self, error: &str) -> String {
        topics_server_shared::shared::error_text::readable_error_text(error)
    }

    fn row_carries_work(&self, row: &Value) -> bool {
        crashed_turn_notice::row_carries_work(Some(&crashed_row(row)))
    }

    fn send_failure_notice(&self, row: Option<&Value>, error: &str) -> Option<String> {
        crashed_turn_notice::send_failure_notice(row.map(crashed_row).as_ref(), error)
    }

    fn short_error_detail(&self, error: &str) -> String {
        crashed_turn_notice::short_error_detail(error)
    }

    fn find_plan_awaiting_approval(&self, blocks: &[Value]) -> Option<Value> {
        plan_approval::find_plan_awaiting_approval(blocks).map(|(id, text)| json!({ "toolCallId": id, "text": text }))
    }

    fn permission_mode(&self, autonomy: Option<&str>) -> Value {
        topics_server_shared::server::autonomy_mode::permission_mode_for_autonomy(autonomy).into()
    }

    fn should_ask_plan_approval(&self, reason: &str, permission_mode: &Value, plan: Option<&Value>) -> bool {
        plan_approval::should_ask_plan_approval(reason, permission_mode.as_str().unwrap_or_default(), plan.is_some())
    }

    fn plan_approval_schema(&self) -> Value {
        let words = topics_server_chat::ports::PlanWords {
            approve_label: "Approva ed esegui".into(),
            reject_label: "Rifiuta e riprova".into(),
            question: "Approvo questo piano?".into(), // allow-italian: text Bun stores
        };
        plan_approval::plan_approval_schema(&words)
    }

    fn tool_outcome_at_turn_end(&self, reason: &str, turn_end: Option<&Value>, error: Option<&str>) -> Value {
        let text = |name: &str| turn_end.and_then(|e| e[name].as_str());
        let outcome = tool_finalize_status::tool_outcome_at_turn_end(&Stops, reason, text("end"), text("cause"), error);
        let mut out = json!({ "status": outcome.status });
        if let Some(error) = outcome.error {
            out["error"] = error.into();
        }
        out
    }

    fn merge_reattached_row(&self, snapshot: &Value, current: Value) -> Value {
        merged(snapshot, &current, MergePhase::Final)
    }

    fn replayed_view(&self, snapshot: Option<&Value>, blocks: &[Value]) -> Value {
        Value::Array(reattach_merge::replayed_view(snapshot.map(snapshot_of).as_ref(), blocks))
    }

    fn derive_tool_detail(&self, name: &str, args: Option<&Value>, result: Option<&str>, failed: Option<bool>) -> Value {
        topics_server_shared::shared::tool_detail::derive_tool_detail(&Details, name, args, result, failed.unwrap_or(false)).unwrap_or(Value::Null)
    }

    fn failed_tool_text(&self, result: &str, name: Option<&str>) -> String {
        tool_finalize_status::failed_tool_text(result, name)
    }

    fn tools_suspend_soft_timer(&self, announced: usize, executing: usize, signals_exec_start: bool) -> bool {
        soft_timer_suspension::tools_suspend_soft_timer(announced as i64, executing as i64, signals_exec_start)
    }

    fn is_awaiting_human(&self, status: Option<&str>) -> bool {
        matches!(status, Some("waiting_for_input" | "waiting_for_approval"))
    }

    fn woken_banner(&self, source: &Value) -> Vec<Value> {
        topics_server_claude_code::turn::woken::woken_banner(true, source)
    }

    fn command_wake_banner(&self, process_exit: &Value) -> Vec<Value> {
        topics_server_claude_code::turn::woken::command_wake_banner(process_exit)
    }

    fn tool_times_of_row(&self, blocks_json: &Value, tool_calls_json: &Value) -> Value {
        let times = tool_call_times::tool_times_of_row(blocks_json.as_str(), tool_calls_json.as_str());
        Value::Object(times.into_iter().map(|(id, t)| (id, times_value(&t))).collect())
    }

    fn first_times(&self, on_timeline: Option<&Value>, adopted: Option<&Value>) -> Value {
        let of = |v: Option<&Value>| v.map(|v| tool_call_times::ToolTimes { started_at: v["startedAt"].as_f64(), ended_at: v["endedAt"].as_f64() });
        times_value(&tool_call_times::first_times(&[of(on_timeline), of(adopted)]))
    }

    fn is_automatic_wake(&self, body: &Value) -> bool {
        chat_turn_origin::is_automatic_wake(body)
    }

    fn is_nudge(&self, body: &Value) -> bool {
        chat_turn_origin::is_nudge(body)
    }

    fn answers_wake_row(&self, session_key: &str, resend_of: Option<&str>) -> bool {
        self.db("wake row", |db| Ok(user_row_marks::answers_wake_row(db, &Columns, session_key, resend_of))).unwrap_or(false)
    }

    fn extract_final_text(&self, message: &Value) -> Option<String> {
        topics_server_metering::money::turn_capture::extract_final_text(message)
    }

    fn native_result_text(&self, provider: &str, message: &Value) -> Option<String> {
        final_text_tail::native_result_text(Some(provider), Some(message))
    }

    fn missing_final_text(&self, content: &str, blocks: &[Value], final_text: Option<&str>) -> String {
        final_text_tail::missing_final_text(content, blocks, final_text)
    }

    fn capture_provider_usage(&self, message: &Value) -> Value {
        let usage = &message["usage"];
        let count = |names: [&str; 3]| names.iter().find_map(|n| usage[n].as_f64());
        let input = count(["input_tokens", "inputTokens", "prompt_tokens"]);
        let output = count(["output_tokens", "outputTokens", "completion_tokens"]);
        let cache = |name: &str| usage[name].as_f64().unwrap_or(0.0);
        let (read, written) = (cache("cacheRead"), cache("cacheCreation"));
        if [input.unwrap_or(0.0), output.unwrap_or(0.0), read, written].iter().all(|n| *n == 0.0) {
            return json!({});
        }
        let mut out = json!({});
        let number = |n: f64| serde_json::Number::from_f64(n).map_or(Value::Null, |_| json!(n as i64));
        if let Some(input) = input {
            out["usagePromptTokens"] = number(input);
            let long = cache("cacheCreation1h").min(written);
            out["cacheReadTokens"] = number(read.min(input));
            out["cacheCreationTokens"] = number(written - long);
            out["cacheCreation1hTokens"] = number(long);
        }
        if let Some(output) = output {
            out["usageCompletionTokens"] = number(output);
        }
        if let Some(model) = message["model"].as_str() {
            out["usageModel"] = model.into();
        }
        if let Some(usd) = usage["costUsd"].as_f64() {
            out["costCents"] = number((usd * 100.0).round());
        }
        out
    }

    fn undo_inline_mark(&self) {
        if let Some(rollback) = lock(&self.live).inline_mark.take() {
            self.prompt.inline_sent.rollback(rollback);
        }
    }

    fn human_wait_open(&self, tool_call_id: &str, at: i64) {
        lock(&self.live).wait.open(tool_call_id, at);
    }

    fn human_wait_close(&self, tool_call_id: &str, at: i64) {
        lock(&self.live).wait.close(tool_call_id, at);
    }

    fn human_wait_close_all(&self, at: i64) {
        lock(&self.live).wait.close_all(at);
    }

    fn human_wait_total_ms(&self) -> i64 {
        lock(&self.live).wait.total_ms()
    }

    fn empty_turn_usage(&self) -> Value {
        serde_json::to_value(TurnUsage::default()).unwrap_or(Value::Null)
    }

    fn accumulate_turn_usage(&self, live: &Value, call: &Value) -> Value {
        let previous = serde_json::from_str(&live.to_string()).unwrap_or_default();
        let call = serde_json::from_str(&call.to_string()).unwrap_or_default();
        serde_json::to_value(pricing::accumulate_turn_usage(previous, &call)).unwrap_or(Value::Null)
    }

    fn turn_usage_wire(&self, live: &Value) -> Value {
        let usage = serde_json::from_str(&live.to_string()).unwrap_or_default();
        serde_json::to_value(pricing::turn_usage_wire(&usage)).unwrap_or(Value::Null)
    }

    fn calls_cost_usd(&self, calls: &[Value], model: &str) -> Option<f64> {
        let calls: Vec<_> = calls
            .iter()
            .filter_map(|c| Some((serde_json::from_str(&c.to_string()).ok()?, c["model"].as_str().map(str::to_string))))
            .collect();
        pricing::model_price(model)?;
        Some(pricing::calls_cost_usd(&calls, model))
    }

    fn build_context_update(&self, tokens: f64, model: Option<&str>, fallback: Option<&str>, window: Option<f64>) -> Value {
        let window = window.or_else(|| {
            let model = model.or(fallback)?;
            self.provider()?.model_context_windows().get(model).copied()
        });
        json!({ "usage": { "used": tokens, "size": window.unwrap_or(200_000.0) }, "model": model.or(fallback), "estimated": window.is_none() })
    }

    fn background_of_turn(&self, session_key: &str, own_wake: Option<&str>) -> Value {
        use crate::wire::chat_around::wakes;
        let state = wakes::engine_background(&self.app, session_key);
        let card = if wakes::awaits_card(&self.app, session_key) { "running" } else { "none" };
        let command = background::command_wake(self, session_key, own_wake);
        let subagent = background::subagent_wake(self, session_key);
        let (work, wake_only) = goal_continuation::background_of_turn(state, false, command, subagent, card, wakes::server_waits(&self.app, session_key));
        json!({ "backgroundWork": work, "backgroundWakeOnly": wake_only })
    }

    fn on_chat_turn_end(&self, topic_id: &str, clean: bool) {
        match self.app.services.find::<crate::wire::review::ChatWiring>() {
            Some(previews) => previews.on_chat_turn_end(topic_id, clean),
            None => skipped("server-review::ChatPreviewWiring"),
        }
    }

    fn hook_chain(&self, session_key: &str) -> Value {
        around::hook_chain(self, session_key)
    }

    fn goal_on_turn_end(&self, turn: Value) {
        let Some(goals) = self.app.services.find::<GoalContinuation>() else { return skipped("server-chat-around::GoalContinuation") };
        let text = |name: &str| turn[name].as_str().unwrap_or_default().to_string();
        let flag = |name: &str| turn[name] == true;
        let info = GoalTurnEnd {
            session_key: text("sessionKey"),
            topic_id: text("topicId"),
            dispatched: flag("dispatched"),
            end: text("end"),
            cause: turn["cause"].as_str().map(str::to_string),
            discarded: flag("discarded"),
            pending_ask: flag("pendingAsk"),
            background_work: flag("backgroundWork"),
            background_wake_only: flag("backgroundWakeOnly"),
            from_human: flag("fromHuman"),
            woken: flag("woken"),
            used_tools: flag("usedTools"),
            last_assistant_text: text("lastAssistantText"),
        };
        lock(&self.live).goal = Some(tokio::spawn(async move { goals.on_turn_end(info).await }));
    }

    fn reconcile_declared_wait(&self, session_key: &str, request: Value) -> bool {
        let topic_id = request["topicId"].as_str().unwrap_or_default();
        let report = request["report"].as_str().unwrap_or_default();
        let by_person = request["byPerson"] == true;
        let started_at_ms = request["startedAtMs"].as_i64().unwrap_or_default();
        let done = self.db("declared wait", |db| {
            let wait = declared_wait::reconcile_declared_wait(db, &AskPictures, topic_id, report, by_person, started_at_ms)?;
            let questions = if wait.changed { Some(open_questions::list_open_questions(db, &AskPictures, topic_id)?) } else { None };
            let ask = wait.ask_agent && !declared_wait::already_asked_to_pin(db, session_key)?;
            Ok((questions, ask))
        });
        let Some((questions, ask)) = done else { return false };
        if let Some(questions) = questions {
            self.publish(json!({ "type": "open-questions:updated", "topicId": topic_id, "questions": questions }));
        }
        ask
    }

    fn run_turn_end_hook(&self, event: Value) {
        let Some(hooks) = self.app.services.find::<LifecycleHooks>() else { return skipped("server-shared::LifecycleHooks") };
        let (goal, inbox) = {
            let mut live = lock(&self.live);
            (live.goal.take(), live.inbox.clone())
        };
        let Some(inbox) = inbox else { return };
        tokio::spawn(async move {
            let payload = event.as_object().cloned().unwrap_or_default();
            let answer = hooks.run("turn-end", &payload).await;
            let mut verdict = json!({ "ok": answer.ok });
            if let Some(reason) = answer.reason {
                verdict["reason"] = reason.into();
            }
            if let Some(text) = answer.continue_with {
                verdict["continueWith"] = text.into();
            }
            if let Some(asked_by) = answer.asked_by {
                verdict["askedBy"] = json!(asked_by);
            }
            // One turn per turn end: the hook yields only when the goal loop bought one.
            let goal_bought = match goal {
                Some(outcome) => outcome.await.is_ok_and(|o| goal_bought_turn(&o)),
                None => false,
            };
            let _ = inbox.send(TurnMessage::HookVerdict { verdict, goal_bought_turn: goal_bought });
        });
    }

    fn continue_after_turn_end_hook(&self, request: Value) {
        let text = |name: &str| request[name].as_str().map(str::to_string);
        let flag = |name: &str| request[name] == true;
        let input = HookContinuationInput {
            session_key: text("sessionKey").unwrap_or_default(),
            subagent_chat: flag("subagentChat"),
            text: text("text").unwrap_or_default(),
            chain_length: request["chainLength"].as_u64().unwrap_or(0) as usize,
            turn_last_row_id: text("turnLastRowId"),
            ended_cleanly: flag("endedCleanly"),
            pending_ask: flag("pendingAsk"),
            goal_owns_turn: flag("goalOwnsTurn"),
        };
        let (app, asked_by) = (self.app.clone(), Some(request["askedBy"].clone()).filter(Value::is_object));
        tokio::spawn(async move {
            let db = app.ctx.db.clone();
            continue_after_turn_end_hook(&input, &db, Arc::new(Columns), &around::Resender { app, decided_on: input.turn_last_row_id.clone(), asked_by }).await;
        });
    }

    fn checkpoints_enabled(&self) -> bool {
        around::checkpoints_enabled(self)
    }

    fn capture_turn_checkpoint(&self, project_path: &str, session_key: &str, label: &str) {
        // Not awaited: a slow git never delays the end of the turn.
        match around::checkpoint(&self.app, project_path, session_key, label, "after") {
            Ok(task) => {
                let key = session_key.to_string();
                tokio::spawn(async move {
                    if let Ok(Err(error)) = task.await {
                        eprintln!("[Chat] end-of-turn checkpoint failed for {key}: {error}");
                    }
                });
            }
            Err(error) => eprintln!("[solo] {error}"),
        }
    }
}

fn marker_value(m: &topics_server_db::compaction_markers::Marker) -> Value {
    json!({
        "id": m.id, "topicId": m.topic_id, "sessionKey": m.session_key, "afterMessageId": m.after_message_id,
        "trigger": m.trigger, "preTokens": m.pre_tokens, "postTokens": m.post_tokens, "createdAt": m.created_at,
    })
}

fn crashed_row(row: &Value) -> crashed_turn_notice::CrashedTurnRow {
    let text = |names: [&str; 2]| names.iter().find_map(|n| row[n].as_str().map(str::to_string));
    crashed_turn_notice::CrashedTurnRow {
        content: row["content"].as_str().unwrap_or_default().to_string(),
        tool_calls_json: text(["toolCallsJson", "tool_calls"]),
        blocks_json: text(["blocksJson", "blocks"]),
    }
}

fn times_value(times: &tool_call_times::ToolTimes) -> Value {
    let mut out = json!({});
    if let Some(at) = times.started_at {
        out["startedAt"] = at.into();
    }
    if let Some(at) = times.ended_at {
        out["endedAt"] = at.into();
    }
    out
}

#[cfg(test)]
mod quota_tests {
    use axum::http::HeaderMap;

    use super::*;

    /// The frames of a turn ask the server for their share: the reading answers.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_frames_figures_are_priced_by_the_last_reading() {
        let app = crate::wire::nodes::test_app("quota-frame");
        crate::wire::metering::money::quota_fixture::priced_chats(&app).await;
        let ports = Ports::new(app, HeaderMap::new(), None, false, false).expect("ports");
        let figures = json!({ "timestamp": iso_time(topics_server_core::js::now_ms()), "model": "claude-opus-5-5", "usagePromptTokens": 50_000, "usageCompletionTokens": 500 });
        let pct = StreamPorts::quota_pct(&ports, &figures, Some("topics")).expect("a priced frame");
        assert!(pct > 0.0, "{pct}");
        assert_eq!(StreamPorts::quota_pct(&ports, &figures, Some("claude")), None, "billed on a key");
    }
}

/// `resolveContextIdForTopic`: the pane the chat already has, or one named after it.
fn context_of(topic: &Value) -> String {
    topic["browserState"]["contextId"].as_str().or_else(|| topic["id"].as_str()).unwrap_or_default().to_string()
}

/// A `browser_open` that opened something says which context it moved (BROWSER-CHAT-05).
fn opened_context(tool: &str, mut result: Value, context: &str) -> Value {
    if let Some(fields) = result.as_object_mut().filter(|r| tool == "browser_open" && !r.contains_key("error")) {
        fields.insert("contextId".into(), context.into());
    }
    result
}

#[cfg(test)]
mod browser_tool_tests {
    use axum::http::HeaderMap;

    use super::*;

    /// The browser tool of an SDK provider runs on the pane of its chat and its end comes back to the turn.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_browser_tool_of_an_sdk_provider_runs_and_reports_to_its_turn() {
        let app = crate::wire::nodes::test_app("sdk-browser-tool");
        let ports = Ports::new(app, HeaderMap::new(), None, false, false).expect("ports");
        let (inbox, mut turn) = tokio::sync::mpsc::unbounded_channel();
        lock(&ports.live).inbox = Some(inbox);
        assert!(!StreamPorts::runs_browser_tools_itself(&ports, "openai"));
        assert!(StreamPorts::runs_browser_tools_itself(&ports, "claude-code"));
        let offered = topics_server_chat_api::ports::IntakePort::passthrough_tools(&ports, true);
        let names: Vec<&str> = offered.iter().filter_map(|t| t["name"].as_str()).collect();
        assert!(names.contains(&"browser_open") && names.contains(&"browser_upload"), "{names:?}");
        let topic = json!({ "id": "b", "browserState": { "contextId": "pane-7" } });
        assert_eq!(StreamPorts::browser_context_id(&ports, &topic), "pane-7");
        // Refused on its input: no browser is started.
        StreamPorts::dispatch_browser_tool(&ports, "t1", "browser_act", &json!({}), &topic);
        let message = tokio::time::timeout(std::time::Duration::from_secs(10), turn.recv()).await.expect("in time");
        let Some(TurnMessage::BrowserToolDone { id, name, outcome, .. }) = message else { panic!("{message:?}") };
        assert_eq!((id.as_str(), name.as_str()), ("t1", "browser_act"));
        let said = match outcome {
            Ok(result) => result["error"].to_string(),
            Err(message) => message,
        };
        assert!(!said.is_empty() && !said.contains("not wired"), "{said}");
    }
}
