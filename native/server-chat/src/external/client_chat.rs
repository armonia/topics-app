//! `server/lib/client-chat.ts`: does a chat belong to a client.

use crate::ports::ClientHub;

/// What the dispatcher knows about a chat that is running a turn.
#[derive(Debug, Clone, Default)]
pub struct ChatFacts {
    pub session_key: String,
    pub project_path: Option<String>,
    pub topic_id: Option<String>,
}

/// `ids` gives the channel and thread ids of a topic id or session key.
pub fn is_client_chat(chat: &ChatFacts, hub: &dyn ClientHub, ids: &dyn Fn(&str) -> Vec<String>) -> bool {
    hub.is_client_folder(chat.project_path.as_deref())
        || hub.is_client_token(&chat.session_key)
        || [chat.topic_id.as_deref(), Some(chat.session_key.as_str())]
            .into_iter()
            .flatten()
            .filter(|r| !r.is_empty())
            .any(|r| ids(r).iter().any(|id| hub.is_client_token(id)))
}

/// Is any of the streaming sessions a client's chat? A card's own session never counts.
pub fn any_live_client_chat(
    keys: &[String],
    facts_of: &dyn Fn(&str) -> Option<ChatFacts>,
    is_card_session: &dyn Fn(&str) -> bool,
    hub: &dyn ClientHub,
    ids: &dyn Fn(&str) -> Vec<String>,
) -> bool {
    keys.iter().filter(|key| !is_card_session(key)).any(|key| {
        let mut facts = facts_of(key).unwrap_or_default();
        facts.session_key = key.clone();
        is_client_chat(&facts, hub, ids)
    })
}
