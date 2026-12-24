//! The app sockets and the channel to Bun.
//!
//! Bun keeps a mirror of every socket (`server/lib/front-hub.ts`) and runs on it
//! the handlers it runs on its own sockets, so who receives a frame is decided by
//! the same code as without the front. A broadcast crosses the channel once, with
//! the list of its recipients.
//!
//! Each socket has its own queue, bounded as Bun bounds it: a client that stops
//! reading loses frames beyond the bound and costs the others nothing.

use std::collections::{BTreeMap, HashMap};
use std::io;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use bytes::Bytes;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch};
use tokio::time::{interval_at, Instant};

use crate::inbound::{self, Action};
use crate::presence::{self, Window};
use crate::wire::{self, Decoder, Message};

/// `backpressureLimit` of `Bun.serve`: past it a new frame is dropped.
const BACKPRESSURE: usize = 16 * 1024 * 1024;
/// `WS_HEARTBEAT_INTERVAL_MS` and `WS_TIMEOUT_MS` of `server/boot/terminals-ws.ts`.
const HEARTBEAT: Duration = Duration::from_secs(30);
const SILENCE: Duration = Duration::from_secs(90);
/// How long a closing handshake, and the last bytes of a socket, are waited for.
const CLOSE_GRACE: Duration = Duration::from_secs(5);
const FLUSH_GRACE: Duration = Duration::from_secs(1);
/// Bun's payload limit holds for the channel too: a longer record goes in pieces.
const CHUNK: usize = 512 * 1024;
const FROM_BUN_LIMIT: usize = 256 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum State {
    Connecting,
    On,
    /// Bun said the hub is switched off.
    Off,
}

enum Control {
    /// Bun closes this socket; the close frame is already queued.
    Closing(u16, String),
    Kill,
}

/// The sending side of one socket.
#[derive(Clone)]
struct Outbox {
    frames: mpsc::UnboundedSender<Bytes>,
    queued: Arc<AtomicUsize>,
}

impl Outbox {
    fn push(&self, frame: Bytes) {
        if self.queued.load(Ordering::Relaxed) > BACKPRESSURE {
            return;
        }
        self.queued.fetch_add(frame.len(), Ordering::Relaxed);
        let _ = self.frames.send(frame);
    }
}

struct Socket {
    id: String,
    guest: bool,
    deflate: bool,
    closing: bool,
    window: Option<Window>,
    out: Outbox,
    control: mpsc::UnboundedSender<Control>,
}

#[derive(Default)]
struct Sockets {
    /// By arrival: the order the roster is built in.
    by_seq: BTreeMap<u64, Socket>,
    seq_of: HashMap<String, u64>,
    next: u64,
}

impl Sockets {
    fn get(&mut self, id: &str) -> Option<&mut Socket> {
        let seq = self.seq_of.get(id)?;
        self.by_seq.get_mut(seq)
    }

