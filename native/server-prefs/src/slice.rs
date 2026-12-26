//! Where the slice meets a server, in one file: which requests are claimed, how
//! much of a body is read, and the answer. No transport in here.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use url::Url;

use crate::views::html::Language;
use crate::{calendar, client_trace, connections, js, notifications, push, settings, ui_state, views};

/// What the routes reach on this computer.
pub struct Env {
    /// Bun's database; the data folder is the one it sits in.
    pub db_path: PathBuf,
    pub app_data_dir: PathBuf,
    pub home: PathBuf,
}

impl Env {
    fn data_dir(&self) -> &Path {
        self.db_path.parent().unwrap_or_else(|| Path::new("."))
    }

    /// The reasons only Bun knows to refuse a request: a primary handed over, and
    /// for a write the boot hold, which can only be on where nodes are paired.
    fn fenced(&self, write: bool) -> bool {
        if self.app_data_dir.join("primary-retired.json").exists() {
            return true;
        }
        let data = self.data_dir();
        write && [Some(data), data.parent()].into_iter().flatten().any(|state| {
            std::fs::read_dir(state.join("nodes")).is_ok_and(|entries| entries.flatten().any(|e| e.file_name().to_string_lossy().ends_with(".token")))
        })
    }
}

pub struct Request<'a> {
    pub method: &'a str,
    /// The path as the gate judged it, still percent-encoded.
    pub path: &'a str,
    pub query: Option<&'a str>,
    pub host: Option<&'a str>,
    pub tls: bool,
    pub client_id: Option<&'a [u8]>,
    pub content_length: Option<u64>,
}

