//! THE ONE PLACE the host plugs into. It maps a request to an answer with plain
//! values; the axum router and `Ctx` of `topics-server-core` go on top of it.
//!
//! What the host owes each route:
//! - a `Reader` that runs a closure on a read-only connection (or does not, when
//!   there is no database: the route then answers 500). It is never held across
//!   the call to switchboard;
//! - `Route::blocks` (the heavy slot's 15 s hold, the HTTP call to
//!   switchboard): call it on a blocking thread, which also keeps the hold going
//!   when the caller leaves, as Bun does;
//! - one `State` for the life of the process: it holds the queue of heavy commands;
//! - nothing here writes a table or publishes a frame.
//!
//! `claim` answers `None` for every other path and method: those stay in Bun.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use rusqlite::Connection;
use serde_json::Value;

use crate::heavy_slot::{Answer, Broker, Machine};
use crate::js::object;
use crate::usage::{self, Filter};
use crate::{engine_log, mail_rules, pressure, quota, time, topics_check, Env};

const HOLD: Duration = Duration::from_millis(15_000);
const STEP: Duration = Duration::from_millis(400);
const USAGE_CACHE_MS: i64 = 60_000;
const USAGE_TIMEOUT: Duration = Duration::from_millis(20_000);

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Route {
    HeavyStatus,
    HeavyAcquire,
    HeavyRenew,
    HeavyRelease,
    TopicsCheck,
    MailRules,
    MailActions,
    EngineLog,
    QuotaReadings,
    HubUsage { csv: bool },
}

impl Route {
    pub fn blocks(self) -> bool {
        matches!(self, Route::HeavyAcquire | Route::HubUsage { .. })
    }
}

pub fn claim(method: &str, path: &str) -> Option<Route> {
    Some(match (method, path) {
        ("GET", "/api/heavy-slot") => Route::HeavyStatus,
        ("POST", "/api/heavy-slot/acquire") => Route::HeavyAcquire,
        ("POST", "/api/heavy-slot/renew") => Route::HeavyRenew,
        ("POST", "/api/heavy-slot/release") => Route::HeavyRelease,
        ("GET", "/api/topics-check") => Route::TopicsCheck,
        ("GET", "/api/system/engine-log") => Route::EngineLog,
        ("GET", "/api/quota-readings") => Route::QuotaReadings,
        ("GET", "/api/hub-usage") => Route::HubUsage { csv: false },
        ("GET", "/api/hub-usage.csv") => Route::HubUsage { csv: true },
        ("GET", _) if path == "/api/mail-rules" || path.starts_with("/api/mail-rules/") => {
            // As Bun splits it: empty segments do not count.
            let parts: Vec<&str> = path["/api/mail-rules".len()..].split('/').filter(|p| !p.is_empty()).collect();
            match parts.as_slice() {
                [] => Route::MailRules,
                ["actions"] => Route::MailActions,
                _ => return None,
            }
        }
        _ => return None,
    })
}

#[derive(Debug, PartialEq)]
pub enum Body {
    Json(Value),
    Csv(String),
}

/// Every reply carries `cache-control: no-store`.
#[derive(Debug, PartialEq)]
pub struct Reply {
    pub status: u16,
    pub body: Body,
}

impl Reply {
    pub fn json(status: u16, value: Value) -> Reply {
        Reply { status, body: Body::Json(value) }
    }

    pub fn error(status: u16, message: &str) -> Reply {
        Reply::json(status, object([("error", message.into())]))
    }

    fn failed() -> Reply {
        Reply::error(500, "Internal server error")
    }
}

/// Runs the closure on a connection to Bun's database, when there is one.
pub type Reader<'a> = &'a dyn Fn(&mut dyn FnMut(&Connection));

type Rows = std::sync::Arc<Vec<Value>>;

/// What lives as long as the process: the queue of heavy commands and the cache of the proxy's rows.
pub struct State<M: Machine = pressure::System> {
    pub heavy: Mutex<Broker<M>>,
    usage_rows: Mutex<Vec<(i64, i64, Rows)>>,
}

impl Default for State {
    fn default() -> Self {
        State::new(pressure::System::default())
    }
}

impl<M: Machine> State<M> {
    pub fn new(machine: M) -> Self {
        State { heavy: Mutex::new(Broker::new(machine)), usage_rows: Mutex::new(Vec::new()) }
    }

    /// Keeps the CPU baseline recent. In Bun the board's polls move it; here the host calls this on a timer.
    pub fn sample_pressure(&self) {
        self.broker().sample();
    }

    fn broker(&self) -> std::sync::MutexGuard<'_, Broker<M>> {
        // A panic while the lock was held leaves the queue usable.
        self.heavy.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

pub struct Request<'a> {
    /// The raw query string, without `?`.
    pub query: &'a str,
    pub body: &'a [u8],
}

