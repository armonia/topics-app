//! `server/usage/project-usage.ts`, with `projectIdForPath` of `shared/board-base.ts`
//! and the ledger rule of `server/usage/subagent-ledger.ts`. Why each query is
//! what it is: the headers of those files.

use std::collections::HashMap;

use rusqlite::{params_from_iter, Connection};
use serde_json::{json, Value};

use crate::dashboard::{cost_from_message, cost_from_task, CACHE_READ_WEIGHT};
use crate::{js, sql};

const LEDGER_JOIN: &str = "LEFT JOIN (SELECT session_key sk, MAX(timestamp) mx FROM usage_records WHERE purpose = 'subagent' GROUP BY session_key) lg ON lg.sk = m.session_key";
const LEDGER_UNCOVERED: &str = "(lg.mx IS NULL OR lg.mx < CAST(strftime('%s', m.timestamp) AS INTEGER) * 1000)";

pub fn project_id_for_path(path: &str) -> String {
    let name = path.trim_end_matches(['\\', '/']).rsplit(['\\', '/']).next().filter(|n| !n.is_empty()).unwrap_or("project");
    let hash = path.encode_utf16().fold(0i32, |h, c| h.wrapping_shl(5).wrapping_sub(h).wrapping_add(i32::from(c)));
    let mut rest = i64::from(hash).unsigned_abs();
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit((rest % 36) as u32, 36).unwrap_or('0'));
        rest /= 36;
        if rest == 0 {
            break;
        }
    }
    let code: String = digits.iter().rev().take(6).collect();
    format!("{name}-{code}")
}

#[derive(Default)]
struct Project {
    id: String,
    path: Option<String>,
    chat: f64,
    task: f64,
    usd: f64,
    messages: f64,
    tasks: f64,
    unpriced: f64,
    estimated: f64,
}

/// Rows in the order they were first seen, found by id: the order of a JavaScript `Map`.
#[derive(Default)]
struct Projects {
    rows: Vec<Project>,
    at: HashMap<String, usize>,
}

impl Projects {
    fn row(&mut self, id: &str, path: Option<&str>) -> &mut Project {
        let at = *self.at.entry(id.to_string()).or_insert_with(|| {
            self.rows.push(Project { id: id.to_string(), path: path.map(String::from), ..Project::default() });
            self.rows.len() - 1
        });
        let row = &mut self.rows[at];
        if row.path.as_deref().unwrap_or("").is_empty() {
            row.path = path.map(String::from).or(row.path.take());
        }
        row
    }
}

