//! The channel's end of `WS /ws/voice/bridge` on axum: the upgrade, and the
//! frames moved between the socket and two channels. Who may open it and what
//! the frames mean is the host's.

use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use axum::response::Response;
use tokio::sync::mpsc;
use tokio::time::{timeout, Instant};

pub use axum::extract::ws::rejection::WebSocketUpgradeRejection;
pub use axum::extract::ws::WebSocketUpgrade;

/// `maxPayloadLength` of the Bun server.
const MAX_MESSAGE: usize = 1024 * 1024;
/// Bun pings by itself and drops a socket silent for 120 s.
const PING_EVERY: Duration = Duration::from_secs(50);
const IDLE: Duration = Duration::from_secs(120);
/// A peer that reads nothing must not keep a closed call's socket open.
const SEND_TIMEOUT: Duration = Duration::from_secs(10);
const CLOSE_GRACE: Duration = Duration::from_secs(1);
/// A close reason does not fit more than this.
const MAX_REASON: usize = 123;

pub enum Frame {
    Text(String),
    Binary(Vec<u8>),
}

pub enum Out {
    Text(String),
    Binary(Vec<u8>),
    Close(u16, String),
}

/// Where the call's frames go, and how much audio still waits on the socket: the
/// writer subtracts from `queued` what it has sent.
pub struct Socket {
    pub out: mpsc::UnboundedSender<Out>,
    pub queued: Arc<AtomicUsize>,
}

/// Upgrades and runs `call` on the socket. The inbound channel closes when the
/// socket goes away; the call is a task of its own, so it finishes what it owes.
pub fn upgrade<F, Fut>(ws: WebSocketUpgrade, call: F) -> Response
where
    F: FnOnce(mpsc::Receiver<Frame>, Socket) -> Fut + Send + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    ws.max_message_size(MAX_MESSAGE).max_frame_size(MAX_MESSAGE).on_upgrade(move |socket| {
        let (inbound, frames) = mpsc::channel(64);
        let (out, outbound) = mpsc::unbounded_channel();
        let queued = Arc::new(AtomicUsize::new(0));
        tokio::spawn(call(frames, Socket { out, queued: queued.clone() }));
        pump(socket, inbound, outbound, queued)
    })
}

async fn send(socket: &mut WebSocket, message: Message) -> bool {
    matches!(timeout(SEND_TIMEOUT, socket.send(message)).await, Ok(Ok(())))
}

/// Reads until the peer's side of the close handshake is over.
async fn drain(socket: &mut WebSocket) {
    let _ = timeout(CLOSE_GRACE, async { while let Some(Ok(_)) = socket.recv().await {} }).await;
}

async fn pump(mut socket: WebSocket, inbound: mpsc::Sender<Frame>, mut outbound: mpsc::UnboundedReceiver<Out>, queued: Arc<AtomicUsize>) {
    let mut ping = tokio::time::interval(PING_EVERY);
    let mut heard = Instant::now();
    loop {
        tokio::select! {
            out = outbound.recv() => match out {
                Some(Out::Text(text)) => {
                    if !send(&mut socket, Message::Text(text.into())).await {
                        break;
                    }
                }
                Some(Out::Binary(bytes)) => {
                    let size = bytes.len();
                    let sent = send(&mut socket, Message::Binary(bytes.into())).await;
                    queued.fetch_sub(size, Ordering::SeqCst);
                    if !sent {
                        break;
                    }
                }
                Some(Out::Close(code, reason)) => {
                    let mut end = reason.len().min(MAX_REASON);
                    while !reason.is_char_boundary(end) {
                        end -= 1;
                    }
                    let frame = CloseFrame { code, reason: reason[..end].to_string().into() };
                    if send(&mut socket, Message::Close(Some(frame))).await {
                        drain(&mut socket).await;
                    }
                    break;
                }
                // the call is gone without a word
                None => break,
            },
            message = socket.recv() => {
                heard = Instant::now();
                let frame = match message {
                    Some(Ok(Message::Text(text))) => Frame::Text(text.as_str().to_string()),
                    Some(Ok(Message::Binary(bytes))) => Frame::Binary(bytes.to_vec()),
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    // answers the peer's close
                    Some(Ok(Message::Close(_))) => {
                        drain(&mut socket).await;
                        break;
                    }
                    Some(Err(_)) | None => break,
                };
                // a call that is closing reads no more: its close frame is on its way out
                let _ = inbound.send(frame).await;
            }
            _ = ping.tick() => {
                if heard.elapsed() > IDLE || !send(&mut socket, Message::Ping(Vec::new().into())).await {
                    break;
                }
            }
        }
    }
}
