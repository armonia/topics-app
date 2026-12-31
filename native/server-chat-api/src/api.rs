//! The public surface of the crate.

pub use crate::markers::{compute_clean_broadcast_delta, strip_slow_annotation, STREAM_SLOW_ANNOTATION};
pub use crate::policy::{
    full_id_of_session_key, is_turn_still_live, resolve_full_id_session_key, should_consult_broker, BrokerTurnState,
    HistoryCleanupInput,
};
pub use crate::session_status::session_status;

/// No table has Rust as its one writer yet: every write goes through a port.
pub const OWNED_TABLES: &[&str] = &[];

pub use crate::intake::{
    mark_held_row, HELD_ROWS_SQL,
    background_for_attention, close_crashed_turn, drive_outcome, finalize_turn_activity, end_turn_attention, finish_scope, gateway_done, gateway_stream_end,
    followed_by_key, intake, paint_panel, prepare_send, replay_returned_steer, resend_held_chat, chat_lane, resolve_turn_provider, run_http_fallback,
    HeldSend,
    end_request, setup_failed,
    settle_panel, start_turn_attention, steer_status, steered_taken, store_user_row, supersede_open_questions, take_turn_checkpoint,
    Answer, ChatRequest, DriveEnd, GatewayTools, IntakeState, Outcome, Route, SendMode, SendPlan, SteerItem, TurnScope, HELD_CHAT_RETRY,
};

pub use crate::topics::projects::{bind_topic_to_project, resolve_project_ref, workspace_projects};
pub use crate::topics::ui_state::{
    purge_topic_from_ui_state, remove_project_pin_from_ui_state_value, remove_topic_from_ui_state_value,
    restore_topic_in_ui_state, retract_topic_tombstone_from_ui_state_value, unpin_project_from_ui_state,
};
pub use crate::topics::project_archive::note_of_project_pin;
pub use crate::topics::update::parent_id_of;
pub use crate::stream::{next_of, sse_body, drive_turn, TurnMessage, ChatStream, ProviderEvent, ToolDone, TurnInput, Windows};
pub use crate::approvals::permission::{permission_label, UNANNOUNCED_PERMISSION_GRACE_MS};
pub use crate::approvals::Answer as ApprovalAnswer;
pub use crate::terminal::bridge_messages::BridgeMessages;
pub use crate::terminal::session_create::{
    auto_name_claude_session, auto_name_codex_session, auto_name_opencode_session, auto_name_sweeps, create_session, SessionRequest,
};

pub use crate::sessions::{open_project, router as sessions_router};
