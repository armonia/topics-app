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

/// The migration that adds `cost_estimated` and the only writer of it.
const ESTIMATE_MIGRATION: &str = "20261024180000-reprice-5-5-history.sql";
const MESSAGE_WINDOW: &str = " AND m.timestamp >= date('now', ? || ' days')";

/// What the messages of one project path add up to.
#[derive(Debug, Default, PartialEq)]
struct MessageRow {
    path: String,
    tokens: f64,
    usd: f64,
    messages: f64,
    unpriced: f64,
    estimated: f64,
    estimated_usd: f64,
}

/// `columns` of `source`, one row per project path, in path order.
fn by_path(columns: &str, source: &str, only: &str, days: Option<u32>) -> String {
    let window = if days.is_some() { MESSAGE_WINDOW } else { "" };
    format!(
        "SELECT tp.project_path, {columns} FROM {source} m JOIN topics tp ON tp.session_key = m.session_key {LEDGER_JOIN} \
         WHERE {only}tp.project_path IS NOT NULL AND tp.project_path <> '' AND {LEDGER_UNCOVERED}{window} \
         GROUP BY tp.project_path ORDER BY tp.project_path"
    )
}

/// How many messages. No index holds both the session and the time, so two
/// indexes are read whole and matched by row.
fn count_query(days: Option<u32>) -> String {
    let source = "(SELECT keyed.session_key, dated.timestamp FROM dated JOIN keyed ON keyed.id = dated.id)";
    format!(
        "WITH keyed AS MATERIALIZED (SELECT rowid AS id, session_key FROM messages), \
         dated AS MATERIALIZED (SELECT rowid AS id, timestamp FROM messages) {}",
        by_path("COUNT(*)", source, "", days)
    )
}

/// What they cost, from `idx_messages_spend`: only an assistant row carries usage.
fn cost_query(days: Option<u32>) -> String {
    let columns = format!(
        "SUM({}), SUM(CASE WHEN m.cache_read_tokens IS NOT NULL THEN COALESCE(m.cost_cents, 0) ELSE 0 END) / 100.0, \
         SUM(CASE WHEN m.cache_read_tokens IS NULL AND COALESCE(m.cost_cents, 0) > 0 THEN 1 ELSE 0 END)",
        cost_from_message()
    );
    by_path(&columns, "messages", "m.role = 'assistant' AND ", days)
}

/// Which costs are estimates. `cost_estimated` is in no index, but no row newer
/// than its migration can have it: only the older ones are opened. The `+` keeps
/// SQLite off `idx_messages_timestamp`, which would open the rows to filter them.
fn estimate_query(days: Option<u32>) -> String {
    let only = format!(
        "m.rowid IN (SELECT rowid FROM messages WHERE role = 'assistant' AND cache_read_tokens IS NOT NULL \
         AND +timestamp <= (SELECT applied_at FROM schema_migrations WHERE name = '{ESTIMATE_MIGRATION}')) AND m.cost_estimated = 1 AND "
    );
    by_path("COUNT(*), SUM(COALESCE(m.cost_cents, 0)) / 100.0", "messages", &only, days)
}

/// The first statement of `projectUsage`, split in three so that none reads the
/// `messages` table. Its usage columns sit after `content` and `blocks`: each row
/// walks its overflow pages, most of the file, seconds when the system has not
/// cached it. Bun hides that because its start reads every message anyway.
fn message_rows(db: &Connection, days: Option<u32>) -> rusqlite::Result<Vec<MessageRow>> {
    let arg: Vec<String> = days.iter().map(|d| format!("-{d}")).collect();
    let mut out: Vec<MessageRow> = Vec::new();
    let mut at = HashMap::new();
    let mut statement = db.prepare(&count_query(days))?;
    let mut rows = statement.query(params_from_iter(&arg))?;
    while let Some(r) = rows.next()? {
        let path = sql::text(r, 0).unwrap_or_default();
        at.insert(path.clone(), out.len());
        out.push(MessageRow { path, messages: sql::figure(r, 1), ..MessageRow::default() });
    }
    let mut statement = db.prepare(&cost_query(days))?;
    let mut rows = statement.query(params_from_iter(&arg))?;
    while let Some(r) = rows.next()? {
        let Some(&i) = at.get(&sql::text(r, 0).unwrap_or_default()) else { continue };
        out[i].tokens = sql::figure(r, 1);
        out[i].usd = sql::figure(r, 2);
        out[i].unpriced = sql::figure(r, 3);
    }
    let mut statement = db.prepare(&estimate_query(days))?;
    let mut rows = statement.query(params_from_iter(&arg))?;
    while let Some(r) = rows.next()? {
        let Some(&i) = at.get(&sql::text(r, 0).unwrap_or_default()) else { continue };
        out[i].estimated = sql::figure(r, 1);
        out[i].estimated_usd = sql::figure(r, 2);
    }
    Ok(out)
}

