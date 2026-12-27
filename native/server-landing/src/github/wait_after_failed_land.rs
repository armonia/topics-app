//! A card whose land failed cannot declare it waits for the merge: nobody would land it.

use std::sync::LazyLock;

use regex::Regex;
use serde::Deserialize;

use super::text::pattern;

static LAND_WORDS: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?i-u)\b(merge|land|queue)\b|\bcoda\b|\bmerg")); // allow-italian: the words an agent writes
static INTO_REVIEW: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?:→|->)[\s\x{FEFF}]*review(?-u:\b)"));

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct ThreadLine {
    pub author: Option<String>,
    pub content: Option<String>,
    pub kind: Option<String>,
}

/// Walks the thread backwards to the last land event or delivery. A failed land is the answer
/// only if no later delivery or queued land follows it.
pub fn is_merge_wait_after_failed_land(comments: &[ThreadLine], reason: &str) -> bool {
    if !LAND_WORDS.is_match(reason) {
        return false;
    }
    for c in comments.iter().rev() {
        let text = c.content.as_deref().unwrap_or("");
        let system = c.author.as_deref() == Some("system");
        if system && text.contains("Land NON riuscito") {
            // allow-italian: the line the land writes on the card
            return true;
        }
        if system && text.contains("Land accodato") {
            // allow-italian: the line the land writes on the card
            return false;
        }
        if c.kind.as_deref() == Some("status") && INTO_REVIEW.is_match(text) {
            return false;
        }
    }
    false
}

pub const MERGE_WAIT_REFUSED: &str = "The last land of this card FAILED and nothing has put it back in the merge queue: waiting for the merge would park a card nobody lands. Fix the branch, then deliver it again with update_task(status=\"review\") and a summary: that relaunches the land. Do not call wait_for_condition for this.";

#[cfg(test)]
mod tests {
    use super::*;

    fn line(author: &str, content: &str, kind: &str) -> ThreadLine {
        ThreadLine {
            author: Some(author.into()),
            content: Some(content.into()),
            kind: Some(kind.into()),
        }
    }

    #[test]
    fn a_wait_for_the_merge_after_a_failed_land_is_refused_until_a_new_delivery() {
        let mut thread = vec![
            line("system", "Land NON riuscito: red", "service"),
            line("agent:x", "I wait", "comment"),
        ];
        assert!(is_merge_wait_after_failed_land(
            &thread,
            "waiting for the MERGE"
        ));
        assert!(!is_merge_wait_after_failed_land(
            &thread,
            "waiting for the deploy"
        ));
        thread.push(line("system", "in_progress → review", "status"));
        assert!(!is_merge_wait_after_failed_land(
            &thread,
            "waiting for the merge"
        ));
    }
}
