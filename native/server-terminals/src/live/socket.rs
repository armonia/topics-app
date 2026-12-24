//! `/ws/terminal/:id` (`handleTerminalWebSocket` and the terminal branches of
//! `ws-open.ts`, `ws-message.ts`, `ws-close.ts`).

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Extension, Path, State};
use axum::response::Response;
use serde_json::json;
use tokio::sync::mpsc;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{js, Caller};

use super::{lock, Out, Socket, Terminals};

pub(super) const CLOSE_DORMANT: u16 = 4001;
const CLOSE_REPLAY_UNANSWERED: u16 = 4002;
/// Bun's limit of a client message.
const MAX_MESSAGE: usize = 1024 * 1024;
const PING_EVERY: Duration = Duration::from_secs(30);
/// Bun's idle timeout of a socket.
const SILENCE: Duration = Duration::from_secs(120);

pub(super) async fn upgrade(State(t): State<Arc<Terminals>>, Path(id): Path<String>, who: Option<Extension<Caller>>, ws: WebSocketUpgrade) -> Response {
    let device = who.and_then(|Extension(c)| c.device);
    ws.max_message_size(MAX_MESSAGE).max_frame_size(MAX_MESSAGE).on_upgrade(move |socket| serve(t, id, device, socket))
}

async fn close(mut socket: WebSocket, code: u16, reason: String) {
    let _ = socket.send(Message::Close(Some(CloseFrame { code, reason: reason.into() }))).await;
    // The peer's own close ends the handshake.
    let _ = tokio::time::timeout(Duration::from_secs(1), async { while matches!(socket.recv().await, Some(Ok(_))) {} }).await;
}

impl Terminals {
    /// No pane to attach to: a dormant row is a verdict of its own.
    fn refusal(&self, id: &str) -> (u16, String) {
        let key = id.to_string();
        let row = self
            .ctx
            .db
            .read_blocking(move |c| {
                c.query_row("SELECT status, exit_code FROM terminal_sessions WHERE id = ?", [key], |r| {
                    Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<i64>>(1).ok().flatten()))
                })
                .optional()
            })
            .ok()
            .flatten();
        match row {
            Some((Some(status), code)) if status == "dormant" => {
                (CLOSE_DORMANT, topics_server_chat::checks::shared_terminal_messages::encode_exit_reason("dormant", code.map(|c| c as f64)))
            }
            _ => (1008, "Session not found".to_string()),
        }
    }

    /// A keystroke never throws out of the socket: it is dropped and said.
    fn keystroke(&self, id: &str, input: String, tx: &mpsc::UnboundedSender<Out>) {
        self.note_input(id);
        if let Err(error) = self.send_to_bridge(json!({ "type": "write", "id": id, "data": input })) {
            for line in lock(&self.inner).dropped.note(id, &error, js::now_ms()) {
                eprintln!("{line}");
            }
            let _ = tx.send(Out::Text(json!({ "type": "input-dropped" }).to_string()));
        }
    }
}

async fn serve(t: Arc<Terminals>, id: String, device: Option<String>, mut socket: WebSocket) {
    let (tx, mut queue) = mpsc::unbounded_channel::<Out>();
    let number = {
        let mut inner = lock(&t.inner);
        if !inner.state.sessions.contains_key(&id) {
            None
        } else {
            inner.next_socket += 1;
            let number = inner.next_socket;
            inner.sockets.insert(number, Socket { tx: tx.clone(), device });
            inner.state.session_sockets.entry(id.clone()).or_default().insert(number);
            Some(number)
        }
    };
    let Some(number) = number else {
        let (code, reason) = t.refusal(&id);
        return close(socket, code, reason).await;
    };

    // The scrollback as one binary frame, then the marker of where live output
    // begins. No answer is not an empty scrollback: the client retries.
    {
        let (t, id, tx) = (t.clone(), id.clone(), tx.clone());
        tokio::spawn(async move {
            match t.bridge.request_buffer(&id).await {
                None => {
                    let _ = tx.send(Out::Close(CLOSE_REPLAY_UNANSWERED, "Replay unanswered".into()));
                }
                Some(buffered) => {
                    if !buffered.is_empty() {
                        let _ = tx.send(Out::Binary(buffered));
                    }
                    let _ = tx.send(Out::Text(json!({ "type": "replay-end" }).to_string()));
                }
            }
        });
    }

    let mut ping = tokio::time::interval_at(tokio::time::Instant::now() + PING_EVERY, PING_EVERY);
    let mut heard = Instant::now();
    loop {
        tokio::select! {
            out = queue.recv() => match out {
                Some(Out::Text(text)) => if socket.send(Message::Text(text.into())).await.is_err() { break },
                Some(Out::Binary(bytes)) => if socket.send(Message::Binary(bytes.into())).await.is_err() { break },
                Some(Out::Close(code, reason)) => {
                    close(socket, code, reason).await;
                    break;
                }
                None => break,
            },
            message = socket.recv() => {
                heard = Instant::now();
                match message {
                    Some(Ok(Message::Text(text))) => t.keystroke(&id, text.as_str().to_string(), &tx),
                    Some(Ok(Message::Binary(bytes))) => t.keystroke(&id, String::from_utf8_lossy(&bytes).into_owned(), &tx),
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                    _ => break,
                }
            }
            _ = ping.tick() => {
                if heard.elapsed() > SILENCE || socket.send(Message::Ping(Default::default())).await.is_err() {
                    break;
                }
            }
        }
    }

    let mut inner = lock(&t.inner);
    inner.sockets.remove(&number);
    if let Some(set) = inner.state.session_sockets.get_mut(&id) {
        set.remove(&number);
    }
}