pub fn answer<M: Machine>(state: &State<M>, env: &Env, route: Route, request: &Request, reader: Reader) -> Reply {
    let query: Vec<(String, String)> = form_urlencoded::parse(request.query.as_bytes()).into_owned().collect();
    let param = |name: &str| query.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str());
    let read = |f: &dyn Fn(&Connection) -> rusqlite::Result<Value>| {
        let mut out = None;
        reader(&mut |db| out = Some(f(db)));
        match out {
            Some(Ok(value)) => Reply::json(200, value),
            _ => Reply::failed(),
        }
    };
    match route {
        Route::HeavyStatus => Reply::json(200, state.broker().status()),
        Route::HeavyAcquire | Route::HeavyRenew | Route::HeavyRelease => heavy(state, route, request.body),
        Route::TopicsCheck => {
            let now = pressure::now_ms();
            read(&|db| topics_check::current(db, now, &time::device_zone(Some(db), env)))
        }
        Route::MailRules => read(&mail_rules::list),
        Route::MailActions => read(&|db| mail_rules::actions(db, param("limit"))),
        Route::EngineLog => match engine_log::read(env, param("agent"), param("level")) {
            Some(value) => Reply::json(200, value),
            None => Reply::failed(),
        },
        Route::QuotaReadings => match quota::read_quota_readings(env) {
            Some(readings) => Reply::json(200, object([("readings", readings)])),
            None => Reply::error(404, "no quota history on this machine"),
        },
        Route::HubUsage { csv } => hub_usage(state, env, &query, csv, reader),
    }
}

fn heavy<M: Machine>(state: &State<M>, route: Route, body: &[u8]) -> Reply {
    let body: Value = serde_json::from_slice(body).unwrap_or_else(|_| Value::Object(Default::default()));
    // `null.id` throws in Bun.
    if body.is_null() {
        return Reply::failed();
    }
    let id = body.get("id").and_then(Value::as_str).filter(|s| !s.is_empty());
    let ok = |ok: bool| Reply::json(200, object([("ok", ok.into())]));
    match route {
        Route::HeavyRenew => ok(id.is_some_and(|id| state.broker().renew(id))),
        Route::HeavyRelease => ok(id.is_some_and(|id| state.broker().release(id))),
        _ => {
            // `slice(0, 200)` counts UTF-16 units.
            let label = body.get("label").and_then(Value::as_str).map_or_else(
                || "heavy".to_owned(),
                |label| {
                    let mut units = 0;
                    label.chars().take_while(|c| {
                        units += c.len_utf16();
                        units <= 200
                    })
                    .collect()
                },
            );
            let pid = body.get("pid").and_then(Value::as_f64).filter(|p| p.fract() == 0.0 && *p > 0.0).map(|p| p as i64);
            let mut answer = state.broker().request(&label, pid, id);
            let until = Instant::now() + HOLD;
            while let Answer::Waiting { id, .. } = &answer {
                if Instant::now() >= until {
                    break;
                }
                let id = id.clone();
                std::thread::sleep(STEP);
                answer = state.broker().request(&label, pid, Some(&id));
            }
            Reply::json(200, answer.json())
        }
    }
}

/// `GET {base}/api/token-usage?since=`: the rows, or the reason shown with the 502.
fn fetch_rows(base: &str, since: i64) -> Result<Vec<Value>, String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(USAGE_TIMEOUT))
        .max_redirects(0)
        .max_redirects_will_error(false)
        .http_status_as_error(false)
        .proxy(None)
        .build()
        .into();
    let unreachable = |e: ureq::Error| {
        let why = match e {
            ureq::Error::Timeout(_) => format!("timed out after {} ms", USAGE_TIMEOUT.as_millis()),
            // What Bun's `fetch` says when nobody listens.
            ureq::Error::Io(_) | ureq::Error::ConnectionFailed | ureq::Error::HostNotFound => "Unable to connect. Is the computer able to access the url?".to_owned(),
            other => other.to_string(),
        };
        format!("switchboard not reachable at {base}: {why}")
    };
    let mut response = agent.get(format!("{base}/api/token-usage?since={since}")).call().map_err(unreachable)?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("switchboard answered {}", status.as_u16()));
    }
    let bytes = response.body_mut().with_config().limit(256 * 1024 * 1024).read_to_vec().map_err(unreachable)?;
    match serde_json::from_slice(&bytes) {
        Ok(Value::Array(rows)) => Ok(rows),
        Ok(_) => Err("switchboard answered no list".to_owned()),
        Err(e) => Err(format!("switchboard not reachable at {base}: {e}")),
    }
}

fn hub_usage<M: Machine>(state: &State<M>, env: &Env, query: &[(String, String)], csv: bool, reader: Reader) -> Reply {
    let refuse = |status: u16, error: &str| Reply::json(status, object([("error", error.into()), ("upstream", "switchboard".into())]));
    let Some(base) = usage::switchboard_base(env) else { return refuse(503, "switchboard not available on this server") };
    let days = usage::parse_days(query.iter().find(|(k, _)| k == "days").map(|(_, v)| v.as_str()));
    let filter = Filter::from_query(query);
    let now = pressure::now_ms();
    let mut zone = None;
    reader(&mut |db| zone = Some(time::device_zone(Some(db), env)));
    let zone = zone.unwrap_or_else(|| time::device_zone(None, env));
    let cache = || state.usage_rows.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let hit = cache().iter().find(|c| c.0 == days && now - c.1 < USAGE_CACHE_MS).map(|c| c.2.clone());
    let rows = match hit {
        Some(rows) => rows,
        None => match fetch_rows(&base, time::start_of_day_ms(now, days - 1, &zone)) {
            Ok(rows) => {
                let rows = Rows::new(rows);
                let mut cache = cache();
                cache.retain(|c| c.0 != days);
                cache.push((days, now, rows.clone()));
                rows
            }
            Err(why) => return refuse(502, &why),
        },
    };
    if csv {
        match usage::csv(&rows, days, now, &filter, &zone) {
            Some(text) => Reply { status: 200, body: Body::Csv(text) },
            None => Reply::failed(),
        }
    } else {
        Reply::json(200, usage::aggregate(&rows, days, now, &filter, &zone))
    }
}
