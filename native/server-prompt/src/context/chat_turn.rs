//! `server/routes/chat-context.ts`: the envelope and message list of a turn.

use topics_server_core::rusqlite::{self, Connection};

use super::adapt::compose_system_messages;
use super::assemble::assemble_topic_context;
use crate::api::*;
use crate::jsx;
use crate::ports::ContextPorts;

/// `DEFAULT_CONTEXT_WINDOW` of `shared/context-thresholds.ts`.
const DEFAULT_CONTEXT_WINDOW: u64 = 1_000_000;

/// What `assembleTurnContext` reads off the chat turn.
#[derive(Debug, Clone, Default)]
pub struct TurnInput {
    pub session_key: String,
    pub has_topic: bool,
    pub topic_fast_mode: bool,
    pub turn_user_content: String,
    pub last_user_message_id: Option<String>,
    /// Row ids of answers carried in front of the person's message.
    pub carried_row_ids: Vec<String>,
    pub plan_mode: bool,
    /// `body.fastMode === true`.
    pub body_fast_mode: bool,
    /// `body.contextMode === "lean"`.
    pub body_lean: bool,
    /// The request's messages, used only without a topic.
    pub messages: Vec<ProviderChatMessage>,
}

/// Returns the envelope and `finalMessages`.
pub fn assemble_turn_context(db: &Connection, ports: &dyn ContextPorts, turn: &TurnInput) -> rusqlite::Result<(ContextEnvelope, Vec<ProviderChatMessage>)> {
    let envelope = if turn.has_topic {
        // A resume onto an empty conversation must re-ground with the full
        // envelope: this turn's own row is already stored, hence `> 1`.
        let lean = turn.body_lean
            && db.query_row("SELECT COUNT(*) FROM messages WHERE session_key = ?", [&turn.session_key], |r| r.get::<_, i64>(0))? > 1;
        assemble_topic_context(
            db,
            ports,
            &AssembleArgs {
                session_key: turn.session_key.clone(),
                provider_name: "(pending)".into(),
                user_message_override: Some(UserMessage { content: turn.turn_user_content.clone(), message_id: turn.last_user_message_id.clone() }),
                include_last_user_in_history: false,
                also_in_user_message: turn.carried_row_ids.clone(),
                plan_mode: turn.plan_mode,
                fast_mode: turn.body_fast_mode || turn.topic_fast_mode,
                lean_context: lean,
                ..Default::default()
            },
        )?
    } else {
        let mut history: Vec<ProviderChatMessage> = turn.messages.iter().filter(|m| m.role == "user" || m.role == "assistant").cloned().collect();
        history.pop();
        ContextEnvelope {
            topic_id: String::new(),
            session_key: turn.session_key.clone(),
            provider_name: "(pending)".into(),
            provider_strategy: ProviderContextStrategy::HistoryAware,
            session_meta: None,
            system_blocks: Vec::new(),
            history,
            user_message: UserMessage { content: turn.turn_user_content.clone(), message_id: None },
            lean: None,
            diagnostics: ContextDiagnostics {
                total_tokens: 0,
                budget_limit: DEFAULT_CONTEXT_WINDOW,
                budget_percent: 0,
                dropped_history_turns: 0,
                history_entries: Vec::new(),
                warnings: Vec::new(),
                assembled_at: jsx::now_ms(),
                fast_mode: None,
            },
        }
    };
    let mut messages = compose_system_messages(&envelope.system_blocks);
    messages.extend(envelope.history.iter().cloned());
    messages.push(ProviderChatMessage { role: "user".into(), content: envelope.user_message.content.clone() });
    Ok((envelope, messages))
}
