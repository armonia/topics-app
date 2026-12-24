//! The public surface of the crate.

pub use crate::markers::{compute_clean_broadcast_delta, strip_slow_annotation, STREAM_SLOW_ANNOTATION};
pub use crate::policy::{
    full_id_of_session_key, is_turn_still_live, resolve_full_id_session_key, should_consult_broker, BrokerTurnState,
    HistoryCleanupInput,
};
pub use crate::session_status::session_status;

/// No table has Rust as its one writer yet: every write goes through a port.
pub const OWNED_TABLES: &[&str] = &[];

pub use crate::topics::projects::{bind_topic_to_project, resolve_project_ref, workspace_projects};
pub use crate::topics::ui_state::{
    purge_topic_from_ui_state, remove_project_pin_from_ui_state_value, remove_topic_from_ui_state_value,
    restore_topic_in_ui_state, retract_topic_tombstone_from_ui_state_value, unpin_project_from_ui_state,
};
pub use crate::topics::update::parent_id_of;
