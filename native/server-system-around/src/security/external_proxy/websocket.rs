//! WebSocket upgrades toward api.anthropic.com, relayed message by message: the
//! upstream handshake is made first and the client gets its 101 only if it
//! worked (else 502). Headers and subprotocol are carried across, close codes too
//! (an abnormal end stays one).
//!
//! LIMITS. 16 relays open together (the next gets a 503 before Anthropic is
//! asked), 16 MB for one client message (above it 1009, never handed on). For a
//! slow client the relay holds up to `relay_backlog_limit`, then closes with
//! 1013: the client sees a prefix and the close, never a hole. Toward Anthropic
//! it waits for the writer, so nothing piles up there.

use std::sync::atomic::{AtomicUsize, Ordering::{Relaxed, SeqCst}};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{header, HeaderValue, Request, Response, StatusCode};
use futures_util::{SinkExt, StreamExt};
use hyper::body::Incoming;
use hyper_util::rt::TokioIo;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::error::CapacityError;
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, Role, WebSocketConfig};
use tokio_tungstenite::tungstenite::{Error, Message};
use tokio::sync::mpsc;
use tokio_tungstenite::WebSocketStream;

use super::ca::INTERCEPTED_HOST;
use super::inner::{bare_path, clean_request_headers, proxy_error};
use super::Shared;

const MAX_RELAYS: usize = 16;
const MAX_MESSAGE_BYTES: usize = 16 * 1024 * 1024;
/// The reader's own limit sits above ours, so the message is read whole and the
/// 1009 reaches the client instead of a reset.
const FRAME_MARGIN_BYTES: usize = 1024 * 1024;
const OPEN_TIMEOUT: Duration = Duration::from_secs(15);

/// One of the 16 places, given back on every way out.
struct Slot(Arc<Shared>);

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.open_relays.fetch_sub(1, SeqCst);
    }
}

fn take_slot(shared: &Arc<Shared>) -> Option<Slot> {
    let slot = Slot(shared.clone());
    // Counted first, looked at after: dropping the slot gives the place back.
    (shared.open_relays.fetch_add(1, SeqCst) < MAX_RELAYS).then_some(slot)
}

pub(super) async fn relay(shared: Arc<Shared>, mut request: Request<Incoming>) -> Response<Body> {
    let started = Instant::now();
    let path = bare_path(request.uri().path());
    let path_and_query = request.uri().path_and_query().map_or_else(|| "/".to_string(), |p| p.as_str().to_string());
    let Some(slot) = take_slot(&shared) else {
        shared.log("ws-refused", &[("path", path)]);
        return proxy_error(503, "too many WebSocket connections through the Topics proxy");
    };
    let Some(accept) = request.headers().get(header::SEC_WEBSOCKET_KEY).map(|k| derive_accept_key(k.as_bytes())) else {
        return proxy_error(400, "websocket upgrade refused");
    };
    // The handshake of our own socket redoes upgrade, connection, host and key.
    let mut headers = clean_request_headers(request.headers());
    let ours: Vec<_> = headers.keys().filter(|k| k.as_str().starts_with("sec-websocket-")).cloned().collect();
    for name in ours {
        headers.remove(name);
    }
    if let Some(protocols) = request.headers().get(header::SEC_WEBSOCKET_PROTOCOL) {
        headers.insert(header::SEC_WEBSOCKET_PROTOCOL, protocols.clone());
    }
    let url = format!("{}{path_and_query}", shared.options.upstream_base.trim_end_matches('/').replacen("http", "ws", 1));
    let mut handshake = match url.into_client_request() {
        Ok(handshake) => handshake,
        Err(_) => return proxy_error(502, "internal proxy error"),
    };
    handshake.headers_mut().extend(headers);
    let config = WebSocketConfig::default().max_message_size(None).max_frame_size(None);
    let connecting = tokio_tungstenite::connect_async_with_config(handshake, Some(config), true);
    let (upstream, answer) = match tokio::time::timeout(OPEN_TIMEOUT, connecting).await {
        Ok(Ok(opened)) => opened,
        failed => {
            let code = if failed.is_err() { "timeout" } else { "handshake-failed" };
            shared.log("ws-error", &[("path", path), ("code", code.into())]);
            return proxy_error(502, &format!("{INTERCEPTED_HOST} unreachable from the Topics proxy"));
        }
    };
    // The subprotocol Anthropic chose, not the first one the client offered.
    let chosen = answer.headers().get(header::SEC_WEBSOCKET_PROTOCOL).cloned();
    let upgrade = hyper::upgrade::on(&mut request);
    let (running, logged) = (shared.clone(), path.clone());
    tokio::spawn(async move {
        let _slot = slot;
        if let Ok(upgraded) = upgrade.await {
            let limit = Some(MAX_MESSAGE_BYTES + FRAME_MARGIN_BYTES);
            let config = WebSocketConfig::default().max_message_size(limit).max_frame_size(limit);
            let client = WebSocketStream::from_raw_socket(TokioIo::new(upgraded), Role::Server, Some(config)).await;
            run(&running, client, upstream, &logged).await;
        }
        running.log("ws-closed", &[("path", logged), ("ms", started.elapsed().as_millis().to_string())]);
    });
    shared.stats.websocket.fetch_add(1, Relaxed);
    shared.log("ws", &[("path", path), ("status", "101".into()), ("ms", started.elapsed().as_millis().to_string())]);
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
    let headers = response.headers_mut();
    headers.insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
    headers.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
    if let Ok(accept) = HeaderValue::from_str(&accept) {
        headers.insert(header::SEC_WEBSOCKET_ACCEPT, accept);
    }
    if let Some(chosen) = chosen {
        headers.insert(header::SEC_WEBSOCKET_PROTOCOL, chosen);
    }
    response
}