impl Request<'_> {
    fn param(&self, name: &str) -> Option<String> {
        url::form_urlencoded::parse(self.query.unwrap_or("").as_bytes()).find(|(key, _)| key == name).map(|(_, value)| value.into_owned())
    }

    /// `publicUrl(req).origin`.
    fn origin(&self) -> Option<String> {
        let scheme = if self.tls { "https" } else { "http" };
        let url = Url::parse(&format!("{scheme}://{}/", self.host?)).ok()?;
        Some(url.origin().ascii_serialization())
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Route {
    VapidKey,
    PushDevices,
    Notifications,
    ClientTrace,
    UiState,
    UiStateKey(String),
    SessionDefaults,
    AppSettings,
    Agenda,
    Probe,
    ConnectionRequests,
    Connections,
    PublishView(String),
    Views,
    ViewApp(String),
    View(String),
}

/// The paths a server routes here; which methods are claimed is `route`'s to say.
pub const PATHS: &[&str] = &[
    "/api/push/vapid-public-key",
    "/api/push/devices",
    "/api/notifications",
    "/api/client-trace",
    "/api/ui-state",
    "/api/ui-state/{key}",
    "/api/session-defaults",
    "/api/app-settings",
    "/api/calendar/agenda",
    "/api/calendar/probe",
    "/api/connection-requests",
    "/api/connections",
    "/api/sessions/{key}/views",
    "/api/views",
    "/api/views/{id}",
    "/api/views/{id}/app",
];

/// `None`: Bun's.
pub fn route(method: &str, path: &str) -> Option<Route> {
    let decoded = js::decode_uri_component;
    let parts: Vec<&str> = path.split('/').collect();
    Some(match (method, parts.as_slice()) {
        ("GET", ["", "api", "push", "vapid-public-key"]) => Route::VapidKey,
        ("GET", ["", "api", "push", "devices"]) => Route::PushDevices,
        ("GET", ["", "api", "notifications"]) => Route::Notifications,
        // Every method is the router's: all but POST get its 405.
        (_, ["", "api", "client-trace"]) => Route::ClientTrace,
        ("GET", ["", "api", "ui-state"]) => Route::UiState,
        ("GET", ["", "api", "ui-state", key]) if !key.is_empty() => Route::UiStateKey(decoded(key)?),
        ("GET", ["", "api", "session-defaults"]) => Route::SessionDefaults,
        ("GET", ["", "api", "app-settings"]) => Route::AppSettings,
        ("GET", ["", "api", "calendar", "agenda"]) => Route::Agenda,
        ("POST", ["", "api", "calendar", "probe"]) => Route::Probe,
        ("GET", ["", "api", "connection-requests"]) => Route::ConnectionRequests,
        ("GET", ["", "api", "connections"]) => Route::Connections,
        ("POST", ["", "api", "sessions", key, "views"]) => Route::PublishView(decoded(key)?),
        ("GET", ["", "api", "views"]) => Route::Views,
        ("GET", ["", "api", "views", id, "app"]) => Route::ViewApp(decoded(id)?),
        ("GET", ["", "api", "views", id]) => Route::View(decoded(id)?),
        _ => return None,
    })
}

pub struct Reply {
    pub status: u16,
    /// `None` is an empty body with no headers of its own.
    pub json: Option<String>,
}

impl Reply {
    /// The `ctx.json` of Bun: these keys in this order, and never cached.
    pub fn json(status: u16, value: &Value) -> Self {
        Self { status, json: Some(js::stringify(value)) }
    }

    fn error(status: u16, message: &str) -> Self {
        Self::json(status, &json!({ "error": message }))
    }
}

pub enum BodyRule {
    /// Read at most this much; a longer one is `too_long`.
    Read(usize),
    None,
    /// Answered without reading a byte.
    Refused(Reply),
    /// The request goes to Bun with its body untouched.
    Forward,
}

/// What to do with the body before `answer`.
pub fn body_rule(route: &Route, req: &Request<'_>) -> BodyRule {
    match route {
        Route::ClientTrace if req.method == "POST" => match req.content_length {
            Some(n) if n > client_trace::MAX_BODY_BYTES as u64 => BodyRule::Refused(too_long(route)),
            _ => BodyRule::Read(client_trace::MAX_BODY_BYTES),
        },
        Route::PublishView(_) => match req.content_length {
            Some(n) if n > views::MAX_BODY_BYTES => BodyRule::Refused(Reply::error(413, &format!("view too large ({n} bytes, max {})", views::MAX_BODY_BYTES))),
            Some(n) => BodyRule::Read(n as usize),
            // Bun reads a body of unknown length whole.
            None => BodyRule::Forward,
        },
        Route::Probe => match req.content_length {
            Some(n) if n <= 64 * 1024 => BodyRule::Read(n as usize),
            _ => BodyRule::Forward,
        },
        _ => BodyRule::None,
    }
}

pub fn too_long(_route: &Route) -> Reply {
    Reply::error(413, &format!("Body over {} bytes", client_trace::MAX_BODY_BYTES))
}

/// The answer, or what is left to do for it.
pub enum Answer {
    Reply(Reply),
    Forward,
    /// Reads the network: `calendar::agenda`.
    Agenda(calendar::Config, bool),
    /// Reads the network: `calendar::probe`.
    Probe { url: String, time_zone: Option<String> },
}

/// One read-only connection, opened again when the database changes.
static DB: Mutex<Option<(PathBuf, Connection)>> = Mutex::new(None);

fn with_db<T>(path: &Path, read: impl FnOnce(&Connection) -> Option<T>) -> Option<T> {
    let mut slot = DB.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if slot.as_ref().is_none_or(|(open, _)| open != path) {
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).ok()?;
        db.busy_timeout(std::time::Duration::from_secs(5)).ok()?;
        db.pragma_update(None, "query_only", true).ok()?;
        *slot = Some((path.to_path_buf(), db));
    }
    read(&slot.as_ref()?.1)
}

/// Synchronous: it waits on the database and the disk. `None` anywhere inside is
/// a request this cannot answer as Bun would.
pub fn answer(env: &Env, route: &Route, req: &Request<'_>, body: &[u8]) -> Answer {
    let write = req.method != "GET" && req.method != "HEAD";
    if env.fenced(write) {
        return Answer::Forward;
    }
    try_answer(env, route, req, body).unwrap_or(Answer::Forward)
}

fn ok(value: Value) -> Option<Answer> {
    Some(Answer::Reply(Reply::json(200, &value)))
}

