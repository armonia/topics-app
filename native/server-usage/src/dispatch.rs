//! Which requests this slice answers and what each answers, with no transport:
//! a database connection and plain values in, a reply in the shape of `json` or
//! `errorResponse` of `server/utils.ts` out. `slice.rs` hooks it into the server.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use rusqlite::Connection;
use serde_json::{json, Value};
use topics_server_core::js::iso_time;

use crate::{activity, agents, card_actions, dashboard, js, people, projects};

/// How long a usage aggregate is reused.
const TTL_MS: i64 = 60_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Route {
    ActivityLog,
    Kpis,
    Timeseries,
    CardActions,
    ProjectUsage,
    People,
    /// The id still percent-encoded, as it is in the path.
    Person(String),
    Agents,
}

impl Route {
    /// `None` is a request this slice leaves to Bun.
    pub fn of(method: &str, path: &str) -> Option<Self> {
        if method != "GET" {
            return None;
        }
        Some(match path {
            "/api/activity/log" => Self::ActivityLog,
            "/api/dashboard/kpis" => Self::Kpis,
            "/api/dashboard/timeseries" => Self::Timeseries,
            "/api/usage/card-actions" => Self::CardActions,
            "/api/usage/projects" => Self::ProjectUsage,
            "/api/usage/people" => Self::People,
            "/api/system/agents" => Self::Agents,
            _ => Self::Person(path.strip_prefix("/api/usage/people/")?.to_string()),
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Reply {
    pub status: u16,
    pub body: Value,
    /// `json` says `Cache-Control: no-store`, `errorResponse` says nothing.
    pub no_store: bool,
}

impl Reply {
    pub fn json(status: u16, body: Value) -> Self {
        Self { status, body, no_store: true }
    }

    pub fn error(status: u16, message: &str) -> Self {
        eprintln!("[usage] {status}: {message}");
        Self { status, body: json!({ "error": message }), no_store: false }
    }
}

/// What a request is answered with.
pub struct Env<'a> {
    pub db: &'a Connection,
    /// `homedir()` of the server.
    pub home: &'a Path,
    pub var: &'a dyn Fn(&str) -> Option<String>,
    pub now_ms: i64,
}

struct Aggregate {
    at: i64,
    days: Option<u32>,
    data: Value,
}

struct PeopleCache {
    at: i64,
    days: f64,
    stamp: Stamp,
    data: Arc<people::Computed>,
}

/// What says that a count is out of date before its time: the resets of this
/// process, and what the writes of another one change (`None` when there is none).
#[derive(Clone, Copy, PartialEq)]
struct Stamp {
    resets: u64,
    rows: Option<(i64, i64)>,
}

impl Stamp {
    /// The same authors, whatever rows were added since.
    fn same_people(&self, other: &Self) -> bool {
        self.resets == other.resets && self.rows.map(|r| r.1) == other.rows.map(|r| r.1)
    }
}

/// The state Bun keeps per process: the two 60 s caches and the first card read.
#[derive(Default)]
pub struct Usage {
    projects: Mutex<Option<Aggregate>>,
    people: Mutex<Option<PeopleCache>>,
    people_kept: Mutex<people::Kept>,
    people_resets: AtomicU64,
    /// [`Usage::sole_writer`].
    sole_writer: bool,
    card_register_read: AtomicBool,
}

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// `?range=`: the window in days, `None` for the whole history.
fn range_days(range: &str) -> Option<u32> {
    match range {
        "1d" => Some(1),
        "7d" => Some(7),
        "30d" => Some(30),
        _ => None,
    }
}

fn range(query: &str) -> String {
    js::param(query, "range").filter(|r| !r.is_empty()).unwrap_or_else(|| "all".into())
}

/// What Bun's two resets leave behind: `POST /records` adds a row, `POST /people/merge`
/// removes a person. The engine adds rows too, at every call of a sub-agent.
fn people_stamp(db: &Connection) -> (i64, i64) {
    let count = |table: &str| db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0)).unwrap_or(-1);
    (count("usage_records"), count("people"))
}

impl Usage {
    /// For the server that makes every write itself and calls [`Usage::reset_people`],
    /// as Bun does: the rows of the engine then wait for the next count.
    pub fn sole_writer() -> Self {
        Self { sole_writer: true, ..Self::default() }
    }

