//! One window as the hub without Bun holds it (`local.rs`): who is on it, what
//! it watches, and how a frame or the close of a revocation leaves for it.

use std::collections::HashSet;

use bytes::Bytes;
use tokio::sync::mpsc;
use topics_server_chat_around::utils::fanout;

use crate::local::Visitor;
use crate::presence::Window;
use crate::transport::{Control, Outbox, BACKPRESSURE};
use crate::wire;

/// `MIN_COMPRESS_BYTES` of `server/lib/compress-json.ts`.
const MIN_COMPRESS_BYTES: usize = 1400;

pub(crate) struct Socket {
    pub(crate) visitor: Visitor,
    pub(crate) remote: bool,
    pub(crate) webkit: bool,
    pub(crate) deflate: bool,
    pub(crate) desktop_shell: bool,
    pub(crate) closing: bool,
    pub(crate) focused: Option<String>,
    /// `None` until the first `subscribe`: such a window gets every delta.
    pub(crate) open_topics: Option<HashSet<String>>,
    pub(crate) window: Option<Window>,
    pub(crate) out: Outbox,
    pub(crate) control: mpsc::UnboundedSender<Control>,
    /// Frames that arrive while the greeting is being composed leave after it.
    pub(crate) held: Option<Vec<Bytes>>,
}

impl Socket {
    pub(crate) fn push(&mut self, frame: Bytes) {
        match &mut self.held {
            Some(held) => {
                if held.iter().map(Bytes::len).sum::<usize>() <= BACKPRESSURE {
                    held.push(frame);
                }
            }
            None => self.out.push(frame),
        }
    }

    /// `shouldCompressFrame`; Bun counts the UTF-16 units of the payload.
    pub(crate) fn compresses(&self, payload: &str, kind: &str) -> bool {
        self.deflate && self.remote && !self.webkit && kind != "frame" && payload.len() >= MIN_COMPRESS_BYTES && payload.encode_utf16().count() >= MIN_COMPRESS_BYTES
    }

    /// Closes it as the socket of a revoked device.
    pub(crate) fn revoke(&mut self) {
        let (code, reason) = fanout::DEVICE_REVOKED;
        self.closing = true;
        // Nothing held for it may follow the revocation.
        self.held = None;
        // Past the bound too: a revoked device must hear the close.
        let _ = self.out.frames.send(wire::close_frame(code, reason, false));
        let _ = self.control.send(Control::Closing(code, reason.to_string()));
    }

    pub(crate) fn send(&mut self, payload: &str, kind: &str) {
        let packed = if self.compresses(payload, kind) { wire::deflate(payload.as_bytes()) } else { None };
        let frame = match packed {
            Some(small) => wire::encode(wire::TEXT, &small, true, false),
            None => wire::encode(wire::TEXT, payload.as_bytes(), false, false),
        };
        self.push(frame);
    }
}
