//! `POST /api/chat`, `/api/chat/abort` and `/api/chat/steer`, part: the turn engine.
//!
//! These three routes are still answered 501. The engine is sewn inside
//! `server-chat-api` (`drive_turn` drives a `ChatStream` through `StreamSeam`),
//! but `IntakePort` and `StreamPorts` are not implemented: a turn needs services
//! nobody has put in the registry yet, and none of them may be faked.
//!
//! - `server-providers`: `Registry` (which provider answers, and the send).
//! - `server-prompt`: `ThreadPorts` and the stream registry (every message row),
//!   the context envelope.
//! - `server-chat`: turn ledger, steer, body persist and flush, turn gate.
//! - `server-hub`: the frames to the windows.
//!
//! What is here is the provider side of the seam, ready for the route.

use std::sync::Arc;

use axum::Router;
use serde_json::{json, Value};
use tokio::sync::mpsc::UnboundedSender;
use topics_server_chat_api::api::{ProviderEvent, TurnMessage};
use topics_server_core::Ctx;
use topics_server_providers::{Handler, StreamEvent};

use crate::App;

pub(super) fn install(_app: &Arc<App>) {}

pub(super) fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

pub(super) fn start(_app: &Arc<App>) {}

/// A provider's payload as the JSON Bun passes around. (A macro: this crate does not name `serde`.)
macro_rules! wire {
    ($value:expr) => {
        serde_json::to_value($value).unwrap_or(Value::Null)
    };
}

/// One provider callback as the turn engine reads it.
fn turn_event(event: StreamEvent) -> ProviderEvent {
    match event {
        StreamEvent::TextDelta { text, .. } => ProviderEvent::TextDelta(text),
        StreamEvent::ThinkingDelta { text } => ProviderEvent::ThinkingDelta(text),
        StreamEvent::ThinkingStart => ProviderEvent::ThinkingStart,
        StreamEvent::ThinkingEnd => ProviderEvent::ThinkingEnd,
        StreamEvent::ToolStart { tool_call_id, name, args } => ProviderEvent::ToolStart { id: tool_call_id, name, args: args.map(Value::Object) },
        StreamEvent::ToolExecStart { tool_call_id } => ProviderEvent::ToolExecStart { id: tool_call_id },
        StreamEvent::ToolUpdate { tool_call_id, partial_result } => ProviderEvent::ToolUpdate { id: tool_call_id, partial: partial_result },
        StreamEvent::ToolArgsUpdate { tool_call_id, args, partial } => ProviderEvent::ToolArgsUpdate { id: tool_call_id, args: Value::Object(args), partial: partial.unwrap_or(false) },
        StreamEvent::ToolActivity { .. } => ProviderEvent::ToolActivity,
        StreamEvent::Retry(info) => ProviderEvent::Retry(wire!(info)),
        // Bun's route has no `onRefused`: the reason comes back as the turn's end.
        StreamEvent::Refused { .. } => ProviderEvent::ToolActivity,
        StreamEvent::ToolResult { tool_call_id, result, is_error } => ProviderEvent::ToolResult { id: tool_call_id, result, is_error: is_error.unwrap_or(false) },
        StreamEvent::ToolUsage { tool_call_id, usage } => ProviderEvent::ToolUsage { id: tool_call_id, usage: wire!(usage) },
        StreamEvent::SubAgentUpdate { parent_tool_call_id, snapshot } => ProviderEvent::SubAgentUpdate { parent_id: parent_tool_call_id, snapshot: wire!(snapshot) },
        StreamEvent::UserInputRequired { tool_call_id, schema, .. } => ProviderEvent::UserInputRequired { id: tool_call_id, schema: wire!(schema) },
        StreamEvent::Compaction { marker } => ProviderEvent::Compaction(wire!(marker)),
        StreamEvent::CommandAnswer(answer) => ProviderEvent::CommandAnswer(wire!(answer)),
        StreamEvent::ContextSize { tokens, model, window_tokens } => ProviderEvent::ContextSize { tokens, model, window: window_tokens },
        StreamEvent::CallUsage { usage } => ProviderEvent::CallUsage(wire!(usage)),
        StreamEvent::Plan { steps } => ProviderEvent::Plan(wire!(steps)),
        StreamEvent::Done { message } => ProviderEvent::Done(message.map_or_else(|| json!({}), |m| wire!(m))),
        StreamEvent::Error { error } => ProviderEvent::Error(error),
        StreamEvent::Aborted { message } => ProviderEvent::Aborted(message.map_or_else(|| json!({}), |m| wire!(m))),
    }
}

/// The handler a provider is given: it only queues, the turn's own task writes.
#[allow(dead_code)] // Used by the route once its ports exist.
pub(super) fn provider_handler(inbox: UnboundedSender<TurnMessage>) -> Handler {
    Arc::new(move |event| {
        // A closed inbox is a turn that is over: a late event has no row to go to.
        let _ = inbox.send(TurnMessage::Provider(turn_event(event)));
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_text_piece_reaches_the_turn_in_order() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let handler = provider_handler(tx);
        for piece in ["one ", "two ", "two "] {
            handler.event(StreamEvent::TextDelta { text: piece.into(), full_text: String::new() });
        }
        let mut got = Vec::new();
        while let Ok(TurnMessage::Provider(ProviderEvent::TextDelta(text))) = rx.try_recv() {
            got.push(text);
        }
        assert_eq!(got, ["one ", "two ", "two "]);
    }
}
