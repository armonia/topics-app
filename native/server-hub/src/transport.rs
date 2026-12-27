//! One app socket on the wire, whoever decides what is said on it: the bounded
//! queue, the writer, and the read loop with its heartbeat and closing handshake.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::{interval_at, Instant};

use crate::wire::{self, Decoder, Message};

/// `backpressureLimit` of `Bun.serve`: past it a new frame is dropped.
pub(crate) const BACKPRESSURE: usize = 16 * 1024 * 1024;
/// `WS_HEARTBEAT_INTERVAL_MS` and `WS_TIMEOUT_MS` of `server/boot/terminals-ws.ts`.
const HEARTBEAT: Duration = Duration::from_secs(30);
const SILENCE: Duration = Duration::from_secs(90);
/// How long a closing handshake, and the last bytes of a socket, are waited for.
const CLOSE_GRACE: Duration = Duration::from_secs(5);
const FLUSH_GRACE: Duration = Duration::from_secs(1);

pub(crate) enum Control {
    /// The server closes this socket; the close frame is already queued.
    Closing(u16, String),
    Kill,
}

/// The sending side of one socket.
#[derive(Clone)]
pub(crate) struct Outbox {
    pub frames: mpsc::UnboundedSender<Bytes>,
    queued: Arc<AtomicUsize>,
}

impl Outbox {
    pub fn push(&self, frame: Bytes) {
        if self.queued.load(Ordering::Relaxed) > BACKPRESSURE {
            return;
        }
        self.queued.fetch_add(frame.len(), Ordering::Relaxed);
        let _ = self.frames.send(frame);
    }
}

pub(crate) async fn write_loop<W: AsyncWrite + Unpin>(mut socket: W, mut frames: mpsc::UnboundedReceiver<Bytes>, queued: Arc<AtomicUsize>) {
    while let Some(frame) = frames.recv().await {
        if socket.write_all(&frame).await.is_err() || socket.flush().await.is_err() {
            return;
        }
        queued.fetch_sub(frame.len().min(queued.load(Ordering::Relaxed)), Ordering::Relaxed);
    }
    let _ = socket.shutdown().await;
}

pub(crate) struct Controls {
    pub sender: mpsc::UnboundedSender<Control>,
    receiver: mpsc::UnboundedReceiver<Control>,
}

/// The frames of a socket that wait for a writer.
pub(crate) struct Queue(mpsc::UnboundedReceiver<Bytes>);

/// The queues of a socket whose bytes do not flow yet.
pub(crate) fn queues() -> (Outbox, Controls, Queue) {
    let (frames, queue) = mpsc::unbounded_channel();
    let (sender, receiver) = mpsc::unbounded_channel();
    (Outbox { frames, queued: Arc::default() }, Controls { sender, receiver }, Queue(queue))
}

pub(crate) fn start_writer<W: AsyncWrite + Unpin + Send + 'static>(write: W, queue: Queue, out: &Outbox) -> JoinHandle<()> {
    tokio::spawn(write_loop(write, queue.0, out.queued.clone()))
}

/// The writing half of a socket just upgraded.
pub(crate) struct Link {
    pub out: Outbox,
    pub controls: Controls,
    pub writer: JoinHandle<()>,
}

pub(crate) fn open<W: AsyncWrite + Unpin + Send + 'static>(write: W) -> Link {
    let (out, controls, queue) = queues();
    let writer = start_writer(write, queue, &out);
    Link { out, controls, writer }
}

/// How a socket ended, as Bun's `close` handler is told.
pub(crate) struct Ended {
    pub code: u16,
    pub reason: String,
    /// Nothing more can be written.
    pub broken: bool,
}

/// Reads the socket to its end; `data` gets every message, in order.
pub(crate) async fn read_loop<R: AsyncRead + Unpin>(mut read: R, deflate: bool, out: &Outbox, mut controls: Controls, mut data: impl FnMut(Vec<u8>)) -> Ended {
    let mut decoder = Decoder::new(true, deflate, wire::MAX_CLIENT_MESSAGE);
    let mut heartbeat = interval_at(Instant::now() + HEARTBEAT, HEARTBEAT);
    let mut heard = Instant::now();
    let mut server_close: Option<(u16, String, Instant)> = None;
    // Without a close frame, the socket just broke.
    let mut ended = Ended { code: 1006, reason: String::new(), broken: false };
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
                                Message::Data(payload) if server_close.is_none() => data(payload),
                                Message::Ping(payload) => out.push(wire::encode(wire::PONG, &payload, false, false)),
                                Message::Data(_) | Message::Pong => {}
                                Message::Close(code, reason) => {
                                    if server_close.is_none() {
                                        let _ = out.frames.send(wire::close_frame(code, "", false));
                                    }
                                    (ended.code, ended.reason) = (code, reason);
                                    break 'socket;
                                }
                            }
                        }
                        Err(violation) => {
                            ended = Ended { code: 1006, reason: violation.0.to_string(), broken: true };
                            break 'socket;
                        }
                    }
                }
            }
            _ = heartbeat.tick() => {
                if heard.elapsed() > SILENCE {
                    let _ = out.frames.send(wire::close_frame(1001, "Connection timeout", false));
                    (ended.code, ended.reason) = (1001, "Connection timeout".to_string());
                    break;
                }
                out.push(wire::encode(wire::PING, &[], false, false));
            }
            Some(control) = controls.receiver.recv() => match control {
                Control::Closing(code, reason) => server_close = Some((code, reason, Instant::now() + CLOSE_GRACE)),
                Control::Kill => {
                    ended.broken = true;
                    break;
                }
            },
            _ = tokio::time::sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => {
                if let Some((code, reason, _)) = server_close.take() {
                    (ended.code, ended.reason) = (code, reason);
                }
                break;
            }
        }
    }
    ended
}

/// Waits a moment for the queued bytes to leave. Every `Outbox` must be dropped first.
pub(crate) async fn finish(mut writer: JoinHandle<()>, broken: bool) {
    if broken || tokio::time::timeout(FLUSH_GRACE, &mut writer).await.is_err() {
        writer.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
