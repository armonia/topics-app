//! The owner's WhatsApp replies to the decision digest go to Topics (`POST /api/digest/reply`).
use crate::card::Topics;
use serde_json::{Value, json};
use std::path::Path;

/// The text said back to the owner, or `None` when Topics did not read the message as a digest reply
/// (it then goes on as a normal message) or could not be reached.
pub fn relay(home: &Path, text: &str) -> Option<String> {
    let topics = Topics::new(crate::engine::topics_base(home), crate::launch::topics_token(), "");
    let answer = topics.call("POST", "/api/digest/reply", Some(&json!({ "text": text }))).ok()?;
    summary(&answer)
}

/// The outcome in a few lines; `None` when the server says the text was not a reply.
pub fn summary(answer: &Value) -> Option<String> {
    if answer["understood"] != true {
        return None;
    }
    let mut lines = Vec::new();
    for item in answer["applied"].as_array().into_iter().flatten() {
        let n = item["n"].as_str().unwrap_or("?");
        let title = item["title"].as_str().unwrap_or("");
        let content = item["content"].as_str().unwrap_or("");
        lines.push(match item["action"].as_str() {
            Some("shown") => format!("{n} {content}"),
            _ => format!("✓ {n} {title}: {content}"),
        });
    }
    for error in answer["errors"].as_array().into_iter().flatten().filter_map(Value::as_str) {
        lines.push(format!("✗ {error}"));
    }
    if lines.is_empty() {
        lines.push("Risposta letta, niente da applicare.".into());
    }
    Some(lines.join("\n"))
}

/// Only the owner's own direct text on WhatsApp can be a reply.
pub fn candidate(m: &crate::channel::Inbound, owner: bool) -> bool {
    owner && m.channel == "whatsapp" && m.chat_type == "dm" && !m.own && !m.from_bot
        && m.reaction.is_none() && m.media.is_empty() && !m.text.trim().is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_text_that_is_not_a_reply_is_not_consumed() {
        assert_eq!(summary(&json!({ "ok": false, "understood": false, "applied": [], "errors": ["Not understood"] })), None);
    }

    #[test]
    fn applied_and_refused_answers_are_said_back() {
        let said = summary(&json!({
            "understood": true,
            "applied": [{ "n": "1.1", "title": "Ship", "action": "answered", "content": "Land it" }],
            "errors": ["2.1 changed since the digest: open it in the app."],
        })).unwrap();
        assert_eq!(said, "✓ 1.1 Ship: Land it\n✗ 2.1 changed since the digest: open it in the app.");
    }
}
