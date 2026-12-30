//! Who a card in review waits for, for the readers of raw rows (the Plan, its
//! forecast, the machines panel): the answer the card itself carries, so that they
//! never count a card the board says goes on by itself
//! (`server/services/tasks/review-waits.ts`).

use std::collections::HashMap;

use topics_server_core::rusqlite::Connection;
use topics_server_tasks::{ListTasksInput, TaskService};

use super::Board;

/// Card id to the reason it waits for a person, `None` when it goes on by itself.
pub(crate) type ReviewWaits = HashMap<String, Option<String>>;

impl Board {
    /// Every card in review, archived ones apart. Empty when the board cannot be
    /// listed: the reader then judges the rows it has.
    pub(crate) fn review_waits(&self, db: &Connection) -> ReviewWaits {
        let input = ListTasksInput { scope: "all".into(), status: Some("review".into()), ..Default::default() };
        let cards = TaskService::new(db, self).list(&input).unwrap_or_else(|e| {
            eprintln!("[tasks] review cards unread: {}", e.message);
            Vec::new()
        });
        let reason = |wait: serde_json::Value| wait["reason"].as_str().map(str::to_string);
        cards.into_iter().map(|t| (t.id, t.wait_on_person.and_then(reason))).collect()
    }
}
