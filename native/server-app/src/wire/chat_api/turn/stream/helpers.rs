//! What the writes of a turn share: codecs, row snapshots, tool patches.

use std::sync::Arc;

use serde_json::{json, Map, Value};
use topics_server_chat::turn::shared_message_blob::decode_col;
use topics_server_chat_api::ports::{StreamPorts};
use topics_server_chat_around::ports::{AbortCauses, RowCodec};
use topics_server_chat_around::reattach_merge::{self, MergePhase, ReattachProduced, RowSnapshot};
use topics_server_core::rusqlite::types::ValueRef;
use topics_server_fleet::api::commands::{Commands};
use topics_server_prompt::{Message};
use topics_server_providers::{AbortReason};
use topics_server_shared::server::{abort_cause};

use super::super::ports::{lock, skipped, Ports};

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

/// The pane the chat already has, or one named after it.
pub(super) fn context_of(topic: &Value) -> String {
    let named = topic["browserState"]["contextId"].as_str().filter(|c| !c.is_empty());
    named.or_else(|| topic["id"].as_str()).unwrap_or_default().to_string()
}

/// A `browser_open` that opened something says on which context (BROWSER-CHAT-05).
pub(super) fn opened_context(tool: &str, mut result: Value, context: &str) -> Value {
    if let Some(fields) = result.as_object_mut().filter(|r| tool == "browser_open" && !r.contains_key("error")) {
        fields.insert("contextId".into(), context.into());
    }
    result
}

pub(super) struct Stops;

impl AbortCauses for Stops {
    fn machine_stop_tool_error(&self, cause: &str) -> Option<String> {
        abort_cause::machine_stop_tool_error(cause).map(str::to_string)
    }
}

impl Ports {
    /// The registry of processes; a shell it does not hear of is a missing row, not a failed turn.
    pub(super) fn commands(&self) -> Option<Arc<Commands>> {
        let commands = self.app.services.find::<Commands>();
        if commands.is_none() {
            skipped("server-fleet::Commands (background shells)");
        }
        commands
    }
}

pub(in crate::wire::chat_api::turn) fn abort_reason(cause: &str) -> AbortReason {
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
    pub(super) fn mirrored_call(&self, write: impl FnOnce() -> bool) {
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

pub(super) struct Details;

impl topics_server_shared::ports::ToolDetailDeps for Details {
    fn batch_edit_unified_diff(&self, edits: &[Value]) -> Result<String, String> {
        Ok(topics_server_worktrees::git::batch_edit_unified_diff(edits))
    }

    fn task_tool_call(&self, _name: &str, _args: Option<&Value>, _result: Option<&str>) -> Option<Value> {
        None
    }
}

pub(super) fn map(value: Value) -> Message {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

/// The calls kept on a row, changed in place.
pub(in crate::wire::chat_api::turn) fn patch_tool_calls(ports: &Ports, session_key: &str, row_id: &str, change: impl FnOnce(&mut Vec<Value>)) {
    let row = ports.thread("tool calls of a row", |t| t.get_message_by_id(row_id)).flatten();
    let mut calls = row.and_then(|r| r.get("toolCalls").and_then(Value::as_array).cloned()).unwrap_or_default();
    change(&mut calls);
    let updates = map(json!({ "toolCalls": calls }));
    ports.thread("write tool calls", |t| t.update_last_message(session_key, &updates, Some(row_id)));
}

/// Merges a patch into one tool call; a `null` removes the key.
pub(in crate::wire::chat_api::turn) fn patch_tool(ports: &Ports, session_key: &str, tool_call_id: &str, patch: Value, row_id: Option<&str>) {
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

pub(super) fn snapshot_of(row: &Value) -> RowSnapshot {
    let text = |name: &str| row[name].as_str().map(str::to_string);
    RowSnapshot { content: text("content").unwrap_or_default(), thinking: text("thinking"), tool_calls_json: text("toolCallsJson"), blocks_json: text("blocksJson") }
}

pub(super) fn merged(snapshot: &Value, current: &Value, phase: MergePhase) -> Value {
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
