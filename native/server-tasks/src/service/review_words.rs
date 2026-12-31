//! What a card in review says once its rows are read: who owns each step, whether a
//! person spoke, whether a reviewer still comes (`review-facts.ts`).

use serde_json::{json, Value};
use topics_server_core::step_owners::StepOwners;

use super::core::*;
use crate::pure::board_questions::{is_person_speech, is_thread_speech, ThreadRow};
use crate::pure::comment_author::{comment_author_label, CommentAuthorKind};
use crate::pure::js_text;

/// A pass this many intervals late is not coming (`REVIEW_STALE_INTERVALS`).
const REVIEW_STALE_INTERVALS: i64 = 2;
/// The interval of the reviewer that comes for a card which would merge by itself.
const VERDICT_REVIEW_MINUTES: i64 = 10;
const MINUTE_MS: i64 = 60_000;

/// A `task_comments` row as the decision reads it.
#[derive(Clone, Debug, Default)]
pub(crate) struct Word {
    pub row: ThreadRow,
    pub created_at: Option<String>,
    pub origin: Option<String>,
    pub media: Option<String>,
}

pub(crate) fn word_of(r: &Row) -> Word {
    Word {
        row: ThreadRow {
            id: text(r, "id"),
            content: text(r, "content").unwrap_or_default(),
            kind: text(r, "kind"),
            author: text(r, "author"),
            message_id: text(r, "message_id"),
            quiet: Some(int(r, "quiet") == Some(1)),
        },
        created_at: text(r, "created_at"),
        origin: text(r, "origin"),
        media: text(r, "media"),
    }
}

/// `effectiveOwners`.
pub(super) fn owners_of(own: &Value, intent: Option<&str>, auto_merge: bool) -> StepOwners {
    let chosen = |step: &str| own["card"][step].as_str().or_else(|| own["board"][step].as_str());
    let or_ai = |step: &str| chosen(step).unwrap_or("ai").to_string();
    let approval = match intent {
        Some("yes") => "ai",
        Some("no") => "person",
        Some("ai_ask") => "ai_ask",
        _ => chosen("approval").unwrap_or(if auto_merge { "ai" } else { "person" }),
    };
    StepOwners { work: or_ai("work"), review: or_ai("review"), approval: approval.into(), conflict: or_ai("conflict") }
}

/// `personSpokeSinceReview`: whoever wrote after the card entered review waits for
/// an answer. With no review stamp, only a person speaking last counts.
pub(super) fn person_spoke_since_review(review_at: Option<&str>, thread: &[Word]) -> bool {
    let by_person = |w: &Word| is_person_speech(w.row.kind.as_deref(), w.row.author.as_deref(), w.row.quiet);
    if let Some(since) = review_at.filter(|s| !s.is_empty()) {
        return thread.iter().any(|w| by_person(w) && w.created_at.as_deref().is_some_and(|at| !at.is_empty() && at >= since));
    }
    thread
        .iter()
        .rev()
        .filter(|w| is_thread_speech(w.row.kind.as_deref()))
        .find(|w| !matches!(comment_author_label(w.row.author.as_deref()).kind, CommentAuthorKind::System | CommentAuthorKind::Dispatcher | CommentAuthorKind::Verifier))
        .is_some_and(by_person)
}

/// What the wait for a reviewer is counted from.
pub(super) struct ReviewPace<'a> {
    pub reconciler: bool,
    /// The board's own interval, `0` for none.
    pub minutes: i64,
    /// The card could land without a person ever seeing it.
    pub unseen: bool,
    pub owners: &'a StepOwners,
    pub now: i64,
}

/// Will an independent review pass on this card? Not when it is late by more than
/// [`REVIEW_STALE_INTERVALS`]: nobody is coming then.
pub(super) fn reviewer_comes(r: &Row, own: &Value, pace: &ReviewPace) -> bool {
    if pace.reconciler {
        return true;
    }
    if pace.owners.review == "person" {
        return false;
    }
    let chosen = own["card"]["review"].as_str().is_some_and(|o| !o.is_empty() && o != "person");
    let would_merge = pace.owners.approval != "person" && pace.unseen;
    let minutes = match pace.minutes {
        n if n > 0 => n,
        _ if chosen || would_merge => VERDICT_REVIEW_MINUTES,
        _ => return false,
    };
    // Counted from the last thing that happened: a bar that just turned green restarts the wait.
    let since = ["ai_review_reminded_at", "review_at", "checks_at"].iter().filter_map(|at| ms_of(&text(r, at)?)).max();
    since.is_none_or(|since| pace.now - since <= REVIEW_STALE_INTERVALS * minutes * MINUTE_MS)
}

/// The older field, said from the same decision: which door the question came through.
pub(super) fn wait_of(code: &str, question: Option<&str>, human_ask: Option<&str>, thread_ask: Option<&str>) -> Value {
    let human_ask = human_ask.map(js_text::trim);
    if matches!(code, "asks_to_look" | "spent") {
        return json!({ "reason": "human_ask", "detail": human_ask });
    }
    let Some(question) = question.filter(|q| code == "question" && !q.is_empty()) else { return json!({ "reason": "review" }) };
    let reason = if thread_ask.map(js_text::trim) == Some(question) {
        "question"
    } else if human_ask == Some(question) {
        "human_ask"
    } else {
        "waits"
    };
    json!({ "reason": reason, "detail": question })
}

/// `{ task, comments }` as a delegated sight-ok reads them.
pub(super) fn sight_card(r: &Row, description: Option<&str>, thread: &[Word]) -> Value {
    let comments: Vec<Value> = thread
        .iter()
        .map(|w| {
            let media = w.media.as_deref().filter(|m| !m.is_empty()).and_then(|m| serde_json::from_str::<Value>(m).ok());
            json!({
                "id": w.row.id, "author": w.row.author, "content": w.row.content, "kind": w.row.kind,
                "createdAt": w.created_at, "quiet": w.row.quiet, "media": media,
            })
        })
        .collect();
    json!({
        "task": {
            "status": raw(r, "status"), "text": text(r, "text").unwrap_or_default(), "assignedTopicId": raw(r, "assigned_topic_id"),
            "previewImage": raw(r, "preview_image"), "description": description, "deliveryCommit": raw(r, "delivery_commit"),
            "checksState": raw(r, "checks_state"), "checksCommit": raw(r, "checks_commit"), "reviewAt": raw(r, "review_at"),
            "landIntent": raw(r, "land_intent"),
        },
        "comments": comments,
    })
}
