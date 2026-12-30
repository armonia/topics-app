//! The facts behind every review card's place, read in one batch
//! (`review-facts.ts`): a fixed number of queries whatever the number of cards.
//!
//! Every read a reduced schema cannot answer counts as «nobody is coming»: a card
//! may ask a person once too often, it never says it goes on by itself on a fact
//! nobody has.

use topics_server_core::card_questions::CardQuestions;
use std::collections::{HashMap, HashSet};

use serde_json::Value;
use topics_server_core::land_stops::AutoLandBoard;
use topics_server_core::reconciler_mode::is_reconciler_on;

use super::core::*;
use super::review_card::{place_of, BoardFacts, Card, Reading};
use super::review_words::{word_of, Word};
use crate::api::{Result, TaskService};
use crate::side::cards::workflow::read_workflow_rules;

/// What the batch of the mapper already read.
pub(crate) struct Around<'a> {
    pub labels: &'a HashMap<String, Vec<Value>>,
    /// Every card's owners, chosen or not.
    pub ownership: &'a HashMap<String, (Value, bool)>,
    pub open_children: &'a HashMap<String, i64>,
    pub owner_names: &'a [String],
    /// The end of each thread and the newest word of a person, oldest first.
    pub last_words: &'a HashMap<String, Vec<Word>>,
    pub auto_merge: &'a HashSet<String>,
    /// What the cards ask while they work.
    pub questions: &'a HashMap<String, CardQuestions>,
}

fn board_facts_of(svc: &TaskService, project_id: &str, auto_merge: bool) -> BoardFacts {
    // A reduced schema: no bar declared.
    let settings = one(svc.db, "SELECT * FROM board_settings WHERE project_id = ?", &[&project_id]).ok().flatten().unwrap_or_else(Row::new);
    let declared = svc.ports.parse_review_checks(text(&settings, "review_checks").as_deref());
    let minutes = svc.ports.scheduled_review_minutes(svc.db, project_id);
    let reconciler = is_reconciler_on(svc.db, project_id);
    BoardFacts {
        board: AutoLandBoard {
            auto_merge,
            declared_checks: declared.as_array().map_or(0, Vec::len),
            scheduled_review: Some(minutes > 0 || reconciler),
            require_verdict: true,
        },
        minutes,
        reconciler,
        covers: read_workflow_rules(svc.db, project_id).is_ok_and(|rules| !rules.reviewer_covers.is_empty()),
        delegates: int(&settings, "delegate_sight_ok") == Some(1),
    }
}

/// The sessions of the attempts still marked `running`, by card. No attempts
/// table: the card's own state answers.
fn running_sessions(svc: &TaskService, ids: &str) -> HashMap<String, Vec<Option<String>>> {
    let mut out: HashMap<String, Vec<Option<String>>> = HashMap::new();
    let sql = "SELECT task_id, topic_id FROM task_attempts WHERE state = 'running' AND task_id IN (SELECT value FROM json_each(?))";
    for a in rows(svc.db, sql, &[&ids]).unwrap_or_default() {
        out.entry(text(&a, "task_id").unwrap_or_default()).or_default().push(text(&a, "topic_id"));
    }
    out
}

/// Every row of these threads: a red bar counts the send-backs, a delegated
/// sight-ok reads the reviewer's words.
fn whole_threads_of(svc: &TaskService, ids: &[String]) -> Result<HashMap<String, Vec<Word>>> {
    let mut out: HashMap<String, Vec<Word>> = HashMap::new();
    if ids.is_empty() {
        return Ok(out);
    }
    let sql = "SELECT * FROM task_comments WHERE task_id IN (SELECT value FROM json_each(?)) ORDER BY created_at ASC, rowid ASC";
    for r in rows(svc.db, sql, &[&id_param(ids)])? {
        out.entry(text(&r, "task_id").unwrap_or_default()).or_default().push(word_of(&r));
    }
    Ok(out)
}

/// What each review card of the batch says of itself. Rows in any other status are skipped.
pub(crate) fn read_review_places(svc: &TaskService, found: &[Row], around: &Around, now: i64) -> Result<HashMap<String, Reading>> {
    let review: Vec<(String, String, &Row)> = found
        .iter()
        .filter(|r| text(r, "status").as_deref() == Some("review") && !truthy(r, "archived"))
        .filter_map(|r| Some((text(r, "id")?, text(r, "project_id").unwrap_or_default(), r)))
        .collect();
    if review.is_empty() {
        return Ok(HashMap::new());
    }
    let ids = id_param(review.iter().map(|(id, ..)| id));
    let running = running_sessions(svc, &ids);
    let mut boards: HashMap<&str, BoardFacts> = HashMap::new();
    for (_, project, _) in &review {
        boards.entry(project).or_insert_with(|| board_facts_of(svc, project, around.auto_merge.contains(project)));
    }
    let reads_whole: Vec<String> = review
        .iter()
        .filter(|(_, project, r)| text(r, "checks_state").as_deref() == Some("fail") || boards[project.as_str()].delegates)
        .map(|(id, ..)| id.clone())
        .collect();
    let whole = whole_threads_of(svc, &reads_whole)?;
    // The list carries a preview of the description and drops the bar's rows: both are read here. The text travels only
    // where it can decide something: a waits line (the bounce cap writes one too), or a brief the delegation reads.
    let description = if boards.values().any(|b| b.delegates) {
        "description"
    } else {
        "CASE WHEN instr(lower(description), 'aspetta:') > 0 THEN description END" // allow-italian: the waits prefix is data
    };
    let sql = format!("SELECT id, {description} AS description, checks_json FROM tasks WHERE id IN (SELECT value FROM json_each(?))");
    let wide: HashMap<String, Row> = rows(svc.db, &sql, &[&ids])?.into_iter().filter_map(|r| Some((text(&r, "id")?, r))).collect();
    let nothing = Row::new();
    let mut out = HashMap::new();
    for (id, project, row) in &review {
        let card = Card {
            id,
            project,
            row,
            wide: wide.get(id).unwrap_or(&nothing),
            thread: whole.get(id).or_else(|| around.last_words.get(id)).map(Vec::as_slice).unwrap_or_default(),
            running: running.get(id).map(Vec::as_slice).unwrap_or_default(),
        };
        if let Some(reading) = place_of(svc, around, &boards[project.as_str()], &card, now) {
            out.insert(id.clone(), reading);
        }
    }
    Ok(out)
}
