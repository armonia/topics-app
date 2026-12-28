//! Whether the "the session died, I am resuming" note still says something true
//! (`server/lib/dead-run-note.ts`).

/// Only while the card is still working.
pub fn should_announce_resume(status: Option<&str>) -> bool {
    status == Some("in_progress")
}

/// The opening of that note, shared with the store that replaces it.
pub const DEAD_SESSION_NOTE: &str = "La sessione dell'agent è morta";
