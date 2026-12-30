//! What the cards of a batch ask a person outside Review: the last word of the thread, and the questions their agents put
//! on them without stopping.

use std::collections::{HashMap, HashSet};

use topics_server_core::card_questions::{card_questions_for, CardQuestions};

use super::core::*;
use super::mapping::{QUESTION_FENCE, SQL_PAROLA};
use crate::api::TaskService;
use crate::pure::board::{parse_question_block, question_asks_human};

/// What each open card asks while it goes on, and the answers its agent has not read yet.
pub(super) fn questions_of(svc: &TaskService, found: &[Row]) -> HashMap<String, CardQuestions> {
    let open: Vec<String> = found.iter().filter(|r| text(r, "status").as_deref() != Some("done")).filter_map(|r| text(r, "id")).collect();
    card_questions_for(svc.db, &open)
}

/// Cards whose last word, in the current turn, asks a person.
pub(super) fn awaiting_answer_for(svc: &TaskService, ids: &[String]) -> HashSet<String> {
    if ids.is_empty() {
        return HashSet::new();
    }
    let sql = format!(
        "SELECT task_id, content FROM (SELECT c.task_id AS task_id, c.content AS content, c.created_at AS asked_at, \
         t.in_progress_at AS turn_started, row_number() OVER (PARTITION BY c.task_id ORDER BY c.created_at DESC, c.rowid DESC) AS rn \
         FROM task_comments c JOIN tasks t ON t.id = c.task_id WHERE c.task_id IN (SELECT value FROM json_each(?)) \
         AND COALESCE(c.kind, 'comment') NOT IN ('status', 'service') AND {SQL_PAROLA} = 1) \
         WHERE rn = 1 AND (turn_started IS NULL OR asked_at > turn_started)"
    );
    let Ok(found) = rows(svc.db, &sql, &[&id_param(ids)]) else { return HashSet::new() };
    found
        .iter()
        .filter(|r| comment_asks_human(&text(r, "content").unwrap_or_default()))
        .filter_map(|r| text(r, "task_id"))
        .collect()
}

/// `commentAsksHuman`.
pub(crate) fn comment_asks_human(content: &str) -> bool {
    match parse_question_block(content) {
        Some(parsed) => question_asks_human(Some(&parsed.options)),
        None => content.contains(QUESTION_FENCE),
    }
}
