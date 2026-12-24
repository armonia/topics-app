//! The one place a server hooks into: which requests are answered here, what each
//! needs from the host, and the replies in the shape of `json` and
//! `errorResponse` of `server/utils.ts`.
//!
//! No transport and no `Ctx` of its own: the host opens the database read-only,
//! hands over `Env`, and does the two things that only Bun can (the unpriced
//! models it has seen, and the first read of the card register, which writes).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::{activity, agents, card_actions, dashboard, js, machine, people, projects, transcripts, version};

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
    Version,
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
            "/api/version" => Self::Version,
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
    /// The checkout, for `package.json`.
    pub root: &'a Path,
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
    /// What the two writes that reset Bun's cache change.
    stamp: (i64, i64),
    data: Arc<people::Computed>,
}

/// The state Bun keeps per process: the two 60 s caches and the CPU reading.
#[derive(Default)]
pub struct Usage {
    projects: Mutex<Option<Aggregate>>,
    people: Mutex<Option<PeopleCache>>,
    transcripts: transcripts::Cache,
    cpu: version::CpuBusy,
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

/// `POST /records` adds a row, `POST /people/merge` removes a person.
fn people_stamp(db: &Connection) -> (i64, i64) {
    let count = |table: &str| db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0)).unwrap_or(-1);
    (count("usage_records"), count("people"))
}

impl Usage {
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
            Route::Version => Reply::json(200, self.version(env)),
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
        body.insert("cachedAt".into(), Value::from(js::iso(cached.at)));
        body.extend(cached.data.as_object().cloned().unwrap_or_default());
        Reply::json(200, Value::Object(body))
    }

    fn people(&self, query: &str, env: &Env<'_>, person: Option<&str>) -> Reply {
        let asked = js::param(query, "days").map(|d| js::number(&d)).unwrap_or(0.0);
        let days = if asked == 0.0 || asked.is_nan() { 7.0 } else { asked.clamp(1.0, 90.0) };
        let stamp = people_stamp(env.db);
        let mut cache = locked(&self.people);
        if !cache.as_ref().is_some_and(|c| c.days == days && c.stamp == stamp && env.now_ms - c.at < TTL_MS) {
            let history = (env.var)("TOPICS_USAGE_HISTORY_DIR")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| env.home.join(".topics").join("usage-history"))
                .join("history.jsonl");
            match people::compute(env.db, env.home, &history, &self.transcripts, days, env.now_ms) {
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
                body.insert("cachedAt".into(), Value::from(js::iso(at)));
                body.extend(rows);
                Reply::json(200, Value::Object(body))
            }
            Err(e) => Reply::error(500, &e.to_string()),
        }
    }

    fn version(&self, env: &Env<'_>) -> Value {
        let temp = std::env::temp_dir();
        let places = version::Places { home: env.home, temp, windows: cfg!(windows), var: env.var };
        let free = version::disk_roots(env.db, &places).iter().filter_map(|root| machine::free_gb(root)).min_by(f64::total_cmp);
        version::report(
            version::app_version(env.root, (env.var)("TOPICS_PINNED_APP_VERSION").as_deref(), (env.var)("TOPICS_APP_VERSION").as_deref()),
            &machine::hostname(),
            machine::available_memory_mb(),
            free,
            self.cpu.read(),
        )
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
