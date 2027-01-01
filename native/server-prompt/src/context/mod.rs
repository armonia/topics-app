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
    use crate::ports::{SourceFile, TopicView};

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

    // @covers CHAT-FORK-08
    #[test]
    fn a_limited_chat_gets_nothing_of_the_owner() {
        let db = Connection::open_in_memory().unwrap();
        let dir = std::env::temp_dir().join(format!("limited-chat-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("CLAUDE.md"), "PROJECT-RULES").unwrap();
        std::fs::write(dir.join("t.md"), "TOPIC-MEMORY").unwrap();
        let folder = dir.to_string_lossy().into_owned();
        let source = |content: &str| Some(SourceFile { path: format!("{folder}/x.md"), content: content.into() });
        let mut world = World {
            topics: vec![TopicView { id: "t".into(), session_key: "topic:t".into(), system_prompt: Some("role".into()), ..Default::default() }],
            cwds: [("t".to_string(), folder.clone())].into(),
            goals: [("t".to_string(), "GOAL".to_string())].into(),
            user_rules: source("OWNER-RULES"),
            memory_index: source("OWNER-INDEX"),
            skills: "OWNER-SKILLS".into(),
            memory_dir: folder.clone(),
            ..Default::default()
        };
        let args = AssembleArgs { session_key: "topic:t".into(), history_override: Some(Vec::new()), ..Default::default() };
        let seen = |world: &World| {
            let blocks = assemble_topic_context(&db, world, &args).unwrap().system_blocks;
            (blocks.iter().map(|b| b.id.clone()).collect::<Vec<_>>(), blocks.iter().map(|b| b.content.clone()).collect::<String>())
        };
        let owned = ["OWNER-RULES", "OWNER-INDEX", "OWNER-SKILLS", "PROJECT-RULES", "TOPIC-MEMORY"];
        let (_, text) = seen(&world);
        for word in owned {
            assert!(text.contains(word), "an ordinary chat lost {word}");
        }
        world.limited = vec!["topic:t".into()];
        let (ids, text) = seen(&world);
        for word in owned {
            assert!(!text.contains(word), "{word} reached a limited chat");
        }
        assert_eq!(ids, ["prompt:system", "synthetic:goal", "template:project-awareness", "synthetic:output-language", "synthetic:reply-shape"]);
        std::fs::remove_dir_all(&dir).unwrap();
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
