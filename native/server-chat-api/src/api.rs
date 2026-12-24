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
    background_for_attention, close_crashed_turn, drive_outcome, finalize_turn_activity, end_turn_attention, finish_scope, gateway_done, gateway_stream_end,
    intake, paint_panel, prepare_send, replay_returned_steer, resend_held_chat, resolve_turn_provider, run_http_fallback,
    end_request, setup_failed,
    settle_panel, start_turn_attention, steer_status, steered_taken, store_user_row, supersede_open_questions, take_turn_checkpoint,
    Answer, ChatRequest, DriveEnd, GatewayTools, IntakeState, Outcome, Route, SendMode, SendPlan, SteerItem, TurnScope,
};
