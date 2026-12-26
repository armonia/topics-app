//! `history-source.ts`: the app's stored rows as the rehydration reads them.
//! They are loaded with their blocks: a native row keeps its tool calls there.

use serde_json::Value;

use super::history_rehydrate::PersistedTurn;
use super::text::string_of;

/// The turn a steered row joined (the `steered` block).
fn steered_into(blocks: &Value) -> Option<String> {
    blocks.as_array()?.iter().find(|b| b["kind"] == "steered")?["into"].as_str().map(str::to_owned)
}

/// The rows of `loadActiveThread` as `nativeHistorySource` maps them.
pub fn persisted_turns(rows: &[Value]) -> Vec<PersistedTurn> {
    rows.iter()
        .map(|m| {
            let content = match &m["content"] {
                Value::String(s) => s.clone(),
                Value::Null => String::new(),
                other => string_of(Some(other)),
            };
            PersistedTurn {
                content,
                tool_calls: m["toolCalls"].as_array().cloned(),
                steered_into: steered_into(&m["blocks"]),
                ..PersistedTurn::from_value(m)
            }
        })
        .collect()
}
