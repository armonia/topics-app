//! `normalize-history.ts`: strict APIs require non-empty turns that alternate,
//! starting with the user.

use crate::api::{ChatMessage, ChatRole};

pub fn normalize_alternating(messages: &[ChatMessage]) -> Vec<ChatMessage> {
    let mut out: Vec<ChatMessage> = Vec::new();
    for message in messages {
        let role = if message.role == ChatRole::Assistant { ChatRole::Assistant } else { ChatRole::User };
        // `String.prototype.trim` also strips the BOM.
        if message.content.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}').is_empty() {
            continue;
        }
        if out.is_empty() && role == ChatRole::Assistant {
            continue;
        }
        match out.last_mut() {
            Some(previous) if previous.role == role => {
                previous.content.push_str("\n\n");
                previous.content.push_str(&message.content);
            }
            _ => out.push(ChatMessage { role, content: message.content.clone() }),
        }
    }
    out
}
