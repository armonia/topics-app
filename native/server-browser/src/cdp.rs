//! A minimal DevTools protocol client: one connection, flat sessions.
//!
//! Over the debugging pipe on unix for the browser we launch (it exits when the
//! pipe closes, as with Playwright), over a WebSocket otherwise.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

use crate::engine::{EngineError, EngineResult};

/// A protocol call that nobody answers must not hang its caller forever.
const CALL_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone)]
pub struct Event {
    pub method: String,
    pub session: Option<String>,
    pub params: Value,
}

struct Pending {
    session: Option<String>,
    done: oneshot::Sender<EngineResult<Value>>,
}

#[derive(Default)]
struct State {
    pending: HashMap<u64, Pending>,
    /// Events of one session, in protocol order.
    sessions: HashMap<String, mpsc::UnboundedSender<Event>>,
    /// Events with no session (browser target).
    root: Option<mpsc::UnboundedSender<Event>>,
}

pub struct Connection {
    out: mpsc::UnboundedSender<String>,
    state: Mutex<State>,
    next: AtomicU64,
    closed: AtomicBool,
}

pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(crate) fn err(message: impl Into<String>) -> EngineError {
    EngineError(message.into())
}

impl Connection {
    fn new() -> (Arc<Self>, mpsc::UnboundedReceiver<String>) {
        let (out, rx) = mpsc::unbounded_channel();
        let conn = Arc::new(Self { out, state: Mutex::new(State::default()), next: AtomicU64::new(1), closed: AtomicBool::new(false) });
        (conn, rx)
    }

    /// Connect to a `ws://…/devtools/browser/…` endpoint.
    pub async fn websocket(endpoint: &str) -> EngineResult<Arc<Self>> {
        // A full-page shot through the bridge to the PC is one large message.
        let config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default().max_message_size(None).max_frame_size(None);
        let (ws, _) = tokio::time::timeout(Duration::from_secs(30), tokio_tungstenite::connect_async_with_config(endpoint, Some(config), false))
            .await
            .map_err(|_| err(format!("connectOverCDP: timeout connecting to {endpoint}")))?
            .map_err(|e| err(format!("connectOverCDP: {e}")))?;
        let (mut sink, mut stream) = ws.split();
        let (conn, mut rx) = Self::new();
        tokio::spawn(async move {
            while let Some(text) = rx.recv().await {
                // An empty message is the request to hang up.
                if text.is_empty() {
                    break;
                }
                if sink.send(Message::text(text)).await.is_err() {
                    break;
                }
            }
            let _ = sink.close().await;
        });
        let reader = conn.clone();
        tokio::spawn(async move {
            while let Some(Ok(message)) = stream.next().await {
                if let Message::Text(text) = message {
                    reader.receive(text.as_str());
                }
            }
            reader.shutdown();
        });
        Ok(conn)
    }

    /// NUL-separated JSON over `--remote-debugging-pipe`.
    #[cfg(unix)]
    pub fn pipe(to_browser: std::fs::File, from_browser: std::fs::File) -> Arc<Self> {
        use std::io::{BufRead, BufReader, Write};
        let (conn, mut rx) = Self::new();
        std::thread::Builder::new().name("cdp-write".into()).spawn(move || {
            let mut to_browser = to_browser;
            while let Some(text) = rx.blocking_recv() {
                // An empty message is the request to hang up.
                if text.is_empty() {
                    break;
                }
                if to_browser.write_all(text.as_bytes()).and_then(|()| to_browser.write_all(&[0])).is_err() {
                    break;
                }
            }
        }).expect("a thread starts");
        let reader = conn.clone();
        std::thread::Builder::new().name("cdp-read".into()).spawn(move || {
            let mut from_browser = BufReader::with_capacity(64 * 1024, from_browser);
            let mut buf = Vec::new();
            loop {
                buf.clear();
                match from_browser.read_until(0, &mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if buf.last() == Some(&0) {
                            buf.pop();
                        }
                        reader.receive(&String::from_utf8_lossy(&buf));
                    }
                }
            }
            reader.shutdown();
        }).expect("a thread starts");
        conn
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Hang up our side.
    pub fn close(&self) {
        let _ = self.out.send(String::new());
        self.shutdown();
    }

