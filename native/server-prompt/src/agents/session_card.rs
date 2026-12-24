//! `server/memory/session-card.ts`: the card a session runs, if any (CTX-MEM-02).

use topics_server_core::rusqlite::{Connection, OptionalExtension};

pub fn card_id_for_session(conn: &Connection, session_key: &str) -> Option<String> {
    if session_key.is_empty() {
        return None;
    }
    let one = |sql: &str, arg: &str| {
        conn.query_row(sql, [arg], |r| r.get::<_, Option<String>>(0)).optional().map(|row| row.flatten().filter(|v| !v.is_empty()))
    };
    let topic = one("SELECT id FROM topics WHERE session_key = ? LIMIT 1", session_key).ok()??;
    if let Some(direct) = one("SELECT id FROM tasks WHERE assigned_topic_id = ? LIMIT 1", &topic).ok()? {
        return Some(direct);
    }
    one("SELECT task_id FROM task_attempts WHERE topic_id = ? LIMIT 1", &topic).ok()?
}
