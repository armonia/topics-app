//! The HTTP upgrade and the byte pumps of one browser socket.

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, RawQuery};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::{Extension, Router};
use tokio::sync::mpsc;
use topics_server_core::{Caller, Ctx};

use super::{BackgroundKind, Out, PaneHub, Upgrade};

/// A pane answers a screenshot in one message, PNG in base64: a detailed page
/// passes 1 MB, and a message over the limit costs the pane its socket.
pub(super) const MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;
const CLIENT_ID_MAX: usize = 64;
const CLOSE_WAIT: Duration = Duration::from_secs(2);

/// The query of `/ws/browser/:contextId` and who the gate said is asking.
pub fn upgrade_of(context: String, query: Option<&str>, caller: Option<&Caller>) -> Upgrade {
    let first = |name: &str| url::form_urlencoded::parse(query.unwrap_or_default().as_bytes()).find(|(k, _)| k == name).map(|(_, v)| v.into_owned());
    // The pane's own name for itself: never an identity, kept to a safe alphabet.
    let client_id = first("client")
        .map(|raw| raw.chars().take(CLIENT_ID_MAX).collect::<String>())
        .filter(|c| !c.is_empty() && c.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'));
    Upgrade {
        url_hint: first("url"),
        context,
        device_id: caller.and_then(|c| c.device.clone()),
        client_id,
        // Unclassified is taken for remote: it claims nothing of the owner's seat.
        remote: caller.is_none_or(|c| !c.is_loopback()),
        expects_executor: first("executor").as_deref() == Some("1"),
        expects_native_host: first("host").as_deref() == Some("native"),
        background: first("background").as_deref().and_then(BackgroundKind::parse),
    }
}

pub fn router(hub: Arc<PaneHub>) -> Router<Ctx> {
    let serve = move |Path(context): Path<String>, RawQuery(query): RawQuery, caller: Option<Extension<Caller>>, ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>| {
        let hub = hub.clone();
        async move {
            let info = upgrade_of(context, query.as_deref(), caller.as_ref().map(|c| &c.0));
            let Ok(ws) = ws else { return (StatusCode::BAD_REQUEST, "WebSocket upgrade failed").into_response() };
            let response: Response = ws.max_message_size(MAX_MESSAGE_BYTES).max_frame_size(MAX_MESSAGE_BYTES).on_upgrade(move |socket| run(hub, info, socket));
            response
        }
    };
    Router::new()
        .route("/ws/browser/", any(|| async { (StatusCode::BAD_REQUEST, "Missing contextId") }))
        .route("/ws/browser/{*context_id}", any(serve))
}

async fn run(hub: Arc<PaneHub>, info: Upgrade, mut ws: WebSocket) {
    let (tx, mut out) = mpsc::unbounded_channel();
    let Some(socket) = hub.open(info, tx) else { return };
    // 1006 unless a close frame says otherwise.
    let mut code = 1006;
    loop {
        tokio::select! {
            // What is queued leaves before the next frame is read.
            biased;
            queued = out.recv() => {
                let message = match queued {
                    Some(Out::Text(text)) => {
                        socket.buffered.fetch_sub(text.len(), Ordering::SeqCst);
                        Message::Text(text.into())
                    }
                    Some(Out::Ping) => Message::Ping(Default::default()),
                    Some(Out::Close(sent, reason)) => {
                        let frame = CloseFrame { code: sent, reason: reason.into() };
                        let _ = tokio::time::timeout(CLOSE_WAIT, ws.send(Message::Close(Some(frame)))).await;
                        // Let the peer's answer arrive: dropping now would lose the close frame.
                        let _ = tokio::time::timeout(CLOSE_WAIT, async { while matches!(ws.recv().await, Some(Ok(_))) {} }).await;
                        break;
                    }
                    None => break,
                };
                // A peer that stopped reading must not keep the socket from being closed.
                tokio::select! {
                    sent = ws.send(message) => if sent.is_err() { break },
                    _ = socket.kill.notified() => break,
                }
            }
            received = ws.recv() => match received {
                Some(Ok(Message::Text(text))) => hub.message(&socket, text.as_bytes()),
                Some(Ok(Message::Binary(bytes))) => hub.message(&socket, &bytes),
                Some(Ok(Message::Pong(_))) => socket.touch(),
                Some(Ok(Message::Ping(_))) => {}
                Some(Ok(Message::Close(frame))) => {
                    code = frame.map_or(1005, |f| f.code);
                    // The echo the protocol asks for goes out while the stream drains.
                    let _ = tokio::time::timeout(CLOSE_WAIT, ws.recv()).await;
                    break;
                }
                Some(Err(error)) => {
                    eprintln!("[WS][browser] socket {} broke: {error}", socket.id);
                    // Axum hides the error's type; the text is the one it keeps.
                    if error.to_string().contains("Space limit exceeded") {
                        let limit = MAX_MESSAGE_BYTES / (1024 * 1024);
                        let why = format!("the browser pane's answer is over the {limit} MB limit of one message: ask for a smaller area or a less detailed page");
                        hub.delegates().fail_ops(&socket.info.context, socket.n, &why);
                    }
                    break;
                }
                None => break,
            }
        }
    }
    hub.close(&socket, socket.server_close_code().unwrap_or(code));
}
