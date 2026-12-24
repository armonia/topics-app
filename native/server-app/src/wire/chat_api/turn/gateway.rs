//! The reply of an edit or a regeneration: the provider's HTTP stream read by
//! the gateway consumer, which writes the row and feeds the client.

use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::http::HeaderMap;
use serde_json::{json, Value};
use tokio::sync::{mpsc, watch};
use topics_server_chat_api::api::{next_of, sse_body, ProviderEvent, TurnMessage, TurnScope};
use topics_server_chat_api::intake::{gateway_done, gateway_stream_end, GatewayTools};
use topics_server_chat_api::ports::{IntakePort, StreamPorts};
use topics_server_chat_around::gateway_sse_consumer::{GatewayOptions, GatewaySseProcessor};
use topics_server_chat_around::ports::{ChunkSource, GatewayHost, MessageUpdate};
use topics_server_prompt::EndStreamOpts;
use topics_server_providers::HttpStream;

use super::around;
use super::ports::{lock, Ports};
use crate::App;

struct Chunks(HttpStream);

impl ChunkSource for Chunks {
    async fn next_chunk(&mut self) -> Result<Option<Vec<u8>>, String> {
        next_of(&mut self.0.body).await.transpose().map_err(|e| e.to_string())
    }
}

/// What the end of a piped reply means.
enum Then {
    /// An edit or a regeneration (`edit.ts`).
    Regenerated,
    /// The HTTP fallback of `POST /api/chat` (`chat-fallback.ts`).
    Chat(Box<TurnScope>),
}

struct Reply {
    ports: Arc<Ports>,
    session_key: String,
    topic_id: Option<String>,
    row_id: String,
    client: Option<mpsc::UnboundedSender<Vec<u8>>>,
    then: Then,
    /// The text so far, shared with the tool events beside the consumer.
    content: Arc<Mutex<String>>,
}

impl Reply {
    fn send(&self, chunk: &[u8]) {
        if let Some(client) = &self.client {
            // A reader that went away changes nothing for the row.
            let _ = client.send(chunk.to_vec());
        }
    }

    fn over(&self, outcome: Value) {
        if let Some(topic_id) = &self.topic_id {
            around::turn_ended(&self.ports.app, topic_id, &outcome);
            IntakePort::update_unread_count(&*self.ports, topic_id);
        }
    }
}

impl GatewayHost for Reply {
    async fn forward_to_client(&mut self, chunk: &[u8]) -> Result<(), String> {
        self.send(chunk);
        Ok(())
    }

    async fn close_client(&mut self) -> Result<(), String> {
        self.client = None;
        Ok(())
    }

    fn is_client_disconnected(&self) -> bool {
        self.client.as_ref().is_none_or(mpsc::UnboundedSender::is_closed)
    }

    fn write_extra(&mut self, payload: &str) {
        self.send(payload.as_bytes());
    }

    fn broadcast_to_all(&mut self, frame: Value) {
        self.ports.publish(frame);
    }

    fn broadcast_to_topic_subscribers(&mut self, _topic_id: &str, frame: Value) {
        self.ports.publish(frame);
    }

    fn update_stream_content(&mut self, session_key: &str, content: &str, thinking: &str) {
        content.clone_into(&mut lock(&self.content));
        self.ports.prompt.streams().update_stream_content(self.ports.now(), session_key, content, thinking);
    }

    fn update_last_message(&mut self, session_key: &str, update: MessageUpdate, row_id: &str) {
        update.content.clone_into(&mut lock(&self.content));
        let mut patch = json!({ "content": update.content });
        if let Some(thinking) = update.thinking {
            patch["thinking"] = thinking.into();
        }
        if let Some(reason) = update.end_reason {
            patch["partial"] = false.into();
            patch["streamedAt"] = Value::Null;
            patch["endReason"] = reason.into();
        }
        StreamPorts::update_message(&*self.ports, session_key, patch, Some(row_id));
    }

    fn end_stream(&mut self, session_key: &str) {
        self.ports.thread("end stream", |t| Ok(self.ports.prompt.streams().end_stream(t, session_key, &EndStreamOpts::default())));
    }

    fn is_streaming(&self, session_key: &str) -> bool {
        self.ports.prompt.streams().is_streaming(session_key).is_some()
    }

    fn add_tool_call(&mut self, session_key: &str, tool_call: &Value, row_id: &str) {
        StreamPorts::add_tool_call(&*self.ports, session_key, tool_call.clone(), row_id);
    }

