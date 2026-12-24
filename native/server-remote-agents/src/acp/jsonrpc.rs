//! The ACP wire: JSON-RPC 2.0, one message per line (`acp/jsonrpc.ts`). It
//! knows nothing of providers or chats: lines in, lines out.

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use crate::util::lock;

pub const METHOD_NOT_FOUND: i64 = -32601;
pub const INTERNAL_ERROR: i64 = -32603;

#[derive(Debug, Clone, PartialEq)]
pub struct RpcError {
    /// `None`: the connection closed, no error came from the other end.
    pub code: Option<i64>,
    pub message: String,
}

type Answer = Result<Value, RpcError>;

/// What the peer asks of whoever owns it. Called from the reading task, in order.
pub trait Incoming: Send + Sync {
    fn notification(&self, method: &str, params: Value);
    /// `None`: not a method we have.
    fn request(&self, method: &str, params: Value) -> Option<Value>;
}

struct State {
    pending: HashMap<u64, (String, oneshot::Sender<Answer>)>,
    next_id: u64,
    closed: Option<String>,
}

pub struct Peer {
    state: Mutex<State>,
    out: mpsc::UnboundedSender<String>,
}

impl Peer {
    /// The receiver yields the lines to write, without their newline.
    pub fn new() -> (Self, mpsc::UnboundedReceiver<String>) {
        let (out, lines) = mpsc::unbounded_channel();
        (Self { state: Mutex::new(State { pending: HashMap::new(), next_id: 1, closed: None }), out }, lines)
    }

    pub fn is_closed(&self) -> bool {
        lock(&self.state).closed.is_some()
    }

    /// Sends now; the future only waits for the answer.
    pub fn request(&self, method: &str, params: Value) -> impl std::future::Future<Output = Answer> + Send + 'static {
        let (tx, rx) = oneshot::channel();
        let sent = {
            let mut state = lock(&self.state);
            if state.closed.is_some() {
                Err(RpcError { code: None, message: "ACP_CONNECTION_CLOSED".into() })
            } else {
                let id = state.next_id;
                state.next_id += 1;
                state.pending.insert(id, (method.to_string(), tx));
                Ok(id)
            }
        };
        if let Ok(id) = &sent {
            self.send(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}));
        }
        async move {
            sent?;
            rx.await.unwrap_or_else(|_| Err(RpcError { code: None, message: "ACP_CONNECTION_CLOSED".into() }))
        }
    }

    pub fn notify(&self, method: &str, params: Value) {
        if !self.is_closed() {
            self.send(json!({"jsonrpc": "2.0", "method": method, "params": params}));
        }
    }

    /// One line from the agent. Anything unreadable is dropped, never fatal.
    /// Returns what was wrong with it, for the log.
    pub fn handle_line(&self, line: &str, incoming: &dyn Incoming) -> Option<&'static str> {
        let line = line.trim();
        if line.is_empty() || self.is_closed() {
            return None;
        }
        let Ok(message) = serde_json::from_str::<Value>(line) else { return Some("non-JSON line dropped") };
        if !message.is_object() {
            return Some("non-object message dropped");
        }
        let id = message.get("id").filter(|v| !v.is_null()).cloned();
        if let Some(method) = message.get("method").and_then(Value::as_str) {
            let params = message.get("params").filter(|p| p.is_object() || p.is_array()).cloned().unwrap_or_else(|| json!({}));
            match id {
                Some(id) => match incoming.request(method, params) {
                    Some(result) => self.send(json!({"jsonrpc": "2.0", "id": id, "result": result})),
                    None => self.send(json!({"jsonrpc": "2.0", "id": id, "error": {"code": METHOD_NOT_FOUND, "message": format!("Method not found: {method}")}})),
                },
                None => incoming.notification(method, params),
            }
            return None;
        }
        let Some(id) = id else { return Some("message with neither method nor id dropped") };
        // `Number(m.id)`: an agent that echoes the id as a string is understood.
        let number = id.as_u64().or_else(|| id.as_str().and_then(|s| s.trim().parse().ok()));
        let Some((method, waiting)) = number.and_then(|n| lock(&self.state).pending.remove(&n)) else {
            return Some("answer to no pending request dropped");
        };
        let answer = match message.get("error").filter(|e| e.is_object() || e.is_array()) {
            Some(error) => Err(RpcError {
                code: Some(error.get("code").and_then(Value::as_i64).unwrap_or(INTERNAL_ERROR)),
                message: error.get("message").and_then(Value::as_str).map_or_else(|| format!("{method} failed"), str::to_string),
            }),
            None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
        };
        let _ = waiting.send(answer);
        None
    }

    /// Rejects everything in flight with `reason`. A second close changes nothing.
    pub fn close(&self, reason: &str) {
        let pending = {
            let mut state = lock(&self.state);
            if state.closed.is_some() {
                return;
            }
            state.closed = Some(reason.to_string());
            std::mem::take(&mut state.pending)
        };
        for (_, (_, waiting)) in pending {
            let _ = waiting.send(Err(RpcError { code: None, message: reason.to_string() }));
        }
    }

    fn send(&self, message: Value) {
        let _ = self.out.send(message.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Nothing;
    impl Incoming for Nothing {
        fn notification(&self, _: &str, _: Value) {}
        fn request(&self, _: &str, _: Value) -> Option<Value> {
            None
        }
    }

    #[tokio::test]
    async fn noise_is_dropped_unknown_requests_are_answered_and_close_rejects() {
        let (peer, mut lines) = Peer::new();
        let first = peer.request("a", json!({}));
        let second = peer.request("b", json!({}));
        assert!(peer.handle_line("banner of the agent", &Nothing).is_some());
        assert!(peer.handle_line(r#"{"id":"1","result":{"ok":true}}"#, &Nothing).is_none());
        peer.handle_line(r#"{"id":9,"method":"fs/read_text_file","params":{}}"#, &Nothing);
        assert_eq!(first.await.unwrap()["ok"], true);
        peer.close("PROCESS_DIED_1");
        assert_eq!(second.await.unwrap_err().message, "PROCESS_DIED_1");
        assert_eq!(peer.request("c", json!({})).await.unwrap_err().message, "ACP_CONNECTION_CLOSED");
        lines.recv().await;
        lines.recv().await;
        assert!(lines.recv().await.unwrap().contains("-32601"));
    }
}
