//! `server/mail/waits/wake-batch.ts`: the wakes a chat is owed leave as one
//! message. A busy chat lets its ended waits queue (files and processes, pull
//! requests, mails): whichever is delivered first takes every other one with it.
//! The key of the message names them all (`mail-wait:<id>,<id>`), so the row in
//! the chat is still the proof that each arrived.

use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

const OWNED: [(&str, &str); 3] = [
    ("local_waits", "session_key = ?1"),
    ("pr_waits", "session_key = ?1"),
    ("mail_waits", "owner_kind = 'chat' AND owner_id = ?1"),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WakeBatch {
    pub ids: Vec<String>,
    pub text: String,
}

/// Is the wake of this wait already a row of the chat, alone or with others?
pub fn wake_stored(db: &Connection, session_key: &str, wait_id: &str) -> rusqlite::Result<bool> {
    let sql = "SELECT 1 FROM messages WHERE session_key = ?1 AND client_message_id >= 'mail-wait:' AND client_message_id < 'mail-wait;'
                 AND instr(',' || substr(client_message_id, 11) || ',', ',' || ?2 || ',') > 0 LIMIT 1";
    Ok(db.query_row(sql, [session_key, wait_id], |_| Ok(())).optional()?.is_some())
}

/// A database may hold only the tables of the waits it uses.
fn wait_tables(db: &Connection) -> rusqlite::Result<Vec<(&'static str, &'static str)>> {
    let mut known = Vec::new();
    for table in OWNED {
        if db.query_row("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [table.0], |_| Ok(())).optional()?.is_some() {
            known.push(table);
        }
    }
    Ok(known)
}

pub fn mark_wakes_delivered(db: &Connection, ids: &[String]) -> rusqlite::Result<()> {
    for (table, _) in wait_tables(db)? {
        for id in ids {
            db.execute(&format!("UPDATE {table} SET wake_state = 'delivered' WHERE id = ? AND wake_state = 'pending'"), [id])?;
        }
    }
    Ok(())
}

/// What to send for the wake `id`: it and every other the chat is owed. `None`
/// when there is nothing left to send (it left with an earlier message, or was
/// withdrawn). An id that is no wait (a rule action) goes alone, with `text`.
pub fn wake_batch(db: &Connection, session_key: &str, id: &str, text: &str) -> rusqlite::Result<Option<WakeBatch>> {
    let tables = wait_tables(db)?;
    let mut state: Option<String> = None;
    for (table, mine) in &tables {
        let sql = format!("SELECT wake_state FROM {table} WHERE {mine} AND id = ?2");
        state = state.or(db.query_row(&sql, params![session_key, id], |r| r.get(0)).optional()?);
    }
    match state.as_deref() {
        None => return Ok(Some(WakeBatch { ids: vec![id.to_string()], text: text.to_string() })),
        Some("pending") => {}
        Some(_) => return Ok(None),
    }
    // (created_at, id, wake_text)
    let mut owed: Vec<(String, String, String)> = Vec::new();
    for (table, mine) in &tables {
        let sql = format!("SELECT created_at, id, COALESCE(wake_text, '') FROM {table} WHERE {mine} AND wake_state = 'pending'");
        let mut query = db.prepare(&sql)?;
        for row in query.query_map([session_key], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))? {
            owed.push(row?);
        }
    }
    let (mut stored, mut going) = (Vec::new(), Vec::new());
    for wake in owed {
        match wake_stored(db, session_key, &wake.1)? {
            true => stored.push(wake.1),
            false => going.push(wake),
        }
    }
    mark_wakes_delivered(db, &stored)?;
    if stored.iter().any(|s| s == id) {
        return Ok(None);
    }
    going.sort();
    let texts: Vec<&str> = going.iter().map(|w| w.2.as_str()).collect();
    let text = match texts.as_slice() {
        [only] => (*only).to_string(),
        _ => format!(
            "{} waits of this chat ended while their messages were queued. All of them are here, none will follow on its own.\n\n{}",
            texts.len(),
            texts.join("\n\n")
        ),
    };
    Ok(Some(WakeBatch { ids: going.into_iter().map(|w| w.1).collect(), text }))
}
