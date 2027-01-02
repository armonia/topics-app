//! The first half of the chat turn engine: `server/routes/chat.ts`,
//! `chat-prepare`, `chat-provider`, `chat-run`, `chat-fallback`,
//! `chat-saving-hold`, `chat-steer` and `chat-turn-scope`.

use serde_json::{json, Map, Value};

pub mod fake;
#[cfg(test)]
mod tests;
mod fallback;
mod gate;
mod js;
mod notices;
mod own_words;
mod prepare;
mod provider;
mod rows;
mod run;
mod saving;
mod steering;
mod waiting;

pub use fallback::{gateway_done, gateway_stream_end, run_http_fallback, FallbackFail, GatewayTools};
pub use gate::{followed_by_key, intake, steer_status, ChatRequest, IntakeState, Outcome};
pub use waiting::{held_mark, mark_held_row, Opening, Waiting, WaitingRoom, Batch, Taken, WaitingStore, HELD_ROWS_SQL, PAUSED_PROJECT};
pub use notices::{background_for_attention, bump_topic_activity, end_turn_attention, finalize_turn_activity, start_turn_attention, supersede_open_questions, close_crashed_turn};
pub use prepare::{prepare_turn_messages, take_turn_checkpoint};
pub use provider::{carried_heard, end_request, finish_scope, resolve_turn_provider};
pub use rows::mark_held_rows;
pub use run::{drive_outcome, prepare_send, DriveEnd, SendMode, SendPlan, setup_failed};
pub use saving::{paint_panel, settle_panel, store_user_row};
pub use steering::{replay_returned_steer, resend_held_chat, restore_line, steered_taken, chat_lane, HeldSend, ReplayOutcome, Route, SteerItem, SteerMeta, HELD_CHAT_RETRY};

/// The route's answer.
#[derive(Debug, Clone, PartialEq)]
pub enum Answer {
    Json { status: u16, body: Value },
    /// A whole `text/event-stream` body.
    Sse { body: String },
    /// The TypeScript throws here: the server's own error handler answers.
    Thrown(String),
}

impl Answer {
    pub fn json(status: u16, body: Value) -> Self {
        Answer::Json { status, body }
    }

    pub(crate) fn error(status: u16, error: &str, code: &str) -> Self {
        Self::json(status, json!({ "error": error, "code": code }))
    }
}

/// `chat-turn-scope.ts`: what the units of one turn share. The intake fills it;
/// the stream half reads it.
#[derive(Debug, Clone, Default)]
pub struct TurnScope {
    pub body: Value,
    pub session_key: String,
    pub matched_topic: Option<Value>,
    pub messages: Value,
    pub last_user_msg: Value,
    pub turn_user_content: Value,
    pub idempotency_key: Option<String>,
    pub idempotency_slot: Option<String>,
    pub resume_attempt: i64,
    pub dispatched: bool,
    pub dispatched_for: Vec<String>,
    pub board_agent_turn: bool,
    pub global_orchestrator: bool,
    pub forced_global_provider: Option<crate::ports::ProviderInfo>,
    pub explicit_provider: Option<crate::ports::ProviderInfo>,
    pub turn_model_override: Option<String>,
    pub plan_mode: bool,
    pub fast_mode_requested: bool,
    pub is_reattach: bool,
    pub is_woken: bool,
    pub adotta_turno_vivo: bool,
    pub native_child_chat: bool,
    pub sent_by_agent: bool,
    pub sent_by_person: bool,
    /// Who sent this message and to whom, worked out by the server: `route`, `cards`.
    pub sender: Value,
    pub continuation: bool,
    /// `{answers: [..]}` of the answer relay.
    pub carry: Option<Value>,
    /// `{id, text}`: results of sub-agents this turn takes along.
    pub held_results: Option<Value>,
    /// Set by the stream half at the first model event: the answers reached it.
    pub turn_started: bool,
    /// `(rowId, content)` of the rows this message carries: owed answers, and
    /// the messages that waited for the chat.
    pub carried: Vec<(String, String)>,
    /// The row of this turn's own message.
    pub lead_row: Option<String>,
    /// The listed messages this turn holds until the model speaks.
    pub batch: Option<std::sync::Arc<waiting::Batch>>,
    /// Holds the chat until the turn's stream is registered.
    pub opening: Option<std::sync::Arc<Opening>>,
    /// `(projectPath, label)` of the checkpoint to take.
    pub turn_checkpoint_mark: Option<(String, String)>,
    // filled after the context assembly
    pub topic_provider: crate::ports::ProviderInfo,
    pub override_model: Option<String>,
    pub spawned_model: Option<String>,
    pub fast_mode_active: bool,
    pub use_ws: bool,
}

pub(crate) fn obj(pairs: Vec<(&str, Option<Value>)>) -> Value {
    Value::Object(pairs.into_iter().filter_map(|(k, v)| v.map(|v| (k.to_string(), v))).collect::<Map<_, _>>())
}

/// The two-event stream of a command or a fallback answer.
pub(crate) fn sse_answer(content: &str) -> String {
    let quoted = topics_server_core::js::stringify(&Value::from(content));
    format!("data: {{\"choices\":[{{\"index\":0,\"delta\":{{\"role\":\"assistant\"}}}}]}}\n\ndata: {{\"choices\":[{{\"index\":0,\"delta\":{{\"content\":{quoted}}},\"finish_reason\":\"stop\"}}]}}\n\ndata: [DONE]\n\n")
}
