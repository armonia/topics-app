//! `services/topics-check-green-review.ts`, CHECK-05: a card whose checks are
//! green and that nobody is landing. Read-only.

use serde_json::Value;
use topics_server_core::rusqlite::{params, Connection};

use super::topics_check::StuckCard;
use super::util::{parse_date, rows, text};
use crate::ports::CheckHost;

const HOUR_MS: f64 = 3_600_000.0;

/// Green on the delivered commit, not landed, no land order.
const GREEN_NOT_QUEUED_SQL: &str = "SELECT id, review_at, checks_at, dispatch_state, stage, description, human_ask, human_ask_class FROM tasks
  WHERE status = 'review' AND archived = 0 AND checks_state = 'pass' AND delivery_commit != '' AND checks_commit = delivery_commit
    AND land_intent IS NULL AND COALESCE(landing_state, '') NOT IN ('landed', 'superseded')";

pub fn green_not_queued_cards(db: &Connection, now: i64, limit_hours: f64, owner_names: &[String], host: &dyn CheckHost) -> Result<Vec<StuckCard>, String> {
    let mut stuck = Vec::new();
    for mut r in rows(db, GREEN_NOT_QUEUED_SQL, [])? {
        let date = |key: &str| text(&r, key).and_then(parse_date).unwrap_or(0);
        // Green counts from the later of the two: entering review, or the checks passing.
        let since = date("review_at").max(date("checks_at"));
        let hours = (now - since) as f64 / HOUR_MS;
        if since == 0 || hours < limit_hours || host.agent_is_working(text(&r, "dispatch_state")) || text(&r, "stage") == Some("human_review") {
            continue;
        }
        let id = text(&r, "id").unwrap_or_default().to_string();
        // A bare «ok to land?» is the delivery itself, not something the person has to decide.
        let ask = text(&r, "human_ask").map(str::trim).filter(|a| !a.is_empty() && !host.asks_only_approval(a)).map(str::to_string);
        r["status"] = "review".into();
        r["human_ask"] = ask.map_or(Value::Null, Value::String);
        if host.wait_on_person(&r, owner_names).is_some_and(|reason| reason != "review") {
            continue;
        }
        let thread = rows(db, "SELECT author, content, kind FROM task_comments WHERE task_id = ? ORDER BY created_at, rowid", params![id])?;
        if host.agent_asks_in_thread(&thread) {
            continue;
        }
        stuck.push(StuckCard { id, status: "review".into(), hours, cause: "green-unqueued".into() });
    }
    Ok(stuck)
}
