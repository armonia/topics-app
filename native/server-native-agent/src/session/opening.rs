//! The line the host of a turn has to get before it can write anything: the spec,
//! or the Stop that overtook it. Kept to be sent again until the host has written.

use topics_server_core::js;

/// How long the host has to answer a line it was sent before the line counts as lost.
const OPENING_ANSWER_MS: i64 = 30_000;
const OPENING_RESENDS: u32 = 2;

pub(super) struct Opening {
    line: Option<String>,
    sent_at: i64,
    resends: u32,
}

/// What to do with a host that is alive and has written nothing.
#[derive(Debug, PartialEq)]
pub(super) enum Silence {
    Wait,
    SendAgain,
    GiveUp,
}

impl Opening {
    pub(super) fn new(line: Option<String>) -> Self {
        Self { line, sent_at: js::now_ms(), resends: 0 }
    }

    pub(super) fn is_kept(&self) -> bool {
        self.line.is_some()
    }

    /// A host that has written anything got its turn: the line, the whole conversation as
    /// text, is never sent again.
    pub(super) fn forget(&mut self) {
        self.line = None;
    }

    /// Counts a new sending when it answers [`Silence::SendAgain`].
    pub(super) fn on_silence(&mut self, now: i64) -> Silence {
        if now - self.sent_at < OPENING_ANSWER_MS {
            return Silence::Wait;
        }
        if self.line.is_none() || self.resends >= OPENING_RESENDS {
            return Silence::GiveUp;
        }
        self.resends += 1;
        Silence::SendAgain
    }

    /// Safe to repeat: a host runs one spec per tag, also after its turn ended.
    /// A socket gone again comes back through its own reconnect.
    pub(super) fn send_again(&mut self, now: i64, write: impl FnOnce(&str) -> bool) {
        if self.line.as_deref().is_some_and(write) {
            self.sent_at = now;
        }
    }
}
