//! The agent routes of the Topics server (part of slice S8 of the Rust port),
//! with no transport. [`Routes::answer`] takes a request and gives the reply Bun
//! would give; `None` hands the request back to Bun untouched.
//!
//! Ported here: what reads or writes files and the channel bridge's database.
//! Whatever needs Bun's memory (MCP fleet, provider registry, Claude session
//! tracker) or calls a model is not claimed.

pub mod channels;
pub mod env;
pub mod fsx;
pub mod health;
pub mod http;
pub mod js;
pub mod registry;
pub mod settings;

use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};

pub use env::Env;
pub use http::Reply;

const CACHE: Duration = Duration::from_secs(60);
const ACTIVITY_DAYS: i64 = 7;

/// The paths claimed, `{id}` standing for one segment.
pub const PATHS: [(&str, &[&str]); 14] = [
    ("/api/stt/vuota", &["POST"]),
    ("/api/mcp/gateway/settings", &["GET"]),
    ("/api/skills/load", &["POST"]),
    ("/api/providers/endpoints", &["GET"]),
    ("/api/agent-channels", &["GET"]),
    ("/api/agent-channels/card/{id}", &["GET"]),
    ("/api/agent-channels/messages", &["GET"]),
    ("/api/agent-channels/places", &["GET"]),
    ("/api/agent-channels/activity", &["GET"]),
    ("/api/agent-config", &["GET"]),
    ("/api/agent-config/persona", &["GET"]),
    ("/api/agent-permissions", &["GET"]),
    ("/api/agent-permissions/stopped", &["GET"]),
    ("/api/agents", &["GET", "POST"]),
];

pub struct Request<'a> {
    pub method: &'a str,
    /// Path as on the wire, after the server's normalization.
    pub path: &'a str,
    pub query: Option<&'a str>,
    pub authorization: Option<&'a str>,
    pub daemon_token: Option<&'a str>,
    pub user_agent: Option<&'a str>,
    pub body: &'a [u8],
}

struct Cached {
    at: Instant,
    value: Value,
}

/// The routes and what they remember between calls, one per server.
pub struct Routes {
    env: Env,
    titles: Mutex<Option<Cached>>,
    places: Mutex<Option<Cached>>,
    activity: Mutex<Option<Cached>>,
    health: Mutex<Option<Cached>>,
    /// `engine.json` has one writer, and it writes one change at a time.
    creating: Mutex<()>,
}

/// The value of the last minute, or a new one. `None` is not remembered.
fn remembered(slot: &Mutex<Option<Cached>>, fresh: impl FnOnce() -> Option<Value>) -> Option<Value> {
    let mut slot = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(cached) = slot.as_ref().filter(|c| c.at.elapsed() <= CACHE) {
        return Some(cached.value.clone());
    }
    let value = fresh()?;
    *slot = Some(Cached { at: Instant::now(), value: value.clone() });
    Some(value)
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn body_json(body: &[u8]) -> Option<Value> {
    // `req.json()` decodes as UTF-8, replacing what is not, and drops a BOM.
    let text = String::from_utf8_lossy(body);
    serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text)).ok()
}

impl Routes {
    pub fn new(env: Env) -> Self {
        Self { env, titles: Mutex::default(), places: Mutex::default(), activity: Mutex::default(), health: Mutex::default(), creating: Mutex::default() }
    }

    /// The bridge's database, read only. The inner `None`: there is none.
    fn channels_db(&self) -> Option<Option<Connection>> {
        if !self.env.channels_db.exists() {
            return Some(None);
        }
        Connection::open_with_flags(&self.env.channels_db, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).ok().map(Some)
    }

    fn read_db(&self, empty: Value, read: impl FnOnce(&Connection) -> Value) -> Option<Value> {
        Some(self.channels_db()?.map_or(empty, |db| read(&db)))
    }

