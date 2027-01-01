//! The card's state, written to the store after a card moved
//! (`server/attention/card-sync.ts`). Who hears that it moved is
//! `native/server-app/src/wire/attention/live.rs`.

use serde_json::{json, Value};
use topics_server_core::rusqlite::{Connection, OptionalExtension};

use super::js::truthy;
use super::store::AttentionStore;
use crate::api::task_subject;
use crate::ports::CardTasks;

/// `PARKED_WAITED_OUT` of `shared/board`.
const PARKED_WAITED_OUT: &str = "waited_out";

fn read_card(db: &Connection, task_id: &str) -> Result<Option<Value>, String> {
    let sql = "SELECT text, project_id, status, dispatch_state, dispatch_error, archived, review_at, updated_at FROM tasks WHERE id = ?";
    db.query_row(sql, [task_id], |r| {
        let s = |i: usize| r.get::<_, Option<String>>(i);
        Ok(json!({ "text": s(0)?, "projectId": s(1)?, "status": s(2)?, "dispatchState": s(3)?, "dispatchError": s(4)?,
            "archived": r.get::<_, Option<i64>>(5)?, "reviewAt": s(6)?, "updatedAt": s(7)? }))
    })
    .optional()
    .map_err(|e| e.to_string())
}

/// The oldest question the card's agent asked without stopping. A closed card asks nothing; a reduced schema has none.
pub(super) fn first_question(db: &Connection, task_id: &str) -> Option<(String, String)> {
    let sql = "SELECT q.created_at, q.question FROM open_questions q JOIN tasks t ON t.id = q.task_id AND t.status != 'done' AND t.archived = 0 \
               WHERE q.task_id = ? AND q.status = 'open' ORDER BY q.created_at ASC, q.rowid ASC LIMIT 1";
    db.query_row(sql, [task_id], |r| Ok((r.get(0)?, r.get(1)?))).optional().ok().flatten()
}

/// Reads the card back from its row and hands it to the store.
pub fn sync_card(store: &mut AttentionStore, db: &Connection, tasks: &dyn CardTasks, task_id: &str) -> Result<(), String> {
    let subject = task_subject(task_id);
    let Some(row) = read_card(db, task_id)?.filter(|r| !truthy(r.get("archived"))) else {
        store.set_card(&subject, None);
        return Ok(());
    };
    // Who waits for a person is decided by the task service, not here. Only a review and a park can wait.
    let waits = if matches!(row["status"].as_str(), Some("review" | "backlog")) { tasks.wait_on_person(task_id)? } else { None };
    let words = |review: bool| {
        // Best-effort: a banner without buttons beats no banner.
        let (question, is_ask) = match review.then(|| tasks.review_words(task_id)) {
            Some(Ok((question, is_ask))) => (question, json!(is_ask)),
            _ => (Value::Null, Value::Null),
        };
        let park = match row["dispatchState"].as_str() {
            Some("blocked") => "blocked",
            Some(PARKED_WAITED_OUT) => "waited_out",
            _ => "failed",
        };
        let name = if truthy(row.get("text")) { row["text"].clone() } else { Value::Null };
        let silenced = row["projectId"].as_str().is_some_and(|id| tasks.board_muted(id));
        json!({ "name": name, "silenced": silenced, "projectId": row["projectId"], "question": question, "isAsk": is_ask, "parkState": park })
    };
    let card = match (row["status"].as_str(), waits.as_deref()) {
        (Some("review"), Some(_)) => {
            let since = if row["reviewAt"].is_null() { &row["updatedAt"] } else { &row["reviewAt"] };
            Some(json!({ "status": "review", "since": since, "words": words(true) }))
        }
        (Some("backlog"), Some("parked")) => Some(json!({ "status": "parked", "since": row["updatedAt"], "detail": row["dispatchError"], "words": words(false) })),
        // It asks and goes on: the first question gives the date and the words.
        _ => first_question(db, task_id).map(|(at, asked)| json!({ "status": "question", "since": at, "detail": asked, "words": words(false) })),
    };
    store.set_card(&subject, card.as_ref());
    Ok(())
}
