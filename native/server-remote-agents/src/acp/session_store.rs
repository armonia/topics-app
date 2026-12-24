//! Which conversation of the agent stands behind a chat (`acp/session-store.ts`).
//! The working folder is part of its identity: ACP fixes it at `session/new`.

use topics_server_core::rusqlite::{params, OptionalExtension};
use topics_server_core::{js, Db};

/// `(provider_session_id, cwd)`. A missing table is no memory, not a fault.
pub async fn read(db: &Db, provider: &str, session_key: &str) -> Option<(String, Option<String>)> {
    let (provider, key) = (provider.to_string(), session_key.to_string());
    db.read(move |c| {
        c.query_row(
            "SELECT provider_session_id, cwd FROM provider_sessions WHERE provider = ?1 AND session_key = ?2 LIMIT 1",
            params![provider, key],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
        )
        .optional()
    })
    .await
    .ok()
    .flatten()
}

pub async fn write(db: &Db, provider: &str, session_key: &str, id: &str, cwd: &str) -> Result<(), String> {
    let (provider, key, id, cwd) = (provider.to_string(), session_key.to_string(), id.to_string(), cwd.to_string());
    let now = js::iso_time(js::now_ms());
    db.write(move |c| {
        c.execute(
            "INSERT INTO provider_sessions (provider, session_key, provider_session_id, cwd, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?5) ON CONFLICT(provider, session_key) DO UPDATE SET \
             provider_session_id = excluded.provider_session_id, cwd = excluded.cwd, updated_at = excluded.updated_at",
            params![provider, key, id, cwd, now],
        )
    })
    .await
    .map(|_| ())
    .map_err(|e| e.to_string())
}

pub async fn forget(db: &Db, provider: &str, session_key: &str) {
    let (provider, key) = (provider.to_string(), session_key.to_string());
    let _ = db.write(move |c| c.execute("DELETE FROM provider_sessions WHERE provider = ?1 AND session_key = ?2", params![provider, key])).await;
}

/// The reasoning effort chosen for this chat's topic, if any.
pub async fn topic_effort(db: &Db, session_key: &str) -> Option<String> {
    let key = session_key.to_string();
    db.read(move |c| c.query_row("SELECT effort FROM topics WHERE session_key = ?1 LIMIT 1", [key], |r| r.get::<_, Option<String>>(0)).optional())
        .await
        .ok()
        .flatten()
        .flatten()
        .map(|e| e.trim().to_string())
        .filter(|e| !e.is_empty())
}
