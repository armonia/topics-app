//! `server/lib/watched-chat.ts`: is a person looking at this chat right now.

use std::collections::HashSet;

/// What one socket declared it shows.
#[derive(Debug, Clone, Default)]
pub struct Window {
    /// `readyState === 1`.
    pub open: bool,
    pub open_topic_ids: HashSet<String>,
    pub presence_topic_ids: Vec<String>,
    pub focused_topic_id: Option<String>,
}

pub fn chat_is_open_in_a_window<'a>(clients: impl IntoIterator<Item = &'a Window>, topic_id: Option<&str>) -> bool {
    let Some(topic) = topic_id.filter(|t| !t.is_empty()) else { return false };
    clients.into_iter().filter(|w| w.open).any(|w| {
        w.open_topic_ids.contains(topic) || w.presence_topic_ids.iter().any(|t| t == topic) || w.focused_topic_id.as_deref() == Some(topic)
    })
}