    /// Whether this is the first read of the card register: it backfills, so Bun answers it.
    pub fn first_card_read(&self) -> bool {
        !self.card_register_read.swap(true, Ordering::SeqCst)
    }

    /// Bun did not answer that first read: ask again next time.
    pub fn card_read_failed(&self) {
        self.card_register_read.store(false, Ordering::SeqCst);
    }

    /// Whether `/api/usage/projects` has to count again, and so needs the unpriced models.
    pub fn needs_unpriced(&self, query: &str, now_ms: i64) -> bool {
        let days = range_days(&range(query));
        !locked(&self.projects).as_ref().is_some_and(|c| c.days == days && now_ms - c.at < TTL_MS)
    }

    /// A write of this process changed who did what: count the people again. It
    /// waits for nobody: a count under way holds its lock for seconds.
    pub fn reset_people(&self) {
        self.people_resets.fetch_add(1, Ordering::SeqCst);
    }

    /// `unpriced` is read only when `needs_unpriced` said so.
    pub fn answer(&self, route: &Route, query: &str, env: &Env<'_>, unpriced: &[String]) -> Reply {
        match route {
            Route::ActivityLog => Reply::json(200, activity::log(env.db, query)),
            Route::Kpis => dashboard::kpis(env.db).map_or_else(|e| Reply::error(500, &e.to_string()), |body| Reply::json(200, body)),
            Route::Timeseries => {
                let asked = |name: &str, or: &str| js::param(query, name).filter(|v| !v.is_empty()).unwrap_or_else(|| or.into());
                let metric = asked("metric", "throughput");
                match dashboard::series(env.db, &metric, &asked("range", "7d")) {
                    Ok(Some(body)) => Reply::json(200, body),
                    Ok(None) => Reply::error(400, &format!("Unknown metric: {metric}")),
                    Err(e) => Reply::error(500, &e.to_string()),
                }
            }
            Route::CardActions => Reply::json(200, card_actions::read(env.db, query, env.now_ms)),
            Route::ProjectUsage => self.project_usage(query, env, unpriced),
            Route::People => self.people(query, env, None),
            Route::Person(raw) => self.people(query, env, Some(raw)),
            Route::Agents => {
                let machine = agents::Machine { home: env.home, windows: cfg!(windows), var: env.var };
                Reply::json(200, agents::detect(env.db, &machine))
            }
        }
    }

    fn project_usage(&self, query: &str, env: &Env<'_>, unpriced: &[String]) -> Reply {
        let range = range(query);
        let days = range_days(&range);
        let mut cache = locked(&self.projects);
        if !cache.as_ref().is_some_and(|c| c.days == days && env.now_ms - c.at < TTL_MS) {
            match projects::usage(env.db, days, unpriced) {
                Ok(data) => *cache = Some(Aggregate { at: env.now_ms, days, data }),
                Err(e) => return Reply::error(500, &e.to_string()),
            }
        }
        let Some(cached) = cache.as_ref() else { return Reply::error(500, "Failed to compute project usage") };
        let mut body = serde_json::Map::new();
        body.insert("range".into(), Value::from(range));
        body.insert("cachedAt".into(), Value::from(iso_time(cached.at)));
        body.extend(cached.data.as_object().cloned().unwrap_or_default());
        Reply::json(200, Value::Object(body))
    }

