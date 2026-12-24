//! `shared/chat-fork.ts`: how a chat's memory survives a fork, per runtime.

use crate::ports::DirectProviders;

/// The id prefix of a topic created only to answer `/btw`.
pub const SIDE_QUESTION_TOPIC_PREFIX: &str = "side-question-";

pub fn is_side_question_topic_id(id: &str) -> bool {
    id.starts_with(SIDE_QUESTION_TOPIC_PREFIX)
}

/// `claude-cli`, `codex-cli`, `db-history`, or `None` when the runtime cannot fork.
pub fn fork_mode_for(provider: Option<&str>, direct: &dyn DirectProviders) -> Option<&'static str> {
    let name = provider.filter(|n| !n.is_empty())?;
    match name {
        "claude-code" | "claude-code-team" => Some("claude-cli"),
        "codex" => Some("codex-cli"),
        "topics" | "claude" | "openai" => Some("db-history"),
        _ if name.starts_with("topics:") || direct.is_direct_provider_name(name) => Some("db-history"),
        _ => None,
    }
}