/// `days` is `None` for the whole history.
pub fn usage(db: &Connection, days: Option<u32>, unpriced_models: &[String]) -> rusqlite::Result<Value> {
    let arg: Vec<String> = days.iter().map(|d| format!("-{d}")).collect();
    let window = |clause: &'static str| if days.is_some() { clause } else { "" };
    let mut projects = Projects::default();
    let mut estimated_usd = 0.0;

    for m in message_rows(db, days)? {
        let row = projects.row(&project_id_for_path(&m.path), Some(&m.path));
        row.chat += js::round(m.tokens);
        row.usd += m.usd;
        row.messages += m.messages;
        row.unpriced += m.unpriced;
        row.estimated += m.estimated;
        estimated_usd += m.estimated_usd;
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

    /// The columns, their order and the indexes `messages` has after the migrations.
    const SCHEMA: &str = "
        CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL DEFAULT '', timestamp TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0, parent_id TEXT, usage_prompt_tokens INTEGER, usage_completion_tokens INTEGER, cost_cents INTEGER,
            blocks TEXT, cache_read_tokens INTEGER, cache_creation_tokens INTEGER, cost_estimated INTEGER);
        CREATE INDEX idx_messages_session ON messages(session_key);
        CREATE INDEX idx_messages_session_order ON messages(session_key, sort_order);
        CREATE INDEX idx_messages_session_parent ON messages(session_key, parent_id);
        CREATE INDEX idx_messages_timestamp ON messages(timestamp);
        CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT UNIQUE NOT NULL, project_path TEXT);
        CREATE INDEX idx_topics_session ON topics(session_key);
        CREATE INDEX idx_topics_project_path ON topics(project_path);
        CREATE TABLE tasks (project_id TEXT, agent_tokens INT, agent_cache_read_tokens INT, completed_at TEXT, updated_at TEXT);
        CREATE TABLE usage_records (session_key TEXT, topic_id TEXT, project_path TEXT, timestamp INT, purpose TEXT, measured INT, error TEXT,
            input_tokens INT, output_tokens INT, cache_read_tokens INT, cost_usd REAL, total_tokens INT);
        CREATE INDEX idx_usage_session ON usage_records(session_key);
        CREATE TABLE schema_migrations (version INTEGER NOT NULL, name TEXT PRIMARY KEY, applied_at TEXT NOT NULL);";
    const SPEND_INDEX: &str = include_str!("../../../runtime/db/migrations/20261222223953-messages-spend-index.sql");

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(SCHEMA).unwrap();
        db.execute_batch(SPEND_INDEX).unwrap();
        db.execute("INSERT INTO schema_migrations VALUES (20261024180000, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-3 days'))", [ESTIMATE_MIGRATION]).unwrap();
        db
    }

    /// The statement of `projectUsage` in `server/usage/project-usage.ts`.
    fn rows_of_bun(db: &Connection, days: Option<u32>) -> Vec<MessageRow> {
        let query = format!(
            "SELECT tp.project_path, SUM({}), \
             SUM(CASE WHEN m.cache_read_tokens IS NOT NULL THEN COALESCE(m.cost_cents, 0) ELSE 0 END) / 100.0, COUNT(*), \
             SUM(CASE WHEN m.cache_read_tokens IS NULL AND COALESCE(m.cost_cents, 0) > 0 THEN 1 ELSE 0 END), \
             SUM(CASE WHEN m.cost_estimated = 1 AND m.cache_read_tokens IS NOT NULL THEN 1 ELSE 0 END), \
             SUM(CASE WHEN m.cost_estimated = 1 AND m.cache_read_tokens IS NOT NULL THEN COALESCE(m.cost_cents, 0) ELSE 0 END) / 100.0 \
             FROM messages m JOIN topics tp ON tp.session_key = m.session_key {LEDGER_JOIN} \
             WHERE tp.project_path IS NOT NULL AND tp.project_path <> '' AND {LEDGER_UNCOVERED}{} GROUP BY tp.project_path",
            cost_from_message(),
            if days.is_some() { MESSAGE_WINDOW } else { "" },
        );
        let arg: Vec<String> = days.iter().map(|d| format!("-{d}")).collect();
        let mut statement = db.prepare(&query).unwrap();
        let rows = statement.query_map(params_from_iter(&arg), |r| {
            Ok(MessageRow {
                path: sql::text(r, 0).unwrap(),
                tokens: sql::figure(r, 1),
                usd: sql::figure(r, 2),
                messages: sql::figure(r, 3),
                unpriced: sql::figure(r, 4),
                estimated: sql::figure(r, 5),
                estimated_usd: sql::figure(r, 6),
            })
        });
        rows.unwrap().map(Result::unwrap).collect()
    }

    #[test]
    fn the_messages_add_up_as_in_the_statement_of_bun() {
        let db = database();
        db.execute_batch(
            "INSERT INTO topics VALUES ('a', 'sa', '/work/alpha'), ('b', 'sb', '/work/beta'), ('c', 'sc', '/work/alpha'), ('d', 'sd', NULL), ('e', 'se', '/work/only-asked');
             INSERT INTO usage_records (session_key, purpose, timestamp) VALUES ('sb', 'subagent', CAST(strftime('%s', 'now', '-5 days') AS INTEGER) * 1000);
             WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 399)
             INSERT INTO messages (id, session_key, role, timestamp, sort_order, usage_prompt_tokens, usage_completion_tokens, cost_cents, cache_read_tokens, cost_estimated)
             SELECT 'm' || i, substr('sasbscsd', 1 + 2 * (i % 4), 2), iif(i % 8 < 4, 'user', 'assistant'),
                    strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || (i / 40) || ' days', '-1 minutes'), i,
                    iif(i % 8 < 4, NULL, 1000 + i * 7), iif(i % 8 < 4, NULL, i * 3), iif(i % 8 < 4 OR i % 24 = 5, NULL, 1 + i),
                    iif(i % 8 < 4 OR i % 40 > 30, NULL, i * 11), iif(i % 8 >= 4 AND i >= 200 AND i % 5 = 0, 1, NULL)
             FROM n;
             INSERT INTO messages (id, session_key, role, timestamp) VALUES ('asked', 'se', 'user', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 minutes'));",
        )
        .unwrap();
        for days in [None, Some(7), Some(1)] {
            let rows = message_rows(&db, days).unwrap();
            assert_eq!(rows, rows_of_bun(&db, days), "window {days:?}");
            assert_eq!(rows.len(), 3);
        }
        let all = message_rows(&db, None).unwrap();
        assert!(all.iter().any(|r| r.estimated > 0.0) && all.iter().any(|r| r.unpriced > 0.0));
    }

    #[test]
    fn the_messages_are_counted_without_reading_the_table() {
        let db = database();
        for days in [None, Some(7)] {
            for query in [count_query(days), cost_query(days), estimate_query(days)] {
                let arg: Vec<String> = days.iter().map(|d| format!("-{d}")).collect();
                let mut statement = db.prepare(&format!("EXPLAIN QUERY PLAN {query}")).unwrap();
                let plan: Vec<String> = statement.query_map(params_from_iter(&arg), |r| r.get(3)).unwrap().map(Result::unwrap).collect();
                let reads: Vec<&String> = plan.iter().filter(|l| matches!(l.split(' ').nth(1), Some("m" | "messages"))).collect();
                assert!(!reads.is_empty(), "{plan:#?}");
                for read in reads {
                    // The rows older than the estimates are opened one by one.
                    assert!(read.contains("COVERING INDEX") || read.contains("INTEGER PRIMARY KEY (rowid=?)"), "{read}\n{plan:#?}");
                }
            }
        }
    }

    #[test]
    fn one_migration_marks_the_estimates() {
        // `estimate_query` skips the rows newer than it: another writer has to change that query.
        let folder = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime/db/migrations");
        let mut writers: Vec<String> = std::fs::read_dir(folder)
            .unwrap()
            .map(|file| file.unwrap())
            .filter(|file| std::fs::read_to_string(file.path()).is_ok_and(|text| text.contains("cost_estimated =")))
            .map(|file| file.file_name().to_string_lossy().into_owned())
            .collect();
        writers.sort();
        assert_eq!(writers, [ESTIMATE_MIGRATION]);
    }

    #[test]
    fn a_folder_and_its_board_are_one_project() {
        let db = database();
        db.execute_batch(
            "INSERT INTO topics VALUES ('t', 's', '/work/alpha');
             INSERT INTO messages (id, session_key, role, timestamp, cost_cents, usage_prompt_tokens, usage_completion_tokens, cache_read_tokens)
             VALUES ('m', 's', 'assistant', datetime('now'), 150, 100, 10, 50);",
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
