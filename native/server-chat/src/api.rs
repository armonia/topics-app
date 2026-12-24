//! The public surface of the crate: the types and functions of the life of a
//! turn (open, chunks arriving, close, interruption, queue, resume after a
//! restart). First published as signatures; the bodies land behind them.

use serde_json::Value;
use topics_server_core::rusqlite::Connection;

/// A content block of a message row, kept as the JSON it is stored as.
pub type Block = Value;

/// Who holds a session's turn open.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TurnSource {
    Route,
    Cli,
    Boot,
}

/// What a window needs to know about one session's turn (`turn:state`).
#[derive(Debug, Clone, PartialEq)]
pub struct TurnState {
    pub session_key: String,
    pub boot: String,
    pub as_of: u64,
    pub turn_id: u64,
    pub open: bool,
    pub stopped: bool,
    pub awaits_human: bool,
    pub last_stop: Option<u64>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct TurnEnd {
    pub stopped: bool,
    pub awaits_human: bool,
}

/// What the server needs to write the row of a message queued into a running turn.
#[derive(Debug, Clone, PartialEq)]
pub struct SteerItem {
    pub id: String,
    pub text: String,
    pub meta: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SteerOutcome {
    Taken,
    Returned,
    Held,
    Unknown,
}

/// May this turn start? (`services/turn-gate.ts`)
#[derive(Debug, Clone, PartialEq)]
pub struct GateAnswer {
    pub allowed: bool,
    pub reason: Option<&'static str>,
    pub message: Option<String>,
}

/// What the boot sweep does with a chat (`lib/ripresa-boot.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResumeVerdict {
    Resend,
    Capped,
    No,
    Unanswered,
}

/// The chunks and tools of one live turn, and the writer of its row.
pub trait TurnBody {
    /// A piece of the answer arrived. It is never dropped: it reaches the row at
    /// the latest on [`TurnBody::flush`], [`TurnBody::stop`] or the close.
    fn push_text(&mut self, db: &Connection, delta: &str) -> Result<(), String>;
    fn push_thinking(&mut self, db: &Connection, delta: &str) -> Result<(), String>;
    /// Writes now what the row does not have yet.
    fn flush(&mut self, db: &Connection) -> Result<(), String>;
    /// The turn closes on a failure: writes the work still owed, then stops.
    fn stop(&mut self, db: &Connection) -> Result<(), String>;
}

/// The one answer to "is a turn open on this session?".
pub trait Turns {
    fn set(&self, session_key: &str, source: TurnSource, on: bool) -> Option<TurnState>;
    fn note_end(&self, session_key: &str, end: TurnEnd);
    fn is_open(&self, session_key: &str, ignore: &[TurnSource]) -> bool;
    fn state_of(&self, session_key: &str) -> TurnState;
    /// Queues a message into the running turn; `None` when it takes none.
    fn offer(&self, session_key: &str, text: &str, meta: Value) -> Option<SteerItem>;
}