/// `days` is `None` for the whole history.
pub fn usage(db: &Connection, days: Option<u32>, unpriced_models: &[String]) -> rusqlite::Result<Value> {
    let arg: Vec<String> = days.iter().map(|d| format!("-{d}")).collect();
    let window = |clause: &'static str| if days.is_some() { clause } else { "" };
    let mut projects = Projects::default();
    let mut estimated_usd = 0.0;

    let query = format!(
        "SELECT tp.project_path, SUM({}) AS cost_tokens, \
         SUM(CASE WHEN m.cache_read_tokens IS NOT NULL THEN COALESCE(m.cost_cents, 0) ELSE 0 END) / 100.0, COUNT(*), \
         SUM(CASE WHEN m.cache_read_tokens IS NULL AND COALESCE(m.cost_cents, 0) > 0 THEN 1 ELSE 0 END), \
         SUM(CASE WHEN m.cost_estimated = 1 AND m.cache_read_tokens IS NOT NULL THEN 1 ELSE 0 END), \
         SUM(CASE WHEN m.cost_estimated = 1 AND m.cache_read_tokens IS NOT NULL THEN COALESCE(m.cost_cents, 0) ELSE 0 END) / 100.0 \
         FROM messages m JOIN topics tp ON tp.session_key = m.session_key {LEDGER_JOIN} \
         WHERE tp.project_path IS NOT NULL AND tp.project_path <> '' AND {LEDGER_UNCOVERED}{} GROUP BY tp.project_path",
        cost_from_message(),
        window(" AND m.timestamp >= date('now', ? || ' days')"),
    );
    let mut statement = db.prepare(&query)?;
    let mut rows = statement.query(params_from_iter(&arg))?;
    while let Some(r) = rows.next()? {
        let path = sql::text(r, 0).unwrap_or_default();
        let row = projects.row(&project_id_for_path(&path), Some(&path));
        row.chat += js::round(sql::figure(r, 1));
        row.usd += sql::figure(r, 2);
        row.messages += sql::figure(r, 3);
        row.unpriced += sql::figure(r, 4);
        row.estimated += sql::figure(r, 5);
        estimated_usd += sql::figure(r, 6);
    }

    let query = format!(
        "SELECT COALESCE(NULLIF(u.project_path, ''), tp.project_path) AS project_path, \
         SUM(MAX(0, COALESCE(u.input_tokens, 0) - COALESCE(u.cache_read_tokens, 0)) + COALESCE(u.output_tokens, 0) + {CACHE_READ_WEIGHT} * COALESCE(u.cache_read_tokens, 0)), \
         SUM(COALESCE(u.cost_usd, 0)), SUM(CASE WHEN u.cost_usd IS NULL THEN 1 ELSE 0 END) \
         FROM usage_records u LEFT JOIN topics tp ON tp.id = u.topic_id \
         WHERE COALESCE(NULLIF(u.project_path, ''), tp.project_path) IS NOT NULL \
         AND COALESCE(NULLIF(u.project_path, ''), tp.project_path) <> ''{} \
         GROUP BY COALESCE(NULLIF(u.project_path, ''), tp.project_path)",
        window(" AND u.timestamp >= strftime('%s', date('now', ? || ' days')) * 1000"),
    );
    let mut statement = db.prepare(&query)?;
    let mut rows = statement.query(params_from_iter(&arg))?;
    while let Some(r) = rows.next()? {
        let path = sql::text(r, 0).unwrap_or_default();
        let row = projects.row(&project_id_for_path(&path), Some(&path));
        row.chat += js::round(sql::figure(r, 1));
        row.usd += sql::figure(r, 2);
        row.unpriced += sql::figure(r, 3);
    }

    let query = format!(
        "SELECT t.project_id, SUM({}), COUNT(*) FROM tasks t WHERE t.project_id IS NOT NULL AND t.project_id <> ''{} GROUP BY t.project_id",
        cost_from_task(),
        window(" AND COALESCE(t.completed_at, t.updated_at) >= date('now', ? || ' days')"),
    );
    let mut statement = db.prepare(&query)?;
    let mut rows = statement.query(params_from_iter(&arg))?;
    while let Some(r) = rows.next()? {
        // Already the normalised id: hashing it again would make a third key.
        let id = sql::text(r, 0).unwrap_or_default();
        let row = projects.row(&id, None);
        row.task += js::round(sql::figure(r, 1));
        row.tasks += sql::figure(r, 2);
    }

    let mut rows = projects.rows;
    for p in &mut rows {
        p.usd = js::round(p.usd * 100.0) / 100.0;
    }
    rows.sort_by(|a, b| (b.chat + b.task).total_cmp(&(a.chat + a.task)));

    let sum = |of: fn(&Project) -> f64| rows.iter().fold(0.0, |a, p| a + of(p));
    let tasks = sum(|p| p.task);
    let excluded = sum(|p| p.unpriced);
    let list: Vec<Value> = rows
        .iter()
        .map(|p| {
            json!({
                "projectId": p.id, "projectPath": p.path, "chatTokens": js::num(p.chat), "taskTokens": js::num(p.task),
                "totalTokens": js::num(p.chat + p.task), "costUsd": js::num(p.usd), "messageCount": js::num(p.messages),
                "taskCount": js::num(p.tasks), "unpricedMessages": js::num(p.unpriced), "estimatedMessages": js::num(p.estimated),
            })
        })
        .collect();
    Ok(json!({
        "projects": list,
        "totals": {
            "chatTokens": js::num(sum(|p| p.chat)), "taskTokens": js::num(tasks), "totalTokens": js::num(sum(|p| p.chat + p.task)),
            "costUsd": js::num(js::round(sum(|p| p.usd) * 100.0) / 100.0),
        },
        "sideCalls": side_calls(db, days)?,
        "cost": {
            "currency": "usd",
            "partial": tasks > 0.0 || excluded > 0.0 || !unpriced_models.is_empty(),
            "excluded": { "taskTokens": js::num(tasks), "messages": js::num(excluded), "models": unpriced_models },
            "estimated": { "messages": js::num(sum(|p| p.estimated)), "usd": js::num(js::round(estimated_usd * 100.0) / 100.0) },
        },
    }))
}