    pub fn answer(&self, request: &Request) -> Option<Reply> {
        let query: Vec<(String, String)> = url::form_urlencoded::parse(request.query.unwrap_or("").as_bytes()).into_owned().collect();
        let param = |name: &str| query.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str());
        let env = &self.env;
        let ok = |value: Value| Some(Reply::json(200, &value));
        match (request.method, request.path) {
            ("POST", "/api/stt/vuota") => {
                let body = body_json(request.body);
                // A body that is literally `null` makes Bun answer 500.
                if body.as_ref().is_some_and(Value::is_null) {
                    return None;
                }
                log_empty_note(request, &body.unwrap_or(Value::Null));
                ok(json!({ "ok": true }))
            }
            ("GET", "/api/mcp/gateway/settings") => {
                if !settings::daemon_authorized(env, request.authorization, request.daemon_token) {
                    return Some(Reply::error(401, "daemon token required"));
                }
                ok(settings::gateway(env))
            }
            ("POST", "/api/skills/load") => {
                if !settings::daemon_authorized(env, request.authorization, request.daemon_token) {
                    return Some(Reply::error(401, "daemon token required"));
                }
                let Some(body) = body_json(request.body).filter(|b| b.is_object() || b.is_array()) else {
                    return Some(Reply::error(400, "a JSON object is required"));
                };
                let cwd = body.get("cwd").and_then(Value::as_str);
                ok(json!({ "result": settings::load_skill(env, body.get("name"), cwd) }))
            }
            ("GET", "/api/providers/endpoints") => ok(json!({ "endpoints": settings::endpoints(env) })),
            ("GET", "/api/agent-channels") => {
                let titles = remembered(&self.titles, || self.read_db(json!({}), channels::titles))?;
                ok(json!({ "titles": titles }))
            }
            ("GET", "/api/agent-channels/places") => {
                let places = remembered(&self.places, || self.read_db(json!({}), channels::places))?;
                ok(json!({ "places": places }))
            }
            ("GET", "/api/agent-channels/activity") => {
                let both = remembered(&self.activity, || {
                    self.read_db(json!({ "rows": [], "turns": [] }), |db| {
                        let now = now_ms();
                        json!({ "rows": channels::activity(db, ACTIVITY_DAYS, now), "turns": channels::turns(db, ACTIVITY_DAYS, now) })
                    })
                })?;
                ok(json!({ "days": ACTIVITY_DAYS, "rows": both["rows"], "turns": both["turns"] }))
            }
            ("GET", "/api/agent-channels/messages") => {
                let limit = param("limit").map_or(50.0, js::parse_number);
                let limit = if limit.is_finite() { limit } else { 50.0 };
                let messages = self.read_db(json!([]), |db| channels::messages(db, param("chat").unwrap_or(""), limit))?;
                ok(json!({ "messages": messages }))
            }
            ("GET", "/api/agent-permissions") => match param("agent").filter(|a| !a.is_empty()) {
                None => Some(Reply::json(400, &json!({ "error": "agent is required" }))),
                Some(agent) => ok(registry::permissions(env, agent)?),
            },
            ("GET", "/api/agent-permissions/stopped") => self.stopped(&param),
            ("GET", "/api/agent-config/persona") => {
                let flag = |name: &str| param(name) == Some("1");
                let flags = registry::PersonaFlags { walled: flag("walled"), owner: flag("owner"), private: flag("private") };
                match registry::persona(env, param("agent").unwrap_or(""), &flags)? {
                    Some(persona) => ok(persona),
                    None => Some(Reply::json(404, &json!({ "error": "unknown agent" }))),
                }
            }
            ("GET", "/api/agent-config") => {
                if !env.channels_home.join("config.json").exists() {
                    return ok(json!({ "agents": [], "issues": [], "health": null }));
                }
                let health = remembered(&self.health, || {
                    let health = health::check();
                    Some(json!({ "ok": health.ok, "text": health.text }))
                })?;
                let mut registry = registry::read(env)?;
                registry["health"] = health;
                ok(registry)
            }
            ("GET", "/api/agents") => ok(json!({ "agents": registry::agents(env)? })),
            ("POST", "/api/agents") => {
                let Some(body) = body_json(request.body) else { return Some(Reply::json(400, &json!({ "error": "invalid JSON body" }))) };
                let _one = self.creating.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                match registry::create(env, &body)? {
                    Ok(agent) => ok(json!({ "ok": true, "agent": agent })),
                    Err(message) => Some(Reply::json(400, &json!({ "error": message }))),
                }
            }
            ("GET", path) => {
                let card = path.strip_prefix("/api/agent-channels/card/")?;
                if card.is_empty() || !card.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
                    return None;
                }
                let threads = self.read_db(json!([]), |db| channels::card_threads(db, card))?;
                ok(json!({ "threads": threads }))
            }
            _ => None,
        }
    }

    fn stopped<'a>(&self, param: &impl Fn(&str) -> Option<&'a str>) -> Option<Reply> {
        let or = |name: &str, default: f64| {
            let read = js::parse_number(param(name).unwrap_or(""));
            let read = if param(name).is_none() { default } else { read };
            if read.is_nan() || read == 0.0 { default } else { read }
        };
        let some = |name: &str| param(name).filter(|v| !v.is_empty()).map(str::to_string);
        let asked = channels::StoppedQuery { agent: some("agent"), reason: some("reason"), page: or("page", 1.0), page_size: or("pageSize", 20.0) };
        let db = self.channels_db()?;
        let owner = registry::account_owner(&self.env.channels_home);
        let mut result = channels::stopped(db.as_ref(), owner.as_deref(), &asked);
        let titles = db.as_ref().map_or_else(|| json!({}), channels::titles);
        for row in result["rows"].as_array_mut().into_iter().flatten() {
            let title = row["chat"].as_str().and_then(|chat| titles.get(chat)).cloned().unwrap_or(Value::Null);
            row["chatTitle"] = title;
        }
        Some(Reply::json(200, &result))
    }
}

/// The line a phone without a console leaves where someone will find it.
fn log_empty_note(request: &Request, body: &Value) {
    let n = |key: &str| js::number(body.get(key).and_then(Value::as_f64).unwrap_or(-1.0));
    let text = |key: &str| body.get(key).and_then(Value::as_str).filter(|v| js::length(v) <= 80).unwrap_or("?").to_string();
    eprintln!(
        "[stt] nota vocale VUOTA: {} spezzoni, {} byte, mime {}, superficie {} · {}", // allow-italian: literal log line of Bun
        n("spezzoni"), // allow-italian: wire field
        n("byte"),
        text("mimeType"),
        text("superficie"), // allow-italian: wire field
        js::head(request.user_agent.unwrap_or("?"), 120),
    );
}
