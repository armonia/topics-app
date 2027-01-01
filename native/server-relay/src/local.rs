//! The real local side: HTTP and WebSocket towards `127.0.0.1:<tunnel port>`.
//! This is what `fetch` and `new WebSocket` do for the Bun server.

use std::collections::{BTreeMap, HashSet};
use std::time::Duration;

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{Method, StatusCode};
use ring::rand::{SecureRandom, SystemRandom};
use tokio::sync::mpsc;
use tokio::task::AbortHandle;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, Role, WebSocketConfig};
use tokio_tungstenite::tungstenite::{Message, Utf8Bytes};
use tokio_tungstenite::WebSocketStream;

use crate::protocol::Data;
use crate::proxy::{Local, LocalEvent, LocalRequest, LocalSocket, LocalSocketRequest, LocalTask, TaskId};
use crate::ws::WsClose;

pub type Events = mpsc::UnboundedSender<(TaskId, LocalEvent)>;

/// Replays against the tunnel listener, reporting on `events`. Needs a Tokio
/// runtime.
pub struct Tunnel {
    events: Events,
    http: reqwest::Client,
    sockets: reqwest::Client,
}

fn client(accept_self_signed: bool) -> Result<reqwest::Client, reqwest::Error> {
    crate::outbound_client::client_builder()
        .redirect(reqwest::redirect::Policy::none())
        // A loopback hop never goes through a proxy.
        .no_proxy()
        .http1_only()
        .danger_accept_invalid_certs(accept_self_signed)
        .build()
}

impl Tunnel {
    /// `accept_self_signed` applies to HTTP only, and the URLs are always
    /// `127.0.0.1`: the certificate of the loopback listener is self signed and
    /// the other end is this same machine.
    ///
    /// Bun parity (defect): the Bun server relaxes `fetch` but not
    /// `new WebSocket`, so on an installation with certificates every socket
    /// through the relay is refused with 502. Reproduced: sockets verify.
    pub fn new(events: Events, accept_self_signed: bool) -> Result<Self, reqwest::Error> {
        Ok(Tunnel { events, http: client(accept_self_signed)?, sockets: client(false)? })
    }
}

struct Task(AbortHandle);

impl LocalTask for Task {
    fn cancel(&mut self) {
        self.0.abort();
    }
}

fn latin1(v: &[u8]) -> String {
    v.iter().map(|b| char::from(*b)).collect()
}

/// The response headers as iterating `Headers` yields them.
fn response_headers(h: &HeaderMap) -> Vec<(String, String)> {
    let mut joined: BTreeMap<&str, String> = BTreeMap::new();
    for (n, v) in h.iter().filter(|(n, _)| n.as_str() != "set-cookie") {
        joined
            .entry(n.as_str())
            .and_modify(|x| {
                x.push_str(", ");
                x.push_str(&latin1(v.as_bytes()));
            })
            .or_insert_with(|| latin1(v.as_bytes()));
    }
    let mut out: Vec<(String, String)> = joined.into_iter().map(|(n, v)| (n.to_owned(), v)).collect();
    out.extend(h.get_all("set-cookie").iter().map(|v| ("set-cookie".to_owned(), latin1(v.as_bytes()))));
    out
}

fn header_map<'a>(pairs: impl Iterator<Item = (&'a str, &'a [u8])>) -> Option<HeaderMap> {
    let mut map = HeaderMap::new();
    for (n, v) in pairs {
        map.append(HeaderName::from_bytes(n.as_bytes()).ok()?, HeaderValue::from_bytes(v).ok()?);
    }
    Some(map)
}

async fn replay(http: reqwest::Client, request: LocalRequest, mut report: impl FnMut(LocalEvent)) -> Option<()> {
    let method = Method::from_bytes(request.method.as_bytes()).ok()?;
    let headers = header_map(request.headers.iter().map(|(n, v)| (n.as_str(), v.as_slice())))?;
    let mut builder = http.request(method, &request.url).headers(headers);
    if let Some(body) = request.body {
        // `fetch` declares an empty body; hyper would send no length at all.
        if body.is_empty() {
            builder = builder.header("content-length", "0");
        }
        builder = builder.body(body);
    }
    let response = builder.send().await.ok()?;
    report(LocalEvent::Head { status: response.status().as_u16(), headers: response_headers(response.headers()) });
    let mut body = response.bytes_stream();
    while let Some(chunk) = body.next().await {
        let chunk: Bytes = chunk.ok()?;
        if !chunk.is_empty() {
            report(LocalEvent::Chunk(chunk.to_vec()));
        }
    }
    Some(())
}

enum SocketCommand {
    Send(Data),
    Close(Option<WsClose>),
}

struct Socket {
    commands: mpsc::UnboundedSender<SocketCommand>,
    task: AbortHandle,
    open: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl LocalSocket for Socket {
    fn send(&mut self, data: Data) -> bool {
        // `send` on a closing socket does not throw in Bun either.
        let _ = self.commands.send(SocketCommand::Send(data));
        true
    }

    fn close(&mut self, with: Option<WsClose>) {
        // Bun parity (defect): `close(code, reason)` throws when the reason is
        // over 123 bytes, the throw is swallowed and the socket stays open.
        if with.as_ref().is_some_and(|c| c.reason.len() > 123) {
            return;
        }
        if self.open.load(std::sync::atomic::Ordering::SeqCst) {
            let _ = self.commands.send(SocketCommand::Close(with));
        } else {
            // Closing during the handshake fails the connection.
            self.task.abort();
        }
    }
}

const GUID: &[u8] = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

fn accept_key(key: &str) -> String {
    use base64::Engine;
    let digest = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, &[key.as_bytes(), GUID].concat());
    base64::engine::general_purpose::STANDARD.encode(digest.as_ref())
}

