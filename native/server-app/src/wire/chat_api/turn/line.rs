//! `waiting_messages`: the line of `server-chat-api`, on disk.

use std::sync::Weak;

use serde_json::Value;
use topics_server_chat_api::intake::{Waiting, WaitingStore};
use topics_server_core::rusqlite::{self, params};

use crate::App;

/// Reaches the database through the server, which it must not keep alive.
pub(super) struct DbLine(pub(super) Weak<App>);

impl std::fmt::Debug for DbLine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("DbLine")
    }
}

impl DbLine {
    fn write(&self, what: &str, change: impl FnOnce(&rusqlite::Connection) -> rusqlite::Result<usize>) -> Result<(), String> {
        let Some(app) = self.0.upgrade() else { return Err("the server is closing".to_string()) };
        app.ctx.db.write_blocking(change).map(drop).map_err(|error| {
            eprintln!("[chat] waiting line, {what}: {error}");
            error.to_string()
        })
    }
}

impl WaitingStore for DbLine {
    fn save(&self, session_key: &str, w: &Waiting) -> Result<(), String> {
        let author = w.author.as_ref().map(Value::to_string);
        self.write("save", |db| {
            db.execute(
                "INSERT INTO waiting_messages (session_key, message_key, id, text, author, sender, body, row_id, wire, stopped) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                 ON CONFLICT(session_key, message_key) DO UPDATE SET row_id = COALESCE(excluded.row_id, row_id), id = excluded.id, wire = excluded.wire, stopped = excluded.stopped",
                params![session_key, w.key, w.id, w.text, author, w.sender.to_string(), w.body.to_string(), w.row, w.wire.as_ref().map(Value::to_string), w.stopped],
            )
        })
    }

    fn delete(&self, session_key: &str, key: &str) {
        // A copy left behind is sent again and found already stored.
        let _ = self.write("delete", |db| db.execute("DELETE FROM waiting_messages WHERE session_key = ?1 AND message_key = ?2", [session_key, key]));
    }

    fn hand_back(&self, session_key: &str, key: &str, id: &str) {
        let _ = self.write("hand back", |db| {
            db.execute("DELETE FROM handed_back_messages WHERE at < datetime('now', '-30 days')", [])?;
            db.execute("INSERT OR REPLACE INTO handed_back_messages (session_key, message_key, id) VALUES (?1, ?2, ?3)", [session_key, key, id])
        });
    }

    fn forget_handed_back(&self, session_key: &str, key: &str) {
        let _ = self.write("forget", |db| db.execute("DELETE FROM handed_back_messages WHERE session_key = ?1 AND message_key = ?2", [session_key, key]));
    }

    fn was_handed_back(&self, session_key: &str, id_or_key: &str) -> bool {
        let Some(app) = self.0.upgrade() else { return false };
        app.ctx.db.read_blocking(|db| {
            db.query_row("SELECT EXISTS(SELECT 1 FROM handed_back_messages WHERE session_key = ?1 AND (id = ?2 OR message_key = ?2))", [session_key, id_or_key], |r| r.get(0))
        }).unwrap_or(false)
    }
}

/// Every message still in line, by chat, in the order their rows stand, the
/// ones without a row last and in order of arrival.
pub(super) fn stored(app: &App) -> Vec<(String, Waiting)> {
    let read = app.ctx.db.read_blocking(|db| {
        db.prepare(
            "SELECT w.session_key, w.message_key, w.id, w.text, w.author, w.sender, w.body, w.row_id, w.wire, w.stopped FROM waiting_messages w
             LEFT JOIN messages m ON m.id = w.row_id ORDER BY w.session_key, m.sort_order IS NULL, m.sort_order, w.rowid",
        )?
        .query_map([], |r| {
            let json = |text: Option<String>| text.and_then(|t| serde_json::from_str::<Value>(&t).ok());
            let waiting = Waiting {
                key: r.get(1)?,
                id: r.get(2)?,
                text: r.get(3)?,
                author: json(r.get(4)?),
                sender: json(r.get(5)?).unwrap_or_default(),
                body: json(r.get(6)?).unwrap_or_default(),
                row: r.get(7)?,
                wire: json(r.get(8)?),
                stopped: r.get(9)?,
                ..Waiting::default()
            };
            Ok((r.get::<_, String>(0)?, waiting))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()
    });
    read.unwrap_or_else(|error| {
        eprintln!("[chat] the waiting line cannot be read: {error}");
        Vec::new()
    })
}
