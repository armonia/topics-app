//! `server/routes/chat-failure.ts`: closes the row of a turn that could not be driven.

use serde_json::{json, Value};

use super::js::object;
use super::ChatStream;

/// The row's blocks with the verdict at the end; `None` when the column cannot
/// be read, so it is left as it is.
fn append_error_block(row: Option<&Value>, text: &str) -> Option<Value> {
    let verdict = json!({ "kind": "error", "text": text });
    let Some(json) = row.and_then(|r| r["blocksJson"].as_str()).filter(|j| !j.is_empty()) else { return Some(json!([verdict])) };
    match serde_json::from_str::<Value>(json) {
        Ok(Value::Array(mut blocks)) => {
            blocks.push(verdict);
            Some(Value::Array(blocks))
        }
        _ => None,
    }
}

impl ChatStream {
    /// `closeTurnWithFailure`: `sendChat` rejected or the turn never started.
    /// Returns the text for the SSE, always.
    pub fn close_turn_with_failure(&mut self, error: &str) -> String {
        let ports = self.ports.clone();
        let session_key = self.input.session_key.clone();
        let row_id = self.row_id.clone();
        ports.stop_turn_body(&row_id);
        // Without an end a headless driver reads the default `end_turn`: a card whose turn never
        // started counted as delivered. One written already, a person's Stop, is the real one.
        if ports.read_turn_end(&session_key).is_none_or(|end| end["atMs"].as_i64().is_none_or(|at| at < self.request_start_ms)) {
            let mut end = ports.classify_turn_error(error);
            super::js::spread(&mut end, &object([("turnId", self.turn_id.clone().map_or(Value::Null, Value::String))]));
            ports.record_turn_end(&session_key, end);
        }
        ports.end_stream(&session_key, &row_id, &[]);
        let row = ports.read_row_body(&row_id);
        let notice = ports.send_failure_notice(row.as_ref(), error);
        let verdict = format!("Non sono riuscito ad avviare il turno: {}", ports.short_error_detail(error));
        // The row is read by id and written as the last one: check they are the same.
        if ports.last_message_id(&session_key).as_deref() == Some(row_id.as_str()) {
            let blocks = append_error_block(row.as_ref(), &verdict).unwrap_or(Value::Null);
            let content = notice.clone().filter(|n| !n.is_empty()).map_or(Value::Null, Value::String);
            // A row that carries work keeps its content; only the live flag falls.
            ports.update_message(
                &session_key,
                object([("content", content), ("blocks", blocks), ("clearsPartial", json!(true)), ("endReason", json!("error"))]),
                None,
            );
        } else {
            ports.close_row_as_error(&row_id);
        }
        let wire = notice.unwrap_or_else(|| format!("⚠️ {verdict}"));
        if let Some(topic) = self.topic.clone() {
            let frame = self.frame("stream:error", [("error", json!(wire))]);
            ports.broadcast_all(frame);
            let end = self.frame("stream:end", [("messageId", json!(row_id))]);
            ports.broadcast_all(end);
            ports.end_turn_attention(&topic, json!({ "messageId": row_id, "reason": "error", "error": wire, "dispatched": self.input.board_agent_turn }), Value::Null);
            ports.finalize_turn_activity(&topic, None);
        }
        wire
    }
}