async fn upgrade(client: reqwest::Client, request: &LocalSocketRequest) -> Option<(reqwest::Upgraded, Option<String>)> {
    use base64::Engine;
    let mut nonce = [0u8; 16];
    SystemRandom::new().fill(&mut nonce).ok()?;
    let key = base64::engine::general_purpose::STANDARD.encode(nonce);
    let latin: Vec<(&str, Vec<u8>)> = request
        .headers
        .iter()
        .map(|(n, v)| Some((n.as_str(), v.chars().map(|c| u8::try_from(u32::from(c)).ok()).collect::<Option<_>>()?)))
        .collect::<Option<_>>()?;
    let mut headers = header_map(latin.iter().map(|(n, v)| (*n, v.as_slice())))?;
    headers.insert("connection", HeaderValue::from_static("Upgrade"));
    headers.insert("upgrade", HeaderValue::from_static("websocket"));
    headers.insert("sec-websocket-version", HeaderValue::from_static("13"));
    headers.insert("sec-websocket-key", HeaderValue::from_str(&key).ok()?);
    if !request.protocols.is_empty() {
        headers.insert("sec-websocket-protocol", HeaderValue::from_str(&request.protocols.join(", ")).ok()?);
    }
    let url = format!("http{}", request.url.strip_prefix("ws")?);
    let response = client.get(url).headers(headers).send().await.ok()?;
    if response.status() != StatusCode::SWITCHING_PROTOCOLS
        || response.headers().get("sec-websocket-accept")?.to_str().ok()? != accept_key(&key)
    {
        return None;
    }
    let protocol = response.headers().get("sec-websocket-protocol").map(|v| latin1(v.as_bytes()));
    if protocol.as_ref().is_some_and(|p| !request.protocols.contains(p)) {
        return None;
    }
    Some((response.upgrade().await.ok()?, protocol))
}

/// No size limit on what the local server sends: the channel splits it.
pub(crate) fn unlimited() -> WebSocketConfig {
    WebSocketConfig::default().max_message_size(None).max_frame_size(None)
}

impl Local for Tunnel {
    fn request(&mut self, id: TaskId, request: LocalRequest) -> Box<dyn LocalTask> {
        let (http, events) = (self.http.clone(), self.events.clone());
        let task = tokio::spawn(async move {
            let report = |e| {
                let _ = events.send((id, e));
            };
            let ended = replay(http, request, report).await;
            let _ = events.send((id, if ended.is_some() { LocalEvent::End } else { LocalEvent::Failed }));
        });
        Box::new(Task(task.abort_handle()))
    }

    fn socket(&mut self, id: TaskId, request: LocalSocketRequest) -> Option<Box<dyn LocalSocket>> {
        // `new WebSocket` throws on a repeated subprotocol.
        let mut seen = HashSet::new();
        if !request.protocols.iter().all(|p| seen.insert(p)) {
            return None;
        }
        let (client, events) = (self.sockets.clone(), self.events.clone());
        let (commands, mut inbox) = mpsc::unbounded_channel();
        // Dropping the handle does not close: only `close` does, so that the
        // socket of the defect below stays open as it does in Bun.
        let keep = commands.clone();
        let open = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let opened = open.clone();
        let task = tokio::spawn(async move {
            let report = |e| {
                let _ = events.send((id, e));
            };
            let _keep = keep;
            let Some((stream, protocol)) = upgrade(client, &request).await else {
                return report(LocalEvent::SocketFailed);
            };
            let mut ws = WebSocketStream::from_raw_socket(stream, Role::Client, Some(unlimited())).await;
            opened.store(true, std::sync::atomic::Ordering::SeqCst);
            report(LocalEvent::SocketOpen { protocol });
            let (code, reason) = loop {
                tokio::select! {
                    command = inbox.recv() => match command {
                        Some(SocketCommand::Send(data)) => {
                            let message = match data {
                                Data::Text(t) => Message::text(t),
                                Data::Binary(b) => Message::binary(b),
                            };
                            if ws.send(message).await.is_err() {
                                break (1006, String::new());
                            }
                        }
                        Some(SocketCommand::Close(with)) => return close(ws, with).await,
                        // Unreachable while `_keep` lives.
                        None => return close(ws, None).await,
                    },
                    incoming = ws.next() => match incoming {
                        Some(Ok(Message::Text(t))) => report(LocalEvent::SocketMessage(Data::Text(t.as_str().to_owned()))),
                        Some(Ok(Message::Binary(b))) => report(LocalEvent::SocketMessage(Data::Binary(b.to_vec()))),
                        Some(Ok(Message::Close(frame))) => {
                            let _ = ws.flush().await;
                            break frame.map_or((1005, String::new()), |f| (f.code.into(), f.reason.as_str().to_owned()));
                        }
                        Some(Ok(_)) => {}
                        Some(Err(_)) | None => break (1006, String::new()),
                    },
                }
            };
            report(LocalEvent::SocketClosed { code, reason });
        });
        Some(Box::new(Socket { commands, task: task.abort_handle(), open }))
    }
}

/// Sends the close frame and drains briefly, so the peer reads it.
pub(crate) async fn close<S>(mut ws: WebSocketStream<S>, with: Option<WsClose>)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let frame = with.map(|c| CloseFrame { code: CloseCode::from(c.code), reason: Utf8Bytes::from(c.reason) });
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        if ws.close(frame).await.is_ok() {
            while let Some(Ok(_)) = ws.next().await {}
        }
    })
    .await;
}
