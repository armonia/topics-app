//! The public surface of the crate. The wiring reads this file and `ports`; the
//! bodies live in the modules it re-exports.
//!
//! Rows and wire objects that Bun passes around as JSON stay `serde_json::Value`
//! so that key order and unknown keys survive. Time is a parameter, and
//! everything owned by another part of the server is a trait of `ports`.

// --- Questions to the person -------------------------------------------------

pub use crate::answer_relay::{owed_answer_of, AnswerRelay, Carry, FirstModelEvent, OwedAnswer};
pub use crate::ask_answer_routing::{recent_active_rows, row_carrying_ask, row_carrying_tool, rows_carry_ask, AskRow};
pub use crate::waiting_ask::waiting_ask_started_at;

// --- Goals, plans and wakes --------------------------------------------------

pub use crate::goal_continuation::{background_of_turn, continuation_body, continuation_outcome, GoalContinuation};
pub use crate::goals::{
    close_goal, get_active_goal, get_goal, goal_context_content, goal_tools_hint_content, list_goals, promote_goal,
    reopen_goal, replace_steps, set_goal, set_goal_loop, GoalError, LoopUpdate,
};
pub use crate::hook_continuation::{continue_after_turn_end_hook, goal_bought_turn, hook_chain_length, last_row_id_of, OwedNudges};
pub use crate::saving_hold::{format_until, panel_question, Intercept, SavingHold};
pub use crate::subagent_wake::{
    is_no_news_reply, is_urgent_result, result_wakes_parent, subagent_result_card, subagent_wake_text, SubagentWake,
    SubagentWakeHub, WakeRequest,
};
pub use crate::user_row_marks::{answers_wake_row, repeated_row_marks, user_row_marks};

// --- Tool results ------------------------------------------------------------

pub use crate::media_ownership::attribute_media;
pub use crate::media_size::MediaSizer;
pub use crate::reattach_merge::{merge_reattached_row, replayed_view, AdoptedRow};
pub use crate::tool_finalize_status::{failed_tool_text, tool_outcome_at_turn_end};
pub use crate::tool_grants::{
    add_project_tool_grant, add_tool_grant, decide_grant, decide_grant_for_tool, decide_grant_for_tool_in_project, list_project_grant_patterns, list_tool_grants,
    remove_tool_grant,
};
pub use crate::tool_output_store::{
    backfill_tool_outputs_tick, blocks_column, restore_blocks_json, restore_tool_outputs, split_tool_outputs,
    write_split_row, Backfill,
};

// --- Commands and routes -----------------------------------------------------

pub use crate::autoname::{handle_auto_name, run_naming};
pub use crate::browser_bridge::BrowserBridge;
pub use crate::claude_pane_args::claude_pane_args;
pub use crate::clear_policy::{clear_action_for, ClearAction};
pub use crate::command_routing::{declared_provider_name, fallback_model_for, reasoning_elsewhere_message};
pub use crate::control_tools::{control_tools, dispatch_control_tool_call, is_control_tool, ControlToolError};
pub use crate::live_work::{live_children_of, live_work_of};
pub use crate::outbound::{google_call_writes, handle_outbound, payload_digest};
pub use crate::person_key::{handle_person_key, person_key_changed, person_key_enroll_requested};
pub use crate::slash_command_menu::{describe_slash_file, slash_menu_entries};
pub use crate::subagent_processes::subagent_processes;

// --- Closing notices and the life of a turn ----------------------------------

pub use crate::channel_recall::ChannelRecall;
pub use crate::closed_outside::{end_reattach_leg, finalize_stale_row, relight_reattached_row};
pub use crate::crashed_turn_notice::{crashed_turn_notice, send_failure_notice};
pub use crate::gateway_sse_consumer::GatewaySseProcessor;
pub use crate::quiescence::{describe_in_flight, quiescence_verdict, unrecoverable_holders, SharedWait};
pub use crate::stall_detector::{arm_stall_detector, StallDetector};
pub use crate::subagent_watch::SubagentWatcher;

// --- Errors ------------------------------------------------------------------

/// What `utils::match_route` refuses, with the message Bun throws.
#[derive(Debug, Clone, PartialEq)]
pub struct ApiError(pub String);

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ApiError {}
