//! `compaction-user-words.ts`: what a cut leaves of the person's words.

use super::text::{head_units, len16, trim};
use crate::api::{AgentMessage, ChatRole, Content};

/// How many of the person's messages from a removed stretch are quoted back.
pub const RECOVERED_USER_MESSAGES: usize = 3;
const RECOVERED_USER_CHARS: usize = 300;

/// The notice left on the initial request when turns have been cut away.
pub fn dropped_notice(n: usize, recent_user: &[String]) -> String {
    let base = format!(
        "\n\n[{n} earlier messages of this conversation were removed to fit the context window. \
         What came before is gone: ask again for anything you need from it.]"
    );
    if recent_user.is_empty() {
        return base;
    }
    let quoted = recent_user.iter().enumerate().map(|(i, t)| format!("{}. {t}", i + 1)).collect::<Vec<_>>().join("\n");
    format!(
        "{base}\n[The last {} messages the person wrote in the removed part, verbatim. \
         Re-read them before you ask for any clarification: the answer is probably there.\n{quoted}]",
        recent_user.len()
    )
}

/// The plain text the person typed in one message; tool results give nothing.
fn typed_text(m: &AgentMessage) -> String {
    if m.role != ChatRole::User {
        return String::new();
    }
    match &m.content {
        Content::Text(text) => trim(text).to_string(),
        Content::Blocks(blocks) => {
            let joined = blocks.iter().filter(|b| b.kind == "text").filter_map(|b| b.text.as_deref()).collect::<Vec<_>>().join("\n");
            trim(&joined).to_string()
        }
    }
}

/// The last few things the person said inside `removed`, each clipped.
pub fn recent_user_words(removed: &[AgentMessage]) -> Vec<String> {
    let mut texts: Vec<String> =
        removed.iter().rev().map(typed_text).filter(|t| !t.is_empty()).take(RECOVERED_USER_MESSAGES).collect();
    texts.reverse();
    texts
        .into_iter()
        .map(|t| if len16(&t) > RECOVERED_USER_CHARS { format!("{}...", head_units(&t, RECOVERED_USER_CHARS)) } else { t })
        .collect()
}
