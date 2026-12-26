//! `delivery-feedback.ts`: the comments a person left on a card and on its last
//! two deliveries are a checklist the next summary answers tag by tag. Whether an
//! answer is good stays with the person.

use std::sync::LazyLock;

use regex::Regex;
use topics_server_core::rusqlite::{self, Connection};

use super::text::{js_trim, one_line, utf16_len, utf16_prefix, JS_SPACE};
use crate::ports::GUEST_AUTHOR_PREFIX;

/// How many delivered versions back the checklist reaches.
pub const FEEDBACK_VERSIONS: usize = 2;
/// Shorter comments are button answers or thanks.
const MIN_FEEDBACK_CHARS: usize = 8;
const TAG_LENGTH: usize = 6;

/// The instruction that goes with the list.
pub const FEEDBACK_ANSWER_RULE: &str = "Answer EACH feedback below in your delivery `summary`, one line per tag: `[f:abc123] yes|no: proof` (commit, file:line or screenshot). A delivery with a tag left unanswered is refused.";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FeedbackItem {
    pub tag: String,
    pub comment_id: String,
    pub text: String,
}

#[derive(Clone, Debug, Default)]
pub struct ThreadComment {
    pub id: String,
    pub author: String,
    pub content: String,
    pub kind: Option<String>,
    pub created_at: String,
}

static ZONE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?s)```zone.*?```").ok());

/// Feedback of the last delivered versions of a card, oldest first.
pub fn pick_feedback(thread: &[ThreadComment]) -> Vec<FeedbackItem> {
    let mut sorted: Vec<&ThreadComment> = thread.iter().collect();
    sorted.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    let since = sorted.iter().filter(|c| c.kind.as_deref() == Some("delivery")).rev().nth(FEEDBACK_VERSIONS).map_or("", |c| &c.created_at);
    sorted
        .iter()
        .filter(|c| c.kind.as_deref().unwrap_or("comment") == "comment" && c.created_at.as_str() > since)
        .filter(|c| {
            let who = js_trim(&c.author).to_lowercase();
            who == "user" || who.starts_with(GUEST_AUTHOR_PREFIX)
        })
        .map(|c| {
            let bare = ZONE.as_ref().map_or(c.content.as_str().into(), |zone| zone.replace_all(&c.content, ""));
            let short: String = c.id.chars().filter(char::is_ascii_alphanumeric).take(TAG_LENGTH).collect();
            FeedbackItem { tag: format!("f:{short}"), comment_id: c.id.clone(), text: js_trim(&bare).to_string() }
        })
        .filter(|item| utf16_len(&item.text) >= MIN_FEEDBACK_CHARS)
        .collect()
}

pub fn collect_feedback(db: &Connection, task: &str) -> rusqlite::Result<Vec<FeedbackItem>> {
    let mut query = db.prepare("SELECT id, author, content, kind, created_at FROM task_comments WHERE task_id = ?")?;
    let thread = query
        .query_map([task], |r| Ok(ThreadComment { id: r.get(0)?, author: r.get(1)?, content: r.get(2)?, kind: r.get(3)?, created_at: r.get(4)? }))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(pick_feedback(&thread))
}

/// The items the summary carries no `[tag] yes|no` line for (the Italian yes counts too).
pub fn unanswered_feedback(items: &[FeedbackItem], summary: &str) -> Vec<FeedbackItem> {
    let answered = |tag: &str| {
        let pattern = format!(r"(?i)\[{}\][{JS_SPACE}]*(?:s[iì]|no|yes)(?:\P{{L}}|$)", regex::escape(tag)); // allow-italian: the answers people write
        Regex::new(&pattern).is_ok_and(|found| found.is_match(summary))
    };
    items.iter().filter(|item| !answered(&item.tag)).cloned().collect()
}

/// The checklist as the agent reads it.
pub fn format_feedback_list(items: &[FeedbackItem]) -> String {
    items.iter().map(|f| format!("- [{}] {}", f.tag, utf16_prefix(&one_line(&f.text), 200))).collect::<Vec<_>>().join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn said(id: &str, author: &str, kind: &str, at: &str) -> ThreadComment {
        ThreadComment { id: id.into(), author: author.into(), content: "make it green please".into(), kind: Some(kind.into()), created_at: at.into() }
    }

    #[test]
    fn a_tag_without_an_answer_refuses_the_delivery() {
        let items = pick_feedback(&[
            said("old-00001", "user", "comment", "1"),
            said("d1", "agent:x", "delivery", "2"),
            said("aa-bb-cc-dd", "user", "comment", "3"),
            said("d2", "agent:x", "delivery", "4"),
            said("d3", "agent:x", "delivery", "5"),
            said("ee-ff-00-11", " Guest:phone", "comment", "6"),
            said("robot-1", "agent:x", "comment", "7"),
        ]);
        assert_eq!(items.iter().map(|i| i.tag.as_str()).collect::<Vec<_>>(), ["f:aabbcc", "f:eeff00"]);
        assert_eq!(unanswered_feedback(&items, "[f:aabbcc] SÌ: done\n[f:eeff00] nope").len(), 1);
        assert!(unanswered_feedback(&items, "[f:aabbcc] no, see x\n[f:eeff00] yes").is_empty());
    }
}
