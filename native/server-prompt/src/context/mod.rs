//! `server/context/`, `routes/chat-context.ts`, `boot/resolve-context-topic.ts`.

pub mod adapt;
pub mod assemble;
pub mod chat_turn;
pub mod driver;
pub mod inline_sent;
pub mod resolve_topic;
pub mod snapshots;

use crate::api::ProviderContextStrategy;

/// `getProviderStrategy`: the declared strategy, else from the `history` capability.
pub fn provider_strategy(declared: Option<ProviderContextStrategy>, has_history: bool) -> ProviderContextStrategy {
    declared.unwrap_or(if has_history { ProviderContextStrategy::HistoryAware } else { ProviderContextStrategy::InlineSystem })
}

pub use driver::drive;

#[cfg(test)]
mod tests {
    use topics_server_core::rusqlite::Connection;

    use super::driver::World;
    use crate::api::*;
    use crate::ports::TopicView;

    #[test]
    fn a_lean_turn_carries_the_prompt_and_the_folder_only() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE messages (id TEXT, session_key TEXT)").unwrap();
        let folder = std::env::temp_dir().display().to_string();
        let world = World {
            topics: vec![TopicView { id: "t".into(), session_key: "topic:t".into(), system_prompt: Some("role".into()), ..Default::default() }],
            cwds: [("t".to_string(), folder)].into(),
            ..Default::default()
        };
        // History comes from the caller, so the thread tables are not needed.
        let args = AssembleArgs {
            session_key: "topic:t".into(),
            lean_context: true,
            history_override: Some(vec![HistoryMessage { id: "m".into(), role: "user".into(), content: " hi ".into(), partial: false }]),
            ..Default::default()
        };
        let envelope = assemble_topic_context(&db, &world, &args).unwrap();
        let ids: Vec<&str> = envelope.system_blocks.iter().map(|b| b.id.as_str()).collect();
        assert_eq!(ids, ["prompt:system", "template:project-awareness"]);
        assert_eq!(envelope.history, [ProviderChatMessage { role: "user".into(), content: "hi".into() }]);
        assert_eq!(envelope.lean, Some(true));
    }

    #[test]
    fn a_slash_command_travels_bare_and_marks_nothing() {
        let db = Connection::open_in_memory().unwrap();
        let args = AssembleArgs {
            provider_name: "claude-code".into(),
            provider_strategy: ProviderContextStrategy::InlineSystem,
            history_override: Some(Vec::new()),
            user_message_override: Some(UserMessage { content: "/compact".into(), message_id: None }),
            ..Default::default()
        };
        let envelope = assemble_topic_context(&db, &World::default(), &args).unwrap();
        let payload = adapt_envelope(&envelope, &AdaptOptions::default());
        assert_eq!(payload.user_content, "/compact");
        assert!(payload.inline_slots.is_none());
    }
}