    fn roster(&self) -> Value {
        presence::frame(self.by_seq.values().filter(|s| !s.closing).filter_map(|s| Some((s.id.as_str(), s.window.as_ref()?))))
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

struct Inner {
    sockets: Mutex<Sockets>,
    bun: Mutex<Option<mpsc::UnboundedSender<Bytes>>>,
    state: watch::Sender<State>,
}

impl Inner {
    /// One record to Bun: a JSON header line, then the payload.
    fn to_bun(&self, header: Value, payload: &[u8]) {
        let mut record = header.to_string().into_bytes();
        record.push(b'\n');
        record.extend_from_slice(payload);
        // The lock keeps the pieces of a record together.
        let bun = lock(&self.bun);
        let Some(bun) = bun.as_ref() else { return };
        let mut pieces = record.chunks(CHUNK).peekable();
        while let Some(piece) = pieces.next() {
            let mut body = Vec::with_capacity(piece.len() + 1);
            body.push(u8::from(pieces.peek().is_some()));
            body.extend_from_slice(piece);
            let _ = bun.send(wire::encode(wire::BINARY, &body, false, true));
        }
    }

    /// A record from Bun.
    fn apply(&self, record: &[u8]) {
        let Some(split) = record.iter().position(|&b| b == b'\n') else { return };
        let (header, payload) = (&record[..split], &record[split + 1..]);
        let Ok(header) = serde_json::from_slice::<Value>(header) else { return };
        let mut sockets = lock(&self.sockets);
        match header[0].as_str() {
            Some("send") => {
                let compress = header[2].as_bool() == Some(true);
                // Framed once for all who take it the same way.
                let (mut plain, mut packed) = (None, None);
                for id in header[1].as_array().into_iter().flatten().filter_map(Value::as_str) {
                    let Some(socket) = sockets.get(id) else { continue };
                    if socket.closing {
                        continue;
                    }
                    let frame: &Bytes = if compress && socket.deflate {
                        packed.get_or_insert_with(|| match wire::deflate(payload) {
                            Some(small) => wire::encode(wire::TEXT, &small, true, false),
                            None => wire::encode(wire::TEXT, payload, false, false),
                        })
                    } else {
                        plain.get_or_insert_with(|| wire::encode(wire::TEXT, payload, false, false))
                    };
                    socket.out.push(frame.clone());
                }
            }
            Some("close") => {
                let Some(socket) = header[1].as_str().and_then(|id| sockets.get(id)) else { return };
                let code = header[2].as_u64().and_then(|c| u16::try_from(c).ok()).unwrap_or(1000);
                let reason = header[3].as_str().unwrap_or_default().to_string();
                if !socket.closing {
                    socket.closing = true;
                    // Past the bound too: a revoked device must hear the close.
                    let _ = socket.out.frames.send(wire::close_frame(code, &reason, false));
                    let _ = socket.control.send(Control::Closing(code, reason));
                }
            }
            Some("guest") => {
                if let Some(socket) = header[1].as_str().and_then(|id| sockets.get(id)) {
                    socket.guest = header[2].as_bool() != Some(false);
                }
            }
            _ => {}
        }
    }

    fn receive(&self, id: &str, data: &[u8]) {
        let guest = lock(&self.sockets).get(id).is_none_or(|s| s.guest);
        match inbound::dispatch(data, id, guest) {
            Action::Drop => {}
            Action::ToBun => self.to_bun(json!(["frame", id]), data),
            Action::PublishFocused { topic, frame } => self.to_bun(json!(["publish", "focused", topic, id]), frame.to_string().as_bytes()),
            Action::PublishOthers(frame) => self.to_bun(json!(["publish", "others", id]), frame.to_string().as_bytes()),
            Action::PublishAll(frame) => self.publish(&frame),
            Action::Presence(window) => {
                let roster = {
                    let mut sockets = lock(&self.sockets);
                    let Some(socket) = sockets.get(id) else { return };
                    // Bun needs the open topics of the window (`lib/watched-chat.ts`).
                    self.to_bun(json!(["presence", id, window.topic_ids]), b"");
                    socket.window = Some(*window);
                    sockets.roster()
                };
                self.publish(&roster);
            }
        }
    }

    fn publish(&self, frame: &Value) {
        self.to_bun(json!(["publish", "all"]), frame.to_string().as_bytes());
    }
}

async fn write_loop<W: AsyncWrite + Unpin>(mut socket: W, mut frames: mpsc::UnboundedReceiver<Bytes>, queued: Arc<AtomicUsize>) {
    while let Some(frame) = frames.recv().await {
        if socket.write_all(&frame).await.is_err() || socket.flush().await.is_err() {
            return;
        }
        queued.fetch_sub(frame.len().min(queued.load(Ordering::Relaxed)), Ordering::Relaxed);
    }
    let _ = socket.shutdown().await;
}

/// What the socket was admitted with: the `WSData` Bun built for it.
struct Admitted {
    id: String,
    guest: bool,
}

/// `isGuestSocketData`: a paired device that is not known to be unconfined.
fn admitted(data: &str) -> Option<Admitted> {
    let data: Value = serde_json::from_str(data).ok()?;
    Some(Admitted {
        id: data["id"].as_str()?.to_string(),
        guest: data["deviceId"].as_str().is_some_and(|d| !d.is_empty()) && data["principal"]["confined"].as_bool() != Some(false),
    })
}

#[derive(Clone)]
pub struct Hub {
    inner: Arc<Inner>,
}

impl Hub {
    /// Opens the channel to the Bun server on `port`. Needs a Tokio runtime.
    pub fn connect(port: u16, secret: String) -> Self {
        let (state, _) = watch::channel(State::Connecting);
        let inner = Arc::new(Inner { sockets: Mutex::default(), bun: Mutex::new(None), state });
        tokio::spawn(channel(inner.clone(), port, secret));
        Self { inner }
    }

    /// Whether app sockets are held here: waits a moment for Bun's first answer.
    pub async fn ready(&self) -> bool {
        let mut state = self.inner.state.subscribe();
        let answered = tokio::time::timeout(Duration::from_secs(3), state.wait_for(|s| *s != State::Connecting)).await;
        matches!(answered, Ok(Ok(state)) if *state == State::On)
    }

    /// A frame of a ported slice for the windows: Bun fans it out (`broadcastToAll`),
    /// with its guest rules and whatever watches the frames go by.
    pub fn publish(&self, frame: &Value) {
        self.inner.publish(frame);
    }

    /// Runs an upgraded socket to its end. `data` is Bun's admission, `deflate`
    /// whether the extension was negotiated.
    pub async fn serve<S>(&self, stream: S, data: String, deflate: bool)
    where
        S: AsyncRead + AsyncWrite + Send + 'static,
    {
        let Some(Admitted { id, guest }) = admitted(&data) else { return };
        let (mut read, write) = tokio::io::split(stream);
        let (frames, queue) = mpsc::unbounded_channel();
        let (control, mut controls) = mpsc::unbounded_channel();
        let out = Outbox { frames, queued: Arc::default() };
        let mut writer = tokio::spawn(write_loop(write, queue, out.queued.clone()));
        let seq = {
            let mut sockets = lock(&self.inner.sockets);
            let seq = sockets.next;
            sockets.next += 1;
            sockets.seq_of.insert(id.clone(), seq);
            sockets.by_seq.insert(seq, Socket { id: id.clone(), guest, deflate, closing: false, window: None, out: out.clone(), control });
            // Registered first: Bun's greeting must find the socket.
            self.inner.to_bun(json!(["open"]), data.as_bytes());
            seq
        };

        let mut decoder = Decoder::new(true, deflate, wire::MAX_CLIENT_MESSAGE);
        let mut heartbeat = interval_at(Instant::now() + HEARTBEAT, HEARTBEAT);
        let mut heard = Instant::now();
        let mut server_close: Option<(u16, String, Instant)> = None;
        // Without a close frame, the socket just broke.
        let mut ended = (1006, String::new());
        let mut broken = false;
        'socket: loop {
            let deadline = server_close.as_ref().map(|c| c.2);
            tokio::select! {
                read = read.read_buf(&mut decoder.buffer) => {
                    if !matches!(read, Ok(n) if n > 0) {
                        break;
                    }
                    loop {
                        match decoder.next_message() {
                            Ok(None) => break,
                            Ok(Some(message)) => {
                                heard = Instant::now();
                                match message {
                                    Message::Data(data) if server_close.is_none() => self.inner.receive(&id, &data),
                                    Message::Ping(payload) => out.push(wire::encode(wire::PONG, &payload, false, false)),
                                    Message::Data(_) | Message::Pong => {}
                                    Message::Close(code, reason) => {
                                        if server_close.is_none() {
                                            let _ = out.frames.send(wire::close_frame(code, "", false));
                                        }
                                        ended = (code, reason);
                                        break 'socket;
                                    }
                                }
                            }
                            Err(violation) => {
                                ended = (1006, violation.0.to_string());
                                broken = true;
                                break 'socket;
                            }
                        }
                    }
                }
                _ = heartbeat.tick() => {
                    if heard.elapsed() > SILENCE {
                        let _ = out.frames.send(wire::close_frame(1001, "Connection timeout", false));
                        ended = (1001, "Connection timeout".to_string());
                        break;
                    }
                    out.push(wire::encode(wire::PING, &[], false, false));
                }
                Some(control) = controls.recv() => match control {
                    Control::Closing(code, reason) => server_close = Some((code, reason, Instant::now() + CLOSE_GRACE)),
                    Control::Kill => {
                        broken = true;
                        break;
                    }
                },
                _ = tokio::time::sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => {
                    if let Some((code, reason, _)) = server_close.take() {
                        ended = (code, reason);
                    }
                    break;
                }
            }
        }

        let roster = {
            let mut sockets = lock(&self.inner.sockets);
            sockets.seq_of.remove(&id);
            let window = sockets.by_seq.remove(&seq).and_then(|s| s.window);
            self.inner.to_bun(json!(["close", id, ended.0, ended.1]), b"");
            window.filter(|w| !w.window_id.is_empty()).map(|_| sockets.roster())
        };
        if let Some(roster) = roster {
            self.inner.publish(&roster);
        }
        drop(out);
        if broken || tokio::time::timeout(FLUSH_GRACE, &mut writer).await.is_err() {
            writer.abort();
        }
    }
}

async fn handshake(port: u16, secret: &str) -> io::Result<(TcpStream, u16, Vec<u8>)> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await?;
    stream.set_nodelay(true)?;
    let request = format!(
        "GET /__front/hub HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\
         Sec-WebSocket-Key: dG9waWNzLWZyb250LWh1Yg==\r\nSec-WebSocket-Version: 13\r\nx-topics-front: {secret}\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).await?;
    let mut answer = Vec::new();
    loop {
        let mut chunk = [0u8; 1024];
        let read = stream.read(&mut chunk).await?;
        answer.extend_from_slice(&chunk[..read]);
        if let Some(end) = answer.windows(4).position(|w| w == b"\r\n\r\n") {
            let status = std::str::from_utf8(&answer[..end]).ok().and_then(|head| head.split(' ').nth(1)?.parse().ok());
            let rest = answer.split_off(end + 4);
            return Ok((stream, status.ok_or(io::ErrorKind::InvalidData)?, rest));
        }
        if read == 0 || answer.len() > 16 * 1024 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
    }
}

/// Reads Bun's records until the channel breaks.
async fn listen(inner: &Inner, stream: TcpStream, early: Vec<u8>) {
    let (mut read, write) = stream.into_split();
    let (frames, queue) = mpsc::unbounded_channel::<Bytes>();
    let writer = tokio::spawn(write_loop(write, queue, Arc::default()));
    *lock(&inner.bun) = Some(frames.clone());
    inner.state.send_replace(State::On);
    let mut decoder = Decoder::new(false, false, FROM_BUN_LIMIT);
    decoder.buffer.extend_from_slice(&early);
    'channel: loop {
        loop {
            match decoder.next_message() {
                Ok(None) => break,
                Ok(Some(Message::Data(record))) => inner.apply(&record),
                Ok(Some(Message::Ping(payload))) => {
                    let _ = frames.send(wire::encode(wire::PONG, &payload, false, true));
                }
                Ok(Some(Message::Pong)) => {}
                Ok(Some(Message::Close(..))) | Err(_) => break 'channel,
            }
        }
        if !matches!(read.read_buf(&mut decoder.buffer).await, Ok(n) if n > 0) {
            break;
        }
    }
    *lock(&inner.bun) = None;
    writer.abort();
}

