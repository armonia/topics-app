//! The public surface of the crate.

pub use crate::markers::{compute_clean_broadcast_delta, strip_slow_annotation, STREAM_SLOW_ANNOTATION};
pub use crate::policy::{
    full_id_of_session_key, is_turn_still_live, resolve_full_id_session_key, should_consult_broker, BrokerTurnState,
    HistoryCleanupInput,
};
pub use crate::session_status::session_status;

/// No table has Rust as its one writer yet: every write goes through a port.
pub const OWNED_TABLES: &[&str] = &[];
pub use crate::stream::{ChatStream, ProviderEvent, ToolDone, TurnInput, Windows};
