//! `GET /api/dashboard/kpis` and `/timeseries`: `server/routes/dashboard.ts`, with
//! the two cost expressions of `server/usage/token-sql.ts`. Why each query is
//! what it is: the comments of those files.

use rusqlite::{params_from_iter, Connection};
use serde_json::{json, Value};

use crate::{js, sql};

/// `CACHE_READ_WEIGHT` of `shared/token-cost.ts`.
pub const CACHE_READ_WEIGHT: f64 = 0.1;

pub fn cost_from_message() -> String {
    format!("(MAX(0, COALESCE(usage_prompt_tokens, 0) - COALESCE(cache_read_tokens, 0)) + COALESCE(usage_completion_tokens, 0) + {CACHE_READ_WEIGHT} * COALESCE(cache_read_tokens, 0))")
}

pub fn cost_from_task() -> String {
    format!("(COALESCE(agent_tokens, 0) + {CACHE_READ_WEIGHT} * COALESCE(agent_cache_read_tokens, 0))")
}

/// The single figure of a one-row query, `?? 0`.
fn one(db: &Connection, query: &str) -> rusqlite::Result<f64> {
    // Prepared once per connection, as Bun prepares them at start.
    db.prepare_cached(query)?.query_row([], |row| Ok(sql::figure(row, 0)))
}

fn hundredths(x: f64) -> Value {
    js::num(js::round(x * 100.0) / 100.0)
}

pub fn kpis(db: &Connection) -> rusqlite::Result<Value> {
    let throughput_day = one(db, "SELECT COUNT(*) FROM tasks WHERE status = 'done' AND completed_at >= date('now', 'start of day')")?;
    let throughput_week = one(db, "SELECT COUNT(*) FROM tasks WHERE status = 'done' AND completed_at >= date('now', 'weekday 0', '-7 days')")?;
    let cycle = one(db, "SELECT AVG(julianday(completed_at) - julianday(created_at)) * 24 FROM tasks WHERE status = 'done' AND completed_at IS NOT NULL AND created_at IS NOT NULL")?;
    let wip = one(db, "SELECT COUNT(*) FROM tasks WHERE status = 'in_progress'")?;
    let errors = one(db, "SELECT COUNT(*) FROM tasks WHERE dispatch_attempts > 0 AND (dispatch_state = 'failed' OR dispatch_error IS NOT NULL)")?;
    let total = one(db, "SELECT COUNT(*) FROM tasks WHERE dispatch_attempts > 0")?;
    let error_rate = if total > 0.0 { errors / total } else { 0.0 };
    let spend_day = one(db, "SELECT COALESCE(SUM(cost_cents), 0) / 100.0 FROM messages WHERE timestamp >= date('now', 'start of day') AND cache_read_tokens IS NOT NULL")?;
    let spend_week = one(db, "SELECT COALESCE(SUM(cost_cents), 0) / 100.0 FROM messages WHERE timestamp >= date('now', '-7 days') AND cache_read_tokens IS NOT NULL")?;
    let uncertain_day = one(db, "SELECT COUNT(*) FROM messages WHERE timestamp >= date('now', 'start of day') AND cost_cents > 0 AND cache_read_tokens IS NULL")?;
    let uncertain_week = one(db, "SELECT COUNT(*) FROM messages WHERE timestamp >= date('now', '-7 days') AND cost_cents > 0 AND cache_read_tokens IS NULL")?;
    let turnaround = one(db, "SELECT AVG((julianday(reviewed_at) - julianday(created_at)) * 24) FROM approvals WHERE status IN ('approved', 'rejected') AND reviewed_at IS NOT NULL")?;
    let pending = one(db, "SELECT COUNT(*) FROM approvals a JOIN tasks t ON t.id = a.task_id WHERE a.status = 'pending' AND t.status = 'review' AND t.archived = 0")?;
    Ok(json!({
        "throughputDay": js::num(throughput_day),
        "throughputWeek": js::num(throughput_week),
        "avgCycleTimeHours": hundredths(cycle),
        "wipCount": js::num(wip),
        "errorRate": js::num(js::round(error_rate * 10000.0) / 10000.0),
        "tokenSpendDay": hundredths(spend_day),
        "tokenSpendWeek": hundredths(spend_week),
        "tokenSpendDayUncertain": js::num(uncertain_day),
        "tokenSpendWeekUncertain": js::num(uncertain_week),
        "approvalTurnaroundHours": hundredths(turnaround),
        "pendingApprovals": js::num(pending),
    }))
}

