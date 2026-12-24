//! `server/lib/session-parking.ts`: the one door that puts a topic's session to
//! rest. The process-wide injection of Bun is the argument here: no tracker
//! wired means no-op.

use crate::ports::ParkableTracker;

/// Moves the session of `session_key` to `dormant`, if it has one. Never fails.
pub fn park_topic_session(tracker: Option<&dyn ParkableTracker>, session_key: Option<&str>) {
    let (Some(tracker), Some(key)) = (tracker, session_key.filter(|k| !k.is_empty())) else { return };
    let outcome = tracker.claude_session_id(key).and_then(|id| match id.filter(|id| !id.is_empty()) {
        Some(id) => tracker.note_dormant(&id),
        None => Ok(()),
    });
    if let Err(error) = outcome {
        eprintln!("[session-parking] park of {key} failed: {error}");
    }
}