enum End {
    /// A close frame from the client, with what it carried.
    ClientClosed(Option<CloseFrame>),
    ClientGone,
    ClientTooBig,
    /// The client reads too slowly: the backlog is full.
    Overflow,
    UpstreamClosed(Option<CloseFrame>),
    /// Dropped without a close frame.
    UpstreamGone,
}

/// Close codes a peer may put on the wire.
fn is_wire_code(code: u16) -> bool {
    matches!(code, 1000..=1003 | 1007..=1014 | 3000..=4999)
}

fn close(code: u16, reason: &str) -> Message {
    Message::Close(Some(CloseFrame { code: CloseCode::from(code), reason: reason.to_string().into() }))
}

async fn run<C, U>(shared: &Shared, client: WebSocketStream<C>, upstream: WebSocketStream<U>, path: &str)
where
    C: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    U: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let (mut client_tx, mut client_rx) = client.split();
    let (mut upstream_tx, mut upstream_rx) = upstream.split();
    let limit = shared.options.relay_backlog_limit;
    let grace = shared.options.close_grace;
    let (queue_tx, mut queue_rx) = mpsc::unbounded_channel::<Message>();
    let held = AtomicUsize::new(0);
    let end = {
        // Never dropped half way: a cancelled send would leave a hole. It ends
        // when the queue is closed and empty, or the client is gone.
        let writing = async {
            while let Some(message) = queue_rx.recv().await {
                let size = message.len();
                if client_tx.send(message).await.is_err() {
                    return false;
                }
                held.fetch_sub(size, SeqCst);
            }
            true
        };
        tokio::pin!(writing);
        let (end, drained) = {
            let outward = async {
                loop {
                    match client_rx.next().await {
                        Some(Ok(Message::Close(frame))) => return End::ClientClosed(frame),
                        Some(Ok(message @ (Message::Text(_) | Message::Binary(_)))) => {
                            if message.len() > MAX_MESSAGE_BYTES {
                                return End::ClientTooBig;
                            }
                            if upstream_tx.send(message).await.is_err() {
                                return End::UpstreamGone;
                            }
                        }
                        Some(Ok(_)) => {} // pings are answered by the relay itself
                        Some(Err(Error::Capacity(CapacityError::MessageTooLong { .. }))) => return End::ClientTooBig,
                        _ => return End::ClientGone,
                    }
                }
            };
            let held = &held;
            let inward = async {
                let queue_tx = queue_tx;
                loop {
                    match upstream_rx.next().await {
                        Some(Ok(Message::Close(frame))) => return End::UpstreamClosed(frame),
                        Some(Ok(message @ (Message::Text(_) | Message::Binary(_)))) => {
                            if held.load(SeqCst) + message.len() > limit {
                                return End::Overflow;
                            }
                            held.fetch_add(message.len(), SeqCst);
                            if queue_tx.send(message).is_err() {
                                return End::ClientGone;
                            }
                        }
                        Some(Ok(_)) => {}
                        Some(Err(_)) | None => return End::UpstreamGone,
                    }
                }
            };
            tokio::select! {
                end = outward => (end, false),
                end = inward => (end, false),
                _ = &mut writing => (End::ClientGone, true),
            }
        };
        // What Anthropic already said reaches the client before its close.
        if matches!(end, End::UpstreamClosed(_) | End::UpstreamGone | End::Overflow) && !drained {
            if matches!(end, End::Overflow) {
                shared.log("ws-backpressure", &[("path", path.into())]);
                let _ = tokio::time::timeout(grace, upstream_tx.send(close(1011, "relay buffer full"))).await;
            }
            if !tokio::time::timeout(grace, writing).await.unwrap_or(false) {
                shared.log("ws-close-forced", &[("path", path.into())]);
                return;
            }
        }
        end
    };
    // A side that reads nothing cannot hold the close either.
    let finish = async {
        match end {
            End::UpstreamClosed(frame) => {
                let message = match frame {
                    Some(f) if is_wire_code(f.code.into()) => Message::Close(Some(f)),
                    Some(_) => close(1011, "upstream closed abnormally"),
                    None => Message::Close(None),
                };
                let _ = client_tx.send(message).await;
                let _ = upstream_tx.flush().await;
                while matches!(client_rx.next().await, Some(Ok(_))) {}
            }
            End::UpstreamGone => {
                let _ = client_tx.send(close(1011, "upstream closed abnormally")).await;
                while matches!(client_rx.next().await, Some(Ok(_))) {}
            }
            End::Overflow => {
                let _ = client_tx.send(close(1013, "relay buffer full")).await;
                while matches!(client_rx.next().await, Some(Ok(_))) {}
            }
            End::ClientClosed(frame) => {
                let message = match frame {
                    Some(f) if is_wire_code(f.code.into()) => Some(Message::Close(Some(f))),
                    Some(_) => None,
                    None => Some(Message::Close(None)),
                };
                // Flushes the echo tungstenite owes the client.
                let _ = client_tx.flush().await;
                if let Some(message) = message {
                    let _ = upstream_tx.send(message).await;
                    while matches!(upstream_rx.next().await, Some(Ok(_))) {}
                }
            }
            End::ClientTooBig => {
                shared.log("ws-too-big", &[("path", path.into())]);
                let _ = upstream_tx.send(close(1011, "message too big")).await;
                let _ = client_tx.send(close(1009, "message too big")).await;
                while matches!(client_rx.next().await, Some(Ok(_))) {}
            }
            // The client vanished: Anthropic sees a drop too.
            End::ClientGone => {}
        }
    };
    let _ = tokio::time::timeout(grace, finish).await;
}