async fn channel(inner: Arc<Inner>, port: u16, secret: String) {
    loop {
        match handshake(port, &secret).await {
            Ok((stream, 101, early)) => {
                eprintln!("[hub] the app sockets are held here");
                listen(&inner, stream, early).await;
                inner.state.send_replace(State::Connecting);
                // Bun forgot its mirrors: every window reconnects and is greeted anew.
                eprintln!("[hub] the channel to Bun broke: closing the app sockets");
                for socket in lock(&inner.sockets).by_seq.values() {
                    let _ = socket.control.send(Control::Kill);
                }
            }
            Ok((_, status, _)) => {
                if status != 404 {
                    eprintln!("[hub] Bun refused the channel ({status}): the app sockets stay Bun's");
                }
                inner.state.send_replace(State::Off);
                return;
            }
            Err(_) => tokio::time::sleep(Duration::from_millis(200)).await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_guest_is_a_paired_device_not_known_to_be_unconfined() {
        let guest = |data: &str| admitted(data).unwrap().guest;
        assert!(!guest(r#"{"id":"a","deviceId":null,"principal":null}"#));
        assert!(!guest(r#"{"id":"a","deviceId":"d","principal":{"confined":false}}"#));
        assert!(guest(r#"{"id":"a","deviceId":"d","principal":{"confined":true}}"#));
        assert!(guest(r#"{"id":"a","deviceId":"d","principal":null}"#));
    }

    #[test]
    fn a_full_queue_drops_new_frames() {
        let (frames, mut queue) = mpsc::unbounded_channel();
        let out = Outbox { frames, queued: Arc::default() };
        let frame = Bytes::from(vec![0; 1024 * 1024]);
        for _ in 0..64 {
            out.push(frame.clone());
        }
        let mut held = 0;
        while queue.try_recv().is_ok() {
            held += 1;
        }
        assert_eq!(held, BACKPRESSURE / frame.len() + 1);
    }
}