/// Every side call not counted in a project.
fn side_calls(db: &Connection, days: Option<u32>) -> rusqlite::Result<Value> {
    let window = if days.is_some() { " AND u.timestamp >= strftime('%s', date('now', ? || ' days')) * 1000" } else { "" };
    let arg: Vec<String> = days.iter().map(|d| format!("-{d}")).collect();
    let query = format!(
        "SELECT COALESCE(u.purpose, 'other'), COUNT(*), SUM(CASE WHEN u.measured = 0 THEN 1 ELSE 0 END), \
         SUM(CASE WHEN u.measured = 1 AND u.cost_usd IS NULL THEN 1 ELSE 0 END), SUM(CASE WHEN u.error IS NOT NULL THEN 1 ELSE 0 END), \
         SUM(u.cost_usd), SUM(u.total_tokens) \
         FROM usage_records u LEFT JOIN topics tp ON tp.id = u.topic_id \
         WHERE (u.project_path IS NULL OR u.project_path = '') AND (tp.project_path IS NULL OR tp.project_path = ''){window} \
         GROUP BY COALESCE(u.purpose, 'other') \
         ORDER BY SUM(COALESCE(u.cost_usd, 0)) DESC, COUNT(*) DESC, COALESCE(u.purpose, 'other')"
    );
    let mut statement = db.prepare(&query)?;
    let mut rows = statement.query(params_from_iter(&arg))?;
    let mut by_purpose = Vec::new();
    let mut totals = [0.0; 4];
    let mut cost = 0.0;
    while let Some(r) = rows.next()? {
        for (i, total) in totals.iter_mut().enumerate() {
            *total += sql::figure(r, i + 1);
        }
        cost += sql::figure(r, 5);
        by_purpose.push(json!({
            "purpose": sql::value(r, 0), "calls": sql::value(r, 1), "unmeasured": sql::value(r, 2),
            "costUsd": js::num(js::round(sql::figure(r, 5) * 100.0) / 100.0), "tokens": js::num(sql::figure(r, 6)),
        }));
    }
    let [calls, unmeasured, unpriced, failed] = totals;
    Ok(json!({
        "calls": js::num(calls), "unmeasured": js::num(unmeasured), "unpriced": js::num(unpriced), "failed": js::num(failed),
        "costUsd": js::num(js::round(cost * 100.0) / 100.0), "byPurpose": by_purpose,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_and_its_board_are_one_project() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE messages (session_key TEXT, timestamp TEXT, cost_cents REAL, cost_estimated INT, usage_prompt_tokens INT, usage_completion_tokens INT, cache_read_tokens INT);
             CREATE TABLE topics (id TEXT, session_key TEXT, project_path TEXT);
             CREATE TABLE tasks (project_id TEXT, agent_tokens INT, agent_cache_read_tokens INT, completed_at TEXT, updated_at TEXT);
             CREATE TABLE usage_records (session_key TEXT, topic_id TEXT, project_path TEXT, timestamp INT, purpose TEXT, measured INT, error TEXT, input_tokens INT, output_tokens INT, cache_read_tokens INT, cost_usd REAL, total_tokens INT);
             INSERT INTO topics VALUES ('t', 's', '/work/alpha');
             INSERT INTO messages VALUES ('s', datetime('now'), 150, 0, 100, 10, 50);",
        )
        .unwrap();
        db.execute("INSERT INTO tasks VALUES (?, 7, 0, datetime('now'), datetime('now'))", [project_id_for_path("/work/alpha")]).unwrap();
        let out = usage(&db, Some(7), &[]).unwrap();
        assert_eq!(out["projects"].as_array().unwrap().len(), 1);
        assert_eq!(out["projects"][0]["totalTokens"], 72);
        assert_eq!(out["totals"]["costUsd"], 1.5);
        assert_eq!(out["cost"]["partial"], true);
    }

    #[test]
    fn the_board_id_is_the_one_of_bun() {
        // Values printed by `projectIdForPath` of `shared/board-base.ts`.
        assert_eq!(project_id_for_path("/work/alpha"), "alpha-8b8q7l");
        assert_eq!(project_id_for_path("C:\\Lavoro\\città 🏙\\"), "città 🏙-tkpurx");
    }
}
