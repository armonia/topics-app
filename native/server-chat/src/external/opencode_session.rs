//! `server/lib/opencode-session.ts`: the id and title of an opencode session,
//! read from opencode's own database. Read-only and best effort.

use std::path::{Path, PathBuf};

use topics_server_core::rusqlite::{self, params, Connection, OpenFlags, OptionalExtension};

use super::util::js_trim;

/// `($XDG_DATA_HOME || <home>/.local/share)/opencode/opencode.db`.
pub fn opencode_db_path(xdg_data_home: Option<&str>, home: &Path) -> PathBuf {
    xdg_data_home
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local").join("share"))
        .join("opencode")
        .join("opencode.db")
}

fn with_db<T>(path: &Path, query: impl FnOnce(&Connection) -> rusqlite::Result<Option<T>>) -> Option<T> {
    if !path.exists() {
        return None;
    }
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).ok()?;
    query(&db).ok().flatten()
}

/// The newest top-level session of `cwd` created after the pane spawned.
pub fn discover_opencode_session_id(db_path: &Path, cwd: &str, since_ms: f64, skew_ms: Option<f64>) -> Option<String> {
    with_db(db_path, |db| {
        db.query_row(
            "SELECT id FROM session WHERE directory = ? AND time_created >= ? AND parent_id IS NULL ORDER BY time_created DESC LIMIT 1",
            params![cwd, since_ms - skew_ms.unwrap_or(5000.0)],
            |r| r.get::<_, String>(0),
        )
        .optional()
    })
}

/// The title opencode computed, `None` while it is still the placeholder.
pub fn derive_opencode_session_title(db_path: &Path, id: &str) -> Option<String> {
    if id.is_empty() {
        return None;
    }
    with_db(db_path, |db| {
        let title = db.query_row("SELECT title FROM session WHERE id = ?", [id], |r| r.get::<_, Option<String>>(0)).optional()?;
        Ok(title.flatten().filter(|t| !js_trim(t).is_empty() && !t.starts_with("New session")).map(|t| js_trim(&t).to_string()))
    })
}