    fn update_tool_call_result(&mut self, session_key: &str, tool_call_id: &Value, result: &Value, row_id: &str) {
        let (Some(id), result) = (tool_call_id.as_str(), result.as_str().map_or_else(|| result.to_string(), str::to_string)) else { return };
        IntakePort::update_tool_call_result(&*self.ports, session_key, id, &result, row_id);
    }

    fn on_done(&mut self, partial_message_id: &str) {
        match &self.then {
            Then::Chat(scope) => {
                let content = lock(&self.content).clone();
                gateway_done(&*self.ports, scope, partial_message_id, &content);
            }
            Then::Regenerated => {
                let mut frame = json!({ "type": "stream:end", "sessionKey": self.session_key, "messageId": partial_message_id });
                if let Some(topic) = &self.topic_id {
                    frame["topicId"] = topic.as_str().into();
                }
                self.ports.publish(frame);
                self.over(json!({ "turnId": partial_message_id, "outcome": "done" }));
            }
        }
    }

    fn on_stream_end(&mut self) {
        match &self.then {
            Then::Chat(scope) => gateway_stream_end(&*self.ports, scope, &self.row_id),
            Then::Regenerated => self.over(json!({})),
        }
    }
}

/// The body the client reads while the reply is written on `row_id`.
pub(in crate::wire::chat_api) fn pipe(
    app: Arc<App>,
    session_key: String,
    topic_id: Option<String>,
    row_id: String,
    http: HttpStream,
    stop: watch::Sender<bool>,
) -> Result<Body, String> {
    let ports = Ports::new(app, HeaderMap::new(), None, false, false)?;
    if let Some(topic_id) = &topic_id {
        around::turn_started(&ports.app, topic_id, false, false);
    }
    let (client, body) = mpsc::unbounded_channel();
    let options = GatewayOptions::new(&session_key, topic_id.as_deref(), &row_id);
    let reply = Reply { ports: Arc::new(ports), session_key, topic_id, row_id, client: Some(client), then: Then::Regenerated, content: Arc::default() };
    tokio::spawn(async move {
        GatewaySseProcessor::new(reply, options).consume_gateway(Chunks(http), stop).await;
    });
    Ok(sse_body(body))
}

/// The reply of a chat turn on the HTTP fallback, with the tool events that
/// arrive over the provider's socket beside it.
pub(super) fn fallback_pipe(ports: Ports, scope: TurnScope, row_id: String, http: HttpStream, mut events: mpsc::UnboundedReceiver<TurnMessage>) -> Body {
    let ports = Arc::new(ports);
    let session_key = scope.session_key.clone();
    let topic_id = scope.matched_topic.as_ref().and_then(|t| t["id"].as_str()).map(str::to_string);
    let (client, body) = mpsc::unbounded_channel();
    let options = GatewayOptions::new(&session_key, topic_id.as_deref(), &row_id);
    let content: Arc<Mutex<String>> = Arc::default();
    let reply = Reply {
        ports: ports.clone(),
        session_key: session_key.clone(),
        topic_id: topic_id.clone(),
        row_id: row_id.clone(),
        client: Some(client),
        then: Then::Chat(Box::new(scope)),
        content: content.clone(),
    };
    let (stop, _) = watch::channel(false);
    tokio::spawn(async move {
        let tools = GatewayTools { port: &*ports, session_key: &session_key, topic_id: topic_id.map(Value::from), partial_id: &row_id };
        let mut processor = GatewaySseProcessor::new(reply, options);
        let consumed = processor.consume_gateway(Chunks(http), stop.clone());
        tokio::pin!(consumed);
        loop {
            tokio::select! {
                () = &mut consumed => break,
                Some(message) = events.recv() => match message {
                    TurnMessage::Provider(ProviderEvent::ToolStart { id, name, args }) => {
                        let offset = lock(&content).encode_utf16().count();
                        tools.tool_start(&id, &name, args, offset);
                    }
                    TurnMessage::Provider(ProviderEvent::ToolUpdate { id, partial }) => tools.tool_update(&id, &partial),
                    TurnMessage::Provider(ProviderEvent::ToolResult { id, result, .. }) => tools.tool_result(&id, &result),
                    TurnMessage::ExternalAbort => drop(stop.send(true)),
                    // Text comes from the body; the other callbacks are its own.
                    TurnMessage::Barrier(done) | TurnMessage::Shutdown(done) => drop(done.send(())),
                    _ => {}
                },
            }
        }
    });
    sse_body(body)
}
