//! `server/services/profile-stats.ts`: how much work went through here. Reads
//! only; a table an older schema lacks counts as zero.

use serde_json::Value;
use topics_server_core::js;
use topics_server_core::rusqlite::{Connection, OptionalExtension};

use crate::ports::{js_text, BoardIds, TaskTimerReads};
use crate::services::project_store::rows;

#[derive(Clone, Debug, serde::Serialize)]
pub struct Sessions {
    pub total: f64,
    pub open: f64,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct Messages {
    pub total: f64,
    pub assistant: f64,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct Tokens {
    pub total: f64,
    pub chat: f64,
    pub agents: f64,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cost {
    pub measured_usd: f64,
    pub uncertain_rows: f64,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tasks {
    pub total: f64,
    pub done: f64,
    pub in_progress: f64,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct Day {
    pub date: String,
    pub tokens: f64,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub first_seen: Value,
    pub active_days: usize,
    pub streak_days: usize,
    pub last30: Vec<Day>,
}

/// `ProfileStats` of `shared/types.ts`.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileStats {
    pub sessions: Sessions,
    pub messages: Messages,
    pub tokens: Tokens,
    pub cost: Cost,
    pub tasks: Tasks,
    pub projects: f64,
    pub agent_hours: f64,
    pub activity: Activity,
}

const DAY_MS: i64 = 86_400_000;

fn num(value: Option<&Value>) -> f64 {
    value.and_then(Value::as_f64).filter(|n| n.is_finite()).unwrap_or(0.0)
}

fn scalar(db: &Connection, sql: &str) -> f64 {
    rows(db, sql, []).map_or(0.0, |found| num(found.first().and_then(|r| r.get("v"))))
}

/// `Math.round`: halves go up.
fn round(n: f64) -> f64 {
    let floor = n.floor();
    if n - floor >= 0.5 { floor + 1.0 } else { floor }
}

/// `YYYY-MM-DD` in UTC.
fn day(ms: i64) -> String {
    js_text::slice(&js::iso_time(ms), 0, 10)
}

/// The consecutive active days that reach up to yesterday or today.
pub fn streak(active_days: &[Option<String>], today_ms: i64) -> usize {
    let active: std::collections::HashSet<&str> = active_days.iter().filter_map(Option::as_deref).collect();
    let mut cursor = if active.contains(day(today_ms).as_str()) { today_ms } else { today_ms - DAY_MS };
    let mut n = 0;
    while active.contains(day(cursor).as_str()) {
        n += 1;
        cursor -= DAY_MS;
    }
    n
}

/// Days with their tokens, in insertion order; a timestamp SQLite cannot read
/// groups under a null day, which Bun counts as active.
fn add(per_day: &mut Vec<(Option<String>, f64)>, date: Option<String>, tokens: f64, replace: bool) {
    match per_day.iter_mut().find(|(d, _)| *d == date) {
        Some(entry) => entry.1 = if replace { tokens } else { entry.1 + tokens },
        None => per_day.push((date, tokens)),
    }
}

pub fn compute_profile_stats(db: &Connection, now: i64) -> ProfileStats {
    let sessions = Sessions {
        total: scalar(db, "SELECT COUNT(*) AS v FROM topics"),
        open: scalar(db, "SELECT COUNT(*) AS v FROM topics WHERE archived = 0"),
    };
    let messages = Messages {
        total: scalar(db, "SELECT COUNT(*) AS v FROM messages"),
        assistant: scalar(db, "SELECT COUNT(*) AS v FROM messages WHERE role = 'assistant'"),
    };
    let chat = scalar(db, "SELECT COALESCE(SUM(COALESCE(usage_prompt_tokens, 0) + COALESCE(usage_completion_tokens, 0)), 0) AS v FROM messages");
    let agents = scalar(db, "SELECT COALESCE(SUM(agent_tokens + agent_cache_read_tokens), 0) AS v FROM tasks");
    // A cost is reliable only where the cache was broken out.
    let cents = scalar(db, "SELECT COALESCE(SUM(cost_cents), 0) AS v FROM messages WHERE cache_read_tokens IS NOT NULL");
    let uncertain_rows = scalar(db, "SELECT COUNT(*) AS v FROM messages WHERE cost_cents > 0 AND cache_read_tokens IS NULL");
    let tasks = Tasks {
        total: scalar(db, "SELECT COUNT(*) AS v FROM tasks"),
        done: scalar(db, "SELECT COUNT(*) AS v FROM tasks WHERE status = 'done'"),
        in_progress: scalar(db, "SELECT COUNT(*) AS v FROM tasks WHERE status = 'in_progress'"),
    };
    let projects = scalar(db, "SELECT COUNT(*) AS v FROM projects WHERE archived = 0");
    let agent_ms = scalar(db, "SELECT COALESCE(SUM(agent_ms), 0) AS v FROM tasks");
    let first_seen = rows(db, "SELECT MIN(timestamp) AS v FROM messages", [])
        .ok()
        .and_then(|found| found.first().and_then(|r| r.get("v").cloned()))
        .unwrap_or(Value::Null);

    let date_of = |r: &serde_json::Map<String, Value>| r.get("date").and_then(Value::as_str).map(String::from);
    let mut per_day: Vec<(Option<String>, f64)> = Vec::new();
    let by_message = rows(
        db,
        "SELECT date(timestamp) AS date, SUM(COALESCE(usage_prompt_tokens, 0) + COALESCE(usage_completion_tokens, 0)) AS tokens
           FROM messages WHERE timestamp IS NOT NULL GROUP BY date(timestamp)",
        [],
    );
    for r in by_message.unwrap_or_default() {
        add(&mut per_day, date_of(&r), num(r.get("tokens")), true);
    }
    // The board's days count as activity too.
    let by_task = rows(
        db,
        "SELECT date(completed_at) AS date, SUM(agent_tokens + agent_cache_read_tokens) AS tokens
           FROM tasks WHERE completed_at IS NOT NULL GROUP BY date(completed_at)",
        [],
    );
    for r in by_task.unwrap_or_default() {
        if let Some(date) = date_of(&r).filter(|d| !d.is_empty()) {
            add(&mut per_day, Some(date), num(r.get("tokens")), false);
        }
    }

    let last30 = (0..30)
        .rev()
        .map(|i| {
            let date = day(now - i * DAY_MS);
            let tokens = per_day.iter().find(|(d, _)| d.as_deref() == Some(&date)).map_or(0.0, |(_, t)| *t);
            Day { date, tokens }
        })
        .collect();
    let days: Vec<Option<String>> = per_day.into_iter().map(|(d, _)| d).collect();

    ProfileStats {
        sessions,
        messages,
        tokens: Tokens { total: chat + agents, chat, agents },
        cost: Cost { measured_usd: round(cents) / 100.0, uncertain_rows },
        tasks,
        projects,
        agent_hours: round(agent_ms / 3_600_000.0 * 10.0) / 10.0,
        activity: Activity { first_seen, active_days: days.len(), streak_days: streak(&days, now), last30 },
    }
}

pub const PROFILE_STATS_TTL_MS: i64 = 15_000;

/// The short memory the routes share; another database does not inherit it.
#[derive(Default)]
pub struct ProfileStatsCache {
    entry: Option<(Option<String>, i64, ProfileStats)>,
}

impl ProfileStatsCache {
    pub fn profile_stats_cached(&mut self, db: &Connection, now: i64) -> ProfileStats {
        let file = db.path().map(String::from);
        match &self.entry {
            Some((of, at, value)) if *of == file && now - at < PROFILE_STATS_TTL_MS => value.clone(),
            _ => {
                let value = compute_profile_stats(db, now);
                self.entry = Some((file, now, value.clone()));
                value
            }
        }
    }

    pub fn reset_profile_stats_cache(&mut self) {
        self.entry = None;
    }
}

const PUBLIC_PROJECT_SQL: &str = r"p.name NOT LIKE '.%' AND p.path NOT LIKE '%/.%' AND p.path NOT LIKE '%\.%'";

fn is_public_project(name: &str, path: &str) -> bool {
    !name.starts_with('.') && !path.contains("/.") && !path.contains("\\.")
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceCounts {
    pub open_sessions: f64,
    pub working_sessions: f64,
    pub active_tasks: f64,
    pub focus_project: Value,
    pub external_sessions: f64,
    pub external_working: f64,
}

/// The project in the foreground: the board's, else the latest topic's.
fn focus_project(db: &Connection, ids: &dyn BoardIds, reads: &dyn TaskTimerReads) -> topics_server_core::rusqlite::Result<Value> {
    let board_id = rows(db, reads.oldest_working_board_sql(), [])?
        .first()
        .and_then(|r| r.get("v"))
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .map(String::from);
    let mut focus = Value::Null;
    if let Some(board_id) = board_id {
        let projects = rows(db, "SELECT id, name, path FROM projects WHERE path IS NOT NULL", [])?;
        // `id` too: rows from before the slug carry the UUID.
        let text = |r: &serde_json::Map<String, Value>, key: &str| r.get(key).map(js_text::string).unwrap_or_default();
        let board = projects.iter().find(|p| ids.project_id_for_path(&text(p, "path")) == board_id || text(p, "id") == board_id);
        if let Some(board) = board {
            // A private board stays unnamed, and no other project is named for it.
            if !is_public_project(&text(board, "name"), &text(board, "path")) {
                return Ok(Value::Null);
            }
            focus = board.get("name").cloned().unwrap_or(Value::Null);
        }
    }
    if focus.as_str().is_some_and(|s| !s.is_empty()) {
        return Ok(focus);
    }
    let sql = format!(
        "SELECT p.name AS v FROM topics tp JOIN projects p ON p.path = tp.project_path
          WHERE tp.archived = 0 AND tp.project_path IS NOT NULL AND {PUBLIC_PROJECT_SQL}
          ORDER BY tp.updated_at DESC LIMIT 1"
    );
    let latest: Option<String> = db.query_row(&sql, [], |r| r.get(0)).optional()?;
    Ok(latest.map_or(Value::Null, Value::from))
}

pub fn compute_presence_counts(
    db: &Connection,
    ids: &dyn BoardIds,
    reads: &dyn TaskTimerReads,
    live_turns: f64,
    external_sessions: f64,
    external_working: f64,
) -> PresenceCounts {
    PresenceCounts {
        open_sessions: scalar(db, "SELECT COUNT(*) AS v FROM topics WHERE archived = 0"),
        active_tasks: scalar(db, reads.working_tasks_count_sql()),
        external_sessions,
        external_working,
        // The board's turns are already among the live ones.
        working_sessions: live_turns.max(0.0),
        focus_project: focus_project(db, ids, reads).unwrap_or(Value::Null),
    }
}