    fn shutdown(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let mut state = lock(&self.state);
        for (_, p) in state.pending.drain() {
            let _ = p.done.send(Err(err("Target page, context or browser has been closed")));
        }
        // Dropping the senders ends every event loop.
        state.sessions.clear();
        state.root = None;
    }

    fn receive(&self, text: &str) {
        let Ok(mut msg) = serde_json::from_str::<Value>(text) else { return };
        let session = msg.get("sessionId").and_then(Value::as_str).map(str::to_owned);
        if let Some(id) = msg.get("id").and_then(Value::as_u64) {
            let Some(p) = lock(&self.state).pending.remove(&id) else { return };
            let result = match msg.get("error") {
                Some(e) => Err(err(e.get("message").and_then(Value::as_str).unwrap_or("protocol error"))),
                None => Ok(msg.get_mut("result").map(Value::take).unwrap_or(Value::Null)),
            };
            let _ = p.done.send(result);
            return;
        }
        let Some(method) = msg.get("method").and_then(Value::as_str).map(str::to_owned) else { return };
        let params = msg.get_mut("params").map(Value::take).unwrap_or(Value::Null);
        let mut state = lock(&self.state);
        if method == "Target.detachedFromTarget" {
            if let Some(gone) = params.get("sessionId").and_then(Value::as_str) {
                state.sessions.remove(gone);
                let dead: Vec<u64> = state.pending.iter().filter(|(_, p)| p.session.as_deref() == Some(gone)).map(|(id, _)| *id).collect();
                for id in dead {
                    if let Some(p) = state.pending.remove(&id) {
                        let _ = p.done.send(Err(err("Target page, context or browser has been closed")));
                    }
                }
            }
        }
        let target = match &session {
            Some(s) => state.sessions.get(s),
            None => state.root.as_ref(),
        };
        if let Some(tx) = target {
            let _ = tx.send(Event { method, session, params });
        }
    }

    pub fn subscribe(&self, session: &str) -> mpsc::UnboundedReceiver<Event> {
        let (tx, rx) = mpsc::unbounded_channel();
        if !self.is_closed() {
            lock(&self.state).sessions.insert(session.to_owned(), tx);
        }
        rx
    }

    pub fn subscribe_root(&self) -> mpsc::UnboundedReceiver<Event> {
        let (tx, rx) = mpsc::unbounded_channel();
        if !self.is_closed() {
            lock(&self.state).root = Some(tx);
        }
        rx
    }

    /// Queue a call without waiting for its answer.
    pub fn post(&self, session: Option<&str>, method: &str, params: Value) -> oneshot::Receiver<EngineResult<Value>> {
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let (done, rx) = oneshot::channel();
        let mut msg = json!({ "id": id, "method": method, "params": params });
        if let Some(s) = session {
            msg["sessionId"] = json!(s);
        }
        {
            let mut state = lock(&self.state);
            if self.is_closed() {
                let _ = done.send(Err(err("Target page, context or browser has been closed")));
                return rx;
            }
            state.pending.insert(id, Pending { session: session.map(str::to_owned), done });
        }
        let _ = self.out.send(msg.to_string());
        rx
    }

    pub async fn call(&self, session: Option<&str>, method: &str, params: Value) -> EngineResult<Value> {
        match tokio::time::timeout(CALL_TIMEOUT, self.post(session, method, params)).await {
            Ok(Ok(result)) => result.map_err(|e| err(format!("Protocol error ({method}): {}", e.0))),
            Ok(Err(_)) => Err(err("Target page, context or browser has been closed")),
            Err(_) => Err(err(format!("Protocol error ({method}): timeout"))),
        }
    }
}
