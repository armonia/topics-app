//! The one place a server hooks this slice: the switch, and which request is
//! answered here. When `native/server-core` is in, its `Slice` trait is
//! implemented here and nowhere else.

use std::path::Path;

use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use crate::{buffer, dormant, environment, Host, Reply};

pub const ID: &str = "terminals";

/// Off by default. `TOPICS_RUST_TERMINALS=1|0` wins over the `rustTerminalsEnabled` setting.
pub fn switched_on(env: Option<&str>, settings_row: Option<&str>) -> bool {
    match env {
        Some("1") => true,
        Some("0") => false,
        _ => settings_row
            .and_then(|row| serde_json::from_str::<Value>(row).ok())
            .is_some_and(|settings| settings["rustTerminalsEnabled"] == true),
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Route<'a> {
    Dormant,
    Buffer(&'a str),
    Environment(&'a str),
}

/// The routes answered here. An id that needs percent decoding stays with Bun.
pub fn route(path: &str) -> Option<Route<'_>> {
    let plain = |id: &&str| !id.is_empty() && !id.contains('%');
    match path.split('/').collect::<Vec<_>>()[..] {
        ["", "api", "terminal", "sessions", "dormant"] => Some(Route::Dormant),
        ["", "api", "terminal", "sessions", id, "buffer"] => Some(id).filter(plain).map(Route::Buffer),
        ["", "api", "topics", id, "environment"] => Some(id).filter(plain).map(Route::Environment),
        _ => None,
    }
}

pub struct Request<'a> {
    pub route: Route<'a>,
    pub query: Option<&'a str>,
    pub authorization: Option<&'a str>,
    pub daemon_token: Option<&'a str>,
}

fn open(db: &Path) -> Option<Connection> {
    let connection = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).ok()?;
    connection.busy_timeout(std::time::Duration::from_secs(5)).ok()?;
    Some(connection)
}

/// Blocking (SQLite, files, the bridge). `None`: forward the request to Bun.
pub fn handle(host: &Host, db_path: &Path, request: &Request) -> Option<Reply> {
    let db = open(db_path)?;
    let settings: Option<String> = db.query_row("SELECT value FROM ui_state WHERE key = 'settings'", [], |row| row.get(0)).ok();
    if !switched_on(host.var("TOPICS_RUST_TERMINALS").as_deref(), settings.as_deref()) {
        return None;
    }
    match request.route {
        Route::Dormant if !buffer::bridge_disabled(host) => {
            let cwd = url::form_urlencoded::parse(request.query.unwrap_or("").as_bytes()).find(|(key, _)| key == "cwd").map(|(_, v)| v);
            dormant::list(&db, cwd.as_deref())
        }
        Route::Buffer(id) if !buffer::bridge_disabled(host) => {
            let home = host.var("TOPICS_HOME").map(Into::into).or_else(|| host.var("HOME").map(|h| Path::new(&h).join(".topics")));
            let state: std::path::PathBuf = home?.join("daemon-state.json");
            // A refusal is Bun's to say: only a token seen to match is answered here.
            if !buffer::daemon_token_matches(&state, request.authorization, request.daemon_token) {
                return None;
            }
            buffer::read(&buffer::socket_path(host)?, id)
        }
        Route::Environment(id) => environment::of_topic(&db, host, id),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_switch_is_off_until_asked() {
        assert!(!switched_on(None, None));
        assert!(!switched_on(None, Some("not json")));
        assert!(switched_on(None, Some(r#"{"rustTerminalsEnabled":true}"#)));
        assert!(!switched_on(Some("0"), Some(r#"{"rustTerminalsEnabled":true}"#)));
        assert!(switched_on(Some("1"), None));
    }

    #[test]
    fn three_routes_and_nothing_else() {
        assert_eq!(route("/api/terminal/sessions/dormant"), Some(Route::Dormant));
        assert_eq!(route("/api/terminal/sessions/x/buffer"), Some(Route::Buffer("x")));
        assert_eq!(route("/api/topics/x/environment"), Some(Route::Environment("x")));
        for other in ["/api/terminal/sessions", "/api/terminal/sessions/x/screen", "/api/terminal/sessions/a%2Fb/buffer", "/api/topics//environment"] {
            assert_eq!(route(other), None, "{other}");
        }
    }
}