    fn people(&self, query: &str, env: &Env<'_>, person: Option<&str>) -> Reply {
        let asked = js::param(query, "days").map(|d| js::number(&d)).unwrap_or(0.0);
        let days = if asked == 0.0 || asked.is_nan() { 7.0 } else { asked.clamp(1.0, 90.0) };
        let mut cache = locked(&self.people);
        let stamp = Stamp { resets: self.people_resets.load(Ordering::SeqCst), rows: (!self.sole_writer).then(|| people_stamp(env.db)) };
        if !cache.as_ref().is_some_and(|c| c.days == days && c.stamp == stamp && env.now_ms - c.at < TTL_MS) {
            let history = (env.var)("TOPICS_USAGE_HISTORY_DIR")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| env.home.join(".topics").join("usage-history"))
                .join("history.jsonl");
            let mut kept = locked(&self.people_kept);
            if !cache.as_ref().is_some_and(|c| c.stamp.same_people(&stamp)) {
                kept.forget_authors();
            }
            // What is about to be replaced goes first: two of them never stand together.
            *cache = None;
            match people::compute(env.db, env.home, &history, &mut kept, days, env.now_ms) {
                Ok(data) => *cache = Some(PeopleCache { at: env.now_ms, days, stamp, data: Arc::new(data) }),
                Err(e) => return Reply::error(500, &e.to_string()),
            }
        }
        let Some((at, data)) = cache.as_ref().map(|c| (c.at, c.data.clone())) else { return Reply::error(500, "Failed to compute people usage") };
        drop(cache);
        let rows = match person {
            None => people::people(&data, env.db),
            Some(raw) => {
                let Some(id) = js::decode_uri_component(raw) else { return Reply::error(500, "URI error") };
                people::person(&data, env.db, (id != "none").then_some(id.as_str()))
            }
        };
        match rows {
            Ok(rows) => {
                let mut body = serde_json::Map::new();
                body.insert("cachedAt".into(), Value::from(iso_time(at)));
                body.extend(rows);
                Reply::json(200, Value::Object(body))
            }
            Err(e) => Reply::error(500, &e.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_ported_reads_are_claimed() {
        assert_eq!(Route::of("GET", "/api/usage/people/merge"), Some(Route::Person("merge".into())));
        assert_eq!(Route::of("POST", "/api/usage/people/merge"), None);
        assert_eq!(Route::of("GET", "/api/usage/top-sessions"), None);
        assert_eq!(Route::of("GET", "/api/system/status"), None);
        assert_eq!(Route::of("GET", "/api/version"), None);
    }

    /// The engine writes a ledger row at every call of a sub-agent: only a reset,
    /// or the minute, asks for another count.
    #[test]
    fn the_rows_of_the_engine_do_not_ask_for_another_count() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, role TEXT, content TEXT, timestamp TEXT, blocks TEXT, author_person_id TEXT,
                 usage_prompt_tokens INTEGER, usage_completion_tokens INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER);
             CREATE TABLE topics (session_key TEXT, provider TEXT, name TEXT);
             CREATE TABLE subagents (parent_session_key TEXT, session_key TEXT, claude_session_id TEXT, cwd TEXT, runtime TEXT, created_at TEXT);
             CREATE TABLE usage_records (timestamp INTEGER, session_key TEXT, author_person_id TEXT, purpose TEXT, label TEXT, input_tokens INTEGER,
                 output_tokens INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER, measured INTEGER);
             CREATE TABLE people (id TEXT, display_name TEXT, remote_id TEXT, email TEXT);
             CREATE TABLE person_identities (person_id TEXT); CREATE TABLE devices (person_id TEXT);
             CREATE TABLE org_members (person_id TEXT); CREATE TABLE installation_owners (person_id TEXT);",
        )
        .unwrap();
        const NOW: i64 = 1_800_000_000_000;
        let spend = || db.execute("INSERT INTO usage_records VALUES (?1, 's', 'ada', 'channel', NULL, 100, 0, 0, 0, 1)", [NOW - 1_000]).unwrap();
        let nowhere = std::env::temp_dir().join("usage-nobody-is-home");
        let count = |usage: &Usage, now_ms: i64| {
            let env = Env { db: &db, home: &nowhere, var: &|_| None, now_ms };
            usage.answer(&Route::People, "", &env, &[]).body["people"][0]["weighted"].clone()
        };
        let (alone, beside_bun) = (Usage::sole_writer(), Usage::default());
        spend();
        assert_eq!((count(&alone, NOW), count(&beside_bun, NOW)), (json!(100), json!(100)));
        spend();
        assert_eq!((count(&alone, NOW + 1), count(&beside_bun, NOW + 1)), (json!(100), json!(200)), "Bun's own writes show only in the table");
        assert_eq!(count(&alone, NOW + TTL_MS), json!(200), "a minute later it is counted again");
        spend();
        alone.reset_people();
        assert_eq!(count(&alone, NOW + TTL_MS + 1), json!(300));
    }

    #[test]
    fn the_first_card_read_is_buns() {
        let usage = Usage::default();
        assert!(usage.first_card_read());
        assert!(!usage.first_card_read());
        usage.card_read_failed();
        assert!(usage.first_card_read());
    }
}
