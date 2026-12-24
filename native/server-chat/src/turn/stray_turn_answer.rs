//! `lib/stray-turn-answer.ts`: the answer of a turn nobody followed still
//! reaches its row.

use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, Connection, OptionalExtension};

use super::js_values::{date_parse, kind, trim};
use crate::ports::StrayRows;

#[derive(Debug, Clone, PartialEq)]
pub struct StrayAnswer {
    pub session_key: String,
    /// The final prose of the turn's conversation.
    pub text: String,
    /// When the broker created the turn's store, when known.
    pub started_at: Option<i64>,
}

/// The text of the last assistant message after its last tool call; `None`
/// when the conversation ends on a tool result or with no text.
pub fn final_text_of_history(history: &Value) -> Option<String> {
    let last = history.as_array()?.last()?;
    if last.get("role").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    let content = last.get("content")?;
    let text = match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => {
            let type_of = |b: &Value| b.get("type").and_then(Value::as_str).map(str::to_string);
            let from = blocks.iter().rposition(|b| type_of(b).as_deref() == Some("tool_use")).map_or(0, |i| i + 1);
            blocks[from..]
                .iter()
                .filter(|b| type_of(b).as_deref() == Some("text"))
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .collect()
        }
        _ => return None,
    };
    (!trim(&text).is_empty()).then_some(text)
}

type Sink = Arc<dyn Fn(&StrayAnswer) -> Result<(), String> + Send + Sync>;

/// Clones share the sink the chat route installs.
#[derive(Clone, Default)]
pub struct StrayAnswers {
    sink: Arc<Mutex<Option<Sink>>>,
}

impl StrayAnswers {
    pub fn set_sink(&self, sink: Option<Sink>) {
        *super::lock(&self.sink) = sink;
    }

    /// Never fails: the next turn must start whatever happens here.
    pub fn deliver(&self, answer: &StrayAnswer) {
        let sink = super::lock(&self.sink).clone();
        let Some(sink) = sink.filter(|_| !trim(&answer.text).is_empty()) else { return };
        if let Err(error) = sink(answer) {
            eprintln!("[native] {}: the answer of the turn nobody followed was not written: {error}", answer.session_key);
        }
    }
}

/// Writes the adopted turn's missing final text on its row; the row id, or
/// `None` when nothing was written.
pub fn write_stray_answer(db: &Connection, rows: &mut dyn StrayRows, answer: &StrayAnswer) -> Result<Option<String>, String> {
    let row = db
        .query_row(
            "SELECT id, timestamp, end_reason FROM messages
              WHERE session_key = ?1 AND role = 'assistant' AND COALESCE(partial, 0) = 0
                AND (latency_ms IS NOT NULL OR COALESCE(end_reason, '') <> 'done')
              ORDER BY sort_order DESC LIMIT 1",
            params![answer.session_key],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((id, timestamp, end_reason)) = row else { return Ok(None) };
    if !matches!(end_reason.as_deref(), Some("closed-outside" | "cut-by-restart")) {
        return Ok(None);
    }
    let row_since = date_parse(timestamp.as_deref().unwrap_or(""));
    if matches!((answer.started_at, row_since), (Some(started), Some(since)) if started < since) {
        return Ok(None);
    }
    let Some(message) = rows.message_by_id(&id) else { return Ok(None) };
    let mut blocks = message.get("blocks").and_then(Value::as_array).cloned().unwrap_or_default();
    let content = message.get("content").and_then(Value::as_str).unwrap_or("");
    let extra = rows.missing_final_text(content, &blocks, &answer.text);
    if extra.is_empty() {
        return Ok(None);
    }
    match blocks.last_mut().filter(|b| kind(b) == "text") {
        Some(last) => {
            let text = format!("{}{extra}", last.get("text").and_then(Value::as_str).unwrap_or(""));
            last["text"] = json!(text);
        }
        None => blocks.push(json!({ "kind": "text", "text": extra })),
    }
    rows.update_last_message(&answer.session_key, json!({ "content": format!("{content}{extra}"), "blocks": blocks }), &id)?;
    if let Some(topic) = rows.topic_id_of_session(&answer.session_key) {
        rows.announce_thread_changed(&topic, &answer.session_key);
    }
    Ok(Some(id))
}