fn try_answer(env: &Env, route: &Route, req: &Request<'_>, body: &[u8]) -> Option<Answer> {
    let db_path = env.db_path.as_path();
    let data = env.data_dir();
    let views_dir = data.join("views");
    let now = js::now_ms();
    match route {
        Route::VapidKey => ok(push::public_key(data)?),
        // Each person sees their own devices: who is asking is not known here.
        Route::PushDevices => Some(Answer::Forward),
        Route::Notifications => ok(with_db(db_path, |db| notifications::list(db, req.param("limit").as_deref(), req.param("before").as_deref()).ok())?),
        Route::ClientTrace => {
            if req.method != "POST" {
                return Some(Answer::Reply(Reply::error(405, "Method not allowed")));
            }
            let batch: Value = serde_json::from_slice(body).ok()?;
            let Some(lines) = client_trace::lines(&batch, req.client_id) else {
                return Some(Answer::Reply(Reply::error(400, "Expected { events: [{ at, event, fields }] }, 1 to 50 events")));
            };
            client_trace::write(&lines, now);
            Some(Answer::Reply(Reply { status: 204, json: None }))
        }
        Route::UiState => ok(with_db(db_path, |db| ui_state::all(db, &req.param("prefix").unwrap_or_default(), &env.home, now).ok())?),
        Route::UiStateKey(key) => ok(with_db(db_path, |db| ui_state::one(db, key, &env.home, now).ok())?),
        Route::SessionDefaults => ok(with_db(db_path, |db| settings::session_defaults(db).ok())?),
        Route::AppSettings => ok(with_db(db_path, |db| settings::app_settings(db).ok())?),
        Route::Agenda => Some(Answer::Agenda(with_db(db_path, |db| calendar::config(db).ok())?, req.param("force").as_deref() == Some("1"))),
        Route::Probe => {
            let body: Value = serde_json::from_slice(body).ok()?;
            match body.get("url").and_then(Value::as_str).filter(|u| !js::trim(u).is_empty()) {
                Some(url) => Some(Answer::Probe { url: url.to_string(), time_zone: with_db(db_path, |db| calendar::config(db).ok())?.time_zone }),
                None => Some(Answer::Reply(Reply::json(400, &json!({ "ok": false, "error": "expected a calendar feed URL" })))),
            }
        }
        Route::ConnectionRequests => ok(connections::pending_requests_front(data)?),
        Route::Connections => ok(connections::list_front(data)?),
        Route::PublishView(session) => {
            let body: Value = serde_json::from_slice(body).ok()?;
            let origin = req.origin()?;
            let topic = with_db(db_path, |db| {
                let found = crate::db::rows(db, "SELECT id FROM topics WHERE session_key = ? LIMIT 1", [session]).ok()?;
                Some(found.first().and_then(|r| r[0].as_str()).map(str::to_string))
            })?;
            let language = Language::of(req.param("lang").as_deref());
            let published = views::publish(&views_dir, &body, topic.as_deref(), &origin, language, now, None).ok()?;
            Some(Answer::Reply(Reply::json(published.status, &published.body)))
        }
        Route::Views => ok(views::list(&views_dir, req.param("limit").as_deref()).ok()?),
        Route::View(id) | Route::ViewApp(id) => {
            let Some(view) = views::read(&views_dir, id).ok()? else {
                return Some(Answer::Reply(Reply::error(404, "view not found")));
            };
            if matches!(route, Route::View(_)) {
                return ok(view.json());
            }
            let language = Language::of(req.param("lang").as_deref());
            ok(views::app_of(&view, &req.origin()?, language, None).ok()?)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_listed_methods_are_claimed() {
        assert_eq!(route("GET", "/api/ui-state/a%20b"), Some(Route::UiStateKey("a b".into())));
        for (method, path) in [("PUT", "/api/ui-state/a"), ("HEAD", "/api/views"), ("PUT", "/api/app-settings"), ("POST", "/api/notifications"), ("GET", "/api/ui-state/"), ("GET", "/api/views/a/b")] {
            assert_eq!(route(method, path), None, "{method} {path}");
        }
        assert_eq!(route("DELETE", "/api/client-trace"), Some(Route::ClientTrace));
    }
}
