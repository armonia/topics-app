//! One window as the hub without Bun holds it (`local.rs`): who is on it, what
//! it watches, and how a frame or the close of a revocation leaves for it.

use std::collections::{HashMap, HashSet};

use bytes::Bytes;
use serde_json::Value;
use tokio::sync::mpsc;
use topics_server_chat_around::utils::fanout;
use topics_server_core::js;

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
    /// So do those that arrive while a topic it opens is being caught up.
    pub(crate) held: Option<Vec<Held>>,
    /// Per row, how much of its text and of its reasoning the last catch-up carried, until a piece beyond it passes.
    pub(crate) told: HashMap<String, (u64, u64)>,
}

/// A frame that waits for what goes before it.
pub(crate) struct Held {
    frame: Bytes,
    about: Option<About>,
}

/// What a frame says of the text of a row.
enum About {
    /// A piece of it, and where it ends in the text or in the reasoning.
    Piece { row: String, thinking: bool, end: u64 },
    /// It is dictated again from the start: the page empties the bubble, and wants every piece.
    Again { row: String },
}

impl About {
    /// `None` for any other frame, and for a piece that does not say where it ends.
    fn of(kind: &str, payload: &str) -> Option<Self> {
        if !matches!(kind, "stream:content_chunk" | "stream:thinking_chunk" | "stream:start") {
            return None;
        }
        let frame: Value = serde_json::from_str(payload).ok()?;
        let row = frame["messageId"].as_str()?.to_string();
        match kind {
            "stream:start" => (frame["reattached"] == true).then_some(Self::Again { row }),
            _ => Some(Self::Piece { row, thinking: kind == "stream:thinking_chunk", end: frame["end"].as_u64()? }),
        }
    }
}

/// In UTF-16 units, as the pieces count.
fn length(text: &Value) -> u64 {
    text.as_str().map_or(0, |t| t.chars().map(|c| c.len_utf16() as u64).sum())
}

impl Socket {
    pub(crate) fn push(&mut self, frame: Bytes) {
        match self.held {
            Some(_) => self.hold(frame, None),
            None => self.out.push(frame),
        }
    }

    /// A broadcast: `payload` is read only while a catch-up is going out or has just gone.
    pub(crate) fn deliver(&mut self, frame: Bytes, kind: &str, payload: &str) {
        let about = (self.held.is_some() || !self.told.is_empty()).then(|| About::of(kind, payload)).flatten();
        if self.held.is_some() {
            self.hold(frame, about);
        } else if self.is_news(about.as_ref()) {
            self.out.push(frame);
        }
    }

    fn hold(&mut self, frame: Bytes, about: Option<About>) {
        let Some(held) = &mut self.held else { return };
        if held.iter().map(|h| h.frame.len()).sum::<usize>() <= BACKPRESSURE {
            held.push(Held { frame, about });
        }
    }

    /// False for a piece the window was given in a catch-up. Said twice, its text no longer began like the server's, and
    /// an older history took its place.
    fn is_news(&mut self, about: Option<&About>) -> bool {
        let row = match about {
            None => return true,
            Some(About::Again { row }) => row,
            Some(About::Piece { row, thinking, end }) => {
                let Some((text, reasoning)) = self.told.get(row) else { return true };
                let known = if *thinking { reasoning } else { text };
                if end <= known {
                    return false;
                }
                row
            }
        };
        // The pieces of a row leave in order: nothing before this one is still to come.
        self.told.remove(row);
        true
    }

    /// Sends `first`, then what waited for it, without the pieces the catch-ups in `first` already carry. One of those
    /// may also leave after this: it joined the text before the catch-up was read, and is said only now.
    pub(crate) fn release(&mut self, first: &[Value]) {
        // Nothing held: the device was revoked meanwhile.
        let Some(held) = self.held.take() else { return };
        for frame in first {
            self.send(&js::stringify(frame), frame["type"].as_str().unwrap_or_default());
            if let (Some("stream:catchup"), Some(row)) = (frame["type"].as_str(), frame["messageId"].as_str()) {
                self.told.insert(row.to_string(), (length(&frame["content"]), length(&frame["thinking"])));
            }
        }
        for Held { frame, about } in held {
            if self.is_news(about.as_ref()) {
                self.out.push(frame);
            }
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
