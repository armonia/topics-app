//! The wire of ACP: JSON-RPC 2.0, one message per line. Knows nothing of agents
//! or chats, and does no I/O: bytes come in with `feed`, lines go out with `write`.
//!
//!  * An unreadable line is dropped, never the connection: agents print noise.
//!  * Every incoming request gets an answer, even "I cannot do that": an agent
//!    left without one does not fail, it stops.
//!  * `close` rejects everything in flight.
//!
//! Meant for one thread, where what a chunk resolves is delivered AFTER the whole
//! chunk has been read, as promises are in Bun: a notification that shares the
//! chunk with an answer is handled first.

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::sync::oneshot;

use super::helpers::lock;
use super::js;

pub const METHOD_NOT_FOUND: f64 = -32601.0;
pub const INTERNAL_ERROR: f64 = -32603.0;

#[derive(Clone, Debug, PartialEq)]
pub enum RpcError {
    /// The other end answered with an error.
    Remote { code: f64, message: String, data: Option<Value> },
    /// The connection closed, or a wait ran out.
    Local(String),
}

impl RpcError {
    pub fn message(&self) -> &str {
        match self {
            RpcError::Remote { message, .. } | RpcError::Local(message) => message,
        }
    }

    /// "I do not have this method". Judged by the code: the text is the agent's own.
    pub fn is_method_not_found(&self) -> bool {
        matches!(self, RpcError::Remote { code, .. } if *code == METHOD_NOT_FOUND)
    }
}

/// A missing `result` is `Value::Null`.
pub type RpcResult = Result<Value, RpcError>;
pub type RequestHandler = Arc<dyn Fn(&Value) -> Result<Value, String> + Send + Sync>;
pub type NotificationHandler = Arc<dyn Fn(&Value) -> Result<(), String> + Send + Sync>;
type Write = Box<dyn Fn(String) -> Result<(), String> + Send + Sync>;
type OnTransportError = Box<dyn Fn(&str, Option<&str>) + Send + Sync>;

struct Pending {
    method: String,
    answer: oneshot::Sender<RpcResult>,
}

#[derive(Default)]
struct State {
    buffer: Vec<u8>,
    pending: BTreeMap<u64, Pending>,
    last_id: u64,
    closed: bool,
}

pub struct JsonRpcPeer {
    state: Mutex<State>,
    requests: Mutex<HashMap<String, RequestHandler>>,
    notifications: Mutex<HashMap<String, NotificationHandler>>,
    write: Write,
    on_transport_error: OnTransportError,
}

impl JsonRpcPeer {
    /// `write` sends ONE line, without its newline. `on_transport_error` gets
    /// what went wrong and, when there is one, the raw line.
    pub fn new(
        write: impl Fn(String) -> Result<(), String> + Send + Sync + 'static,
        on_transport_error: impl Fn(&str, Option<&str>) + Send + Sync + 'static,
    ) -> Self {
        JsonRpcPeer {
            state: Mutex::default(),
            requests: Mutex::default(),
            notifications: Mutex::default(),
            write: Box::new(write),
            on_transport_error: Box::new(on_transport_error),
        }
    }

