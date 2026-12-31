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

/// What a socket has in front and the chats its window shows in panes.
#[derive(Debug, Clone, Default)]
pub struct OnScreen {
    pub awake: bool,
    pub focused_subject: Option<String>,
    pub presence_topic_ids: Vec<String>,
}

/// Stricter than the door above, for what must not happen under somebody's eyes:
/// an awake window has this chat in front, or shows it in one of its panes. A tab
/// behind another, or a window nobody is at, is not looking.
pub fn chat_is_on_screen<'a>(windows: impl IntoIterator<Item = &'a OnScreen>, topic_id: &str) -> bool {
    let subject = format!("topic:{topic_id}");
    windows.into_iter().filter(|w| w.awake).any(|w| w.focused_subject.as_deref() == Some(subject.as_str()) || w.presence_topic_ids.iter().any(|t| t == topic_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn on_screen_is_an_awake_window_with_the_chat_in_front_or_in_a_pane() {
        let sees = |awake, subject: &str, panes: &[&str]| {
            let window = OnScreen { awake, focused_subject: Some(subject.into()), presence_topic_ids: panes.iter().map(|p| p.to_string()).collect() };
            chat_is_on_screen([&window], "a")
        };
        assert!(sees(true, "topic:a", &[]));
        assert!(sees(true, "topic:b", &["a"]));
        assert!(!sees(false, "topic:a", &["a"]));
        assert!(!sees(true, "topic:b", &[]));
    }
}
