//! The short memory between two calls of the same person (`call-memory.ts`):
//! the thread of one conversation, not an archive. The host owns it.

use crate::js;
use std::collections::HashMap;

/// Past this the second call is a new conversation.
pub const RESUME_WINDOW: f64 = 600_000.0;

#[derive(Debug, Clone, PartialEq)]
pub struct PreviousCall {
    pub lines: Vec<String>,
    pub dropped: bool,
    pub ago_min: f64,
}

#[derive(Default)]
pub struct CallMemory {
    last: HashMap<String, (Vec<String>, bool, f64)>,
}

impl CallMemory {
    /// A call nobody talked in leaves nothing.
    pub fn remember(&mut self, who: &str, lines: &[String], dropped: bool, at: f64) {
        if !lines.is_empty() {
            self.last.insert(who.to_string(), (lines.to_vec(), dropped, at));
        }
    }

    /// The call before, if it ended a short while ago: used once, then forgotten.
    pub fn previous(&mut self, who: &str, now: f64, window_ms: f64) -> Option<PreviousCall> {
        let (lines, dropped, at) = self.last.remove(who)?;
        if now - at > window_ms {
            return None;
        }
        Some(PreviousCall { lines, dropped, ago_min: js::round((now - at) / 60_000.0).max(1.0) })
    }
}