    /// Written at once; the future only waits for the answer.
    pub fn request(&self, method: &str, params: Option<Value>) -> impl Future<Output = RpcResult> + Send + 'static {
        let (answer, wait) = oneshot::channel();
        let id = {
            let mut state = lock(&self.state);
            (!state.closed).then(|| {
                state.last_id += 1;
                let id = state.last_id;
                state.pending.insert(id, Pending { method: method.to_owned(), answer });
                id
            })
        };
        if let Some(id) = id {
            self.send(match params {
                Some(params) => json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }),
                None => json!({ "jsonrpc": "2.0", "id": id, "method": method }),
            });
        }
        async move { wait.await.unwrap_or_else(|_| Err(RpcError::Local("ACP_CONNECTION_CLOSED".to_owned()))) }
    }

    pub fn notify(&self, method: &str, params: Option<Value>) {
        if self.is_closed() {
            return;
        }
        self.send(match params {
            Some(params) => json!({ "jsonrpc": "2.0", "method": method, "params": params }),
            None => json!({ "jsonrpc": "2.0", "method": method }),
        });
    }

    pub fn on_request(&self, method: &str, handler: RequestHandler) {
        lock(&self.requests).insert(method.to_owned(), handler);
    }

    pub fn on_notification(&self, method: &str, handler: NotificationHandler) {
        lock(&self.notifications).insert(method.to_owned(), handler);
    }

    /// Any piece of the other end's output, cut anywhere.
    pub fn feed(&self, chunk: &[u8]) {
        let mut rest = {
            let mut state = lock(&self.state);
            if state.closed {
                return;
            }
            state.buffer.extend_from_slice(chunk);
            if !chunk.contains(&b'\n') {
                return;
            }
            std::mem::take(&mut state.buffer)
        };
        let mut answers = Vec::new();
        let mut start = 0;
        while let Some(length) = rest.iter().skip(start).position(|b| *b == b'\n') {
            if self.is_closed() {
                break;
            }
            let line = String::from_utf8_lossy(rest.get(start..start + length).unwrap_or_default()).into_owned();
            start += length + 1;
            let line = js::trim(&line);
            if !line.is_empty() {
                answers.extend(self.handle_line(line));
            }
        }
        {
            let mut state = lock(&self.state);
            if !state.closed {
                state.buffer = rest.split_off(start.min(rest.len()));
            }
        }
        for answer in answers {
            self.send(answer);
        }
    }

    /// The answer to send once the chunk is over, when the line was a known request.
    fn handle_line(&self, line: &str) -> Option<Value> {
        let Some(message) = js::parse(line) else {
            (self.on_transport_error)("riga non-JSON scartata", Some(line));
            return None;
        };
        if !message.is_object() && !message.is_array() {
            (self.on_transport_error)("messaggio non-oggetto scartato", Some(line));
            return None;
        }
        let id = message.get("id").filter(|id| !id.is_null());
        if let Some(method) = message.get("method").and_then(Value::as_str) {
            let empty = json!({});
            let params = message.get("params").filter(|p| p.is_object() || p.is_array()).unwrap_or(&empty);
            return match id {
                Some(id) => self.incoming_request(id, method, params),
                None => {
                    self.incoming_notification(method, params);
                    None
                }
            };
        }
        match id {
            Some(id) => self.incoming_answer(id, &message),
            None => (self.on_transport_error)("messaggio senza method né id scartato", Some(line)),
        }
        None
    }

    fn incoming_notification(&self, method: &str, params: &Value) {
        let handler = lock(&self.notifications).get(method).cloned();
        if let Some(Err(error)) = handler.map(|handle| handle(params)) {
            (self.on_transport_error)(&format!("handler della notifica {method} ha lanciato: {error}"), None);
        }
    }

    fn incoming_request(&self, id: &Value, method: &str, params: &Value) -> Option<Value> {
        let handler = lock(&self.requests).get(method).cloned();
        let Some(handle) = handler else {
            self.send(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": METHOD_NOT_FOUND as i64, "message": format!("Method not found: {method}") },
            }));
            return None;
        };
        match handle(params) {
            Ok(result) => Some(json!({ "jsonrpc": "2.0", "id": id, "result": result })),
            // Bun awaits a result but not a throw: the failure overtakes the results of its chunk.
            Err(message) => {
                let error = json!({ "code": INTERNAL_ERROR as i64, "message": message });
                self.send(json!({ "jsonrpc": "2.0", "id": id, "error": error }));
                None
            }
        }
    }

    fn incoming_answer(&self, id: &Value, message: &Value) {
        let number = match id {
            Value::Number(n) => n.as_u64(),
            // `Number("7")`: some agents send the id back as text.
            Value::String(s) => js::trim(s).parse().ok(),
            _ => None,
        };
        let pending = number.and_then(|n| lock(&self.state).pending.remove(&n));
        let Some(pending) = pending else {
            let text = format!("risposta senza richiesta in attesa (id {})", js::string(id));
            (self.on_transport_error)(&text, None);
            return;
        };
        let answer = match message.get("error").filter(|e| e.is_object() || e.is_array()) {
            Some(error) => Err(RpcError::Remote {
                code: error.get("code").and_then(Value::as_f64).unwrap_or(INTERNAL_ERROR),
                message: match error.get("message").and_then(Value::as_str) {
                    Some(message) => message.to_owned(),
                    None => format!("{} fallito", pending.method),
                },
                data: error.get("data").cloned(),
            }),
            None => Ok(message.get("result").cloned().unwrap_or_default()),
        };
        let _ = pending.answer.send(answer);
    }

    /// Idempotent: the first reason wins.
    pub fn close(&self, reason: &str) {
        let pending = {
            let mut state = lock(&self.state);
            if state.closed {
                return;
            }
            state.closed = true;
            state.buffer = Vec::new();
            std::mem::take(&mut state.pending)
        };
        for (_, pending) in pending {
            let _ = pending.answer.send(Err(RpcError::Local(reason.to_owned())));
        }
    }

    pub fn is_closed(&self) -> bool {
        lock(&self.state).closed
    }

    pub fn in_flight(&self) -> usize {
        lock(&self.state).pending.len()
    }

    fn send(&self, message: Value) {
        if let Err(error) = (self.write)(message.to_string()) {
            (self.on_transport_error)(&format!("scrittura fallita: {error}"), None);
        }
    }
}