/// `Ok(None)` is a metric that does not exist.
pub fn series(db: &Connection, metric: &str, range: &str) -> rusqlite::Result<Option<Value>> {
    let days = match range {
        "1d" => "-1",
        "30d" => "-30",
        _ => "-7",
    };
    let (query, binds) = match metric {
        "throughput" => ("SELECT date(completed_at) AS date, COUNT(*) AS value FROM tasks WHERE status = 'done' AND completed_at >= date('now', ? || ' days') GROUP BY date(completed_at) ORDER BY date(completed_at)".to_string(), 1),
        "tokens" => (
            format!(
                "SELECT date, SUM(value) AS value FROM (\
                 SELECT date(timestamp) AS date, SUM({}) AS value FROM messages WHERE timestamp >= date('now', ? || ' days') GROUP BY date(timestamp) \
                 UNION ALL \
                 SELECT date(completed_at) AS date, SUM({}) AS value FROM tasks WHERE completed_at IS NOT NULL AND completed_at >= date('now', ? || ' days') GROUP BY date(completed_at)\
                 ) WHERE date IS NOT NULL GROUP BY date ORDER BY date",
                cost_from_message(),
                cost_from_task()
            ),
            2,
        ),
        "cost" => ("SELECT date(timestamp) AS date, SUM(COALESCE(cost_cents, 0)) / 100.0 AS value FROM messages WHERE timestamp >= date('now', ? || ' days') AND cache_read_tokens IS NOT NULL GROUP BY date(timestamp) ORDER BY date".to_string(), 1),
        "errors" => ("SELECT date(updated_at) AS date, COUNT(*) AS value FROM tasks WHERE dispatch_attempts > 0 AND (dispatch_state = 'failed' OR dispatch_error IS NOT NULL) AND updated_at >= date('now', ? || ' days') GROUP BY date(updated_at) ORDER BY date(updated_at)".to_string(), 1),
        _ => return Ok(None),
    };
    let mut statement = db.prepare_cached(&query)?;
    let points = statement
        .query_map(params_from_iter(std::iter::repeat_n(days, binds)), |row| Ok(json!({ "date": sql::value(row, 0), "value": hundredths(sql::figure(row, 1)) })))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Some(json!({ "points": points })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE tasks (id TEXT, status TEXT, archived INT DEFAULT 0, created_at TEXT, completed_at TEXT, updated_at TEXT, dispatch_attempts INT DEFAULT 0, dispatch_state TEXT, dispatch_error TEXT, agent_tokens INT, agent_cache_read_tokens INT);
             CREATE TABLE messages (timestamp TEXT, cost_cents REAL, usage_prompt_tokens INT, usage_completion_tokens INT, cache_read_tokens INT);
             CREATE TABLE approvals (task_id TEXT, status TEXT, created_at TEXT, reviewed_at TEXT);",
        )
        .unwrap();
        db
    }

    #[test]
    fn an_empty_board_is_all_zeros() {
        assert_eq!(
            kpis(&db()).unwrap().to_string(),
            r#"{"throughputDay":0,"throughputWeek":0,"avgCycleTimeHours":0,"wipCount":0,"errorRate":0,"tokenSpendDay":0,"tokenSpendWeek":0,"tokenSpendDayUncertain":0,"tokenSpendWeekUncertain":0,"approvalTurnaroundHours":0,"pendingApprovals":0}"#
        );
    }

    #[test]
    fn tokens_join_chats_and_cards_and_an_unknown_metric_is_refused() {
        let db = db();
        db.execute_batch(
            "INSERT INTO messages VALUES (datetime('now'), 1, 100, 10, 50);
             INSERT INTO tasks (id, status, completed_at, agent_tokens, agent_cache_read_tokens) VALUES ('t', 'done', datetime('now'), 20, 10);",
        )
        .unwrap();
        assert_eq!(series(&db, "tokens", "7d").unwrap().unwrap()["points"][0]["value"], 86);
        assert!(series(&db, "nope", "7d").unwrap().is_none());
    }
}
