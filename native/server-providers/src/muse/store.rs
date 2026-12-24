//! `muse_sessions`, the table this group alone writes, and the two columns of
//! `topics` a turn reads. Every failure is best-effort: the next turn starts
//! fresh, the current one goes on.

use async_trait::async_trait;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::Db;

/// The tables a slice using [`SqliteStore`] must own.
pub const OWNED_TABLES: &[&str] = &["muse_sessions"];

#[async_trait]
pub trait MuseStore: Send + Sync {
    async fn session_id(&self, session_key: &str) -> Option<String>;
    async fn save_session_id(&self, session_key: &str, session_id: &str);
    async fn forget_session_id(&self, session_key: &str);
    /// `topics.effort`.
    async fn topic_effort(&self, session_key: &str) -> Option<String>;
    /// `topics.mcp_policy`; `Err` when it cannot be read, and then no bridge is mounted.
    async fn mcp_policy(&self, session_key: &str) -> Result<Option<String>, String>;
}

pub struct SqliteStore(pub Db);

impl SqliteStore {
    async fn column(&self, sql: &'static str, session_key: &str) -> Result<Option<String>, String> {
        let key = session_key.to_string();
        self.0
            .read(move |db| db.query_row(sql, [key], |row| row.get::<_, Option<String>>(0)).optional())
            .await
            .map(Option::flatten)
            .map_err(|e| e.to_string())
    }
}

#[async_trait]
impl MuseStore for SqliteStore {
    async fn session_id(&self, session_key: &str) -> Option<String> {
        self.column("SELECT muse_session_id FROM muse_sessions WHERE session_key = ?", session_key).await.ok().flatten()
    }

    async fn save_session_id(&self, session_key: &str, session_id: &str) {
        let (key, id) = (session_key.to_string(), session_id.to_string());
        let now = topics_server_core::js::iso_time(topics_server_core::js::now_ms());
        let _ = self
            .0
            .write(move |db| {
                db.execute(
                    "INSERT INTO muse_sessions (session_key, muse_session_id, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?3)
                     ON CONFLICT(session_key) DO UPDATE SET muse_session_id = excluded.muse_session_id, updated_at = excluded.updated_at",
                    [key, id, now],
                )
            })
            .await;
    }

    async fn forget_session_id(&self, session_key: &str) {
        let key = session_key.to_string();
        let _ = self.0.write(move |db| db.execute("DELETE FROM muse_sessions WHERE session_key = ?", [key])).await;
    }

    async fn topic_effort(&self, session_key: &str) -> Option<String> {
        self.column("SELECT effort FROM topics WHERE session_key = ? LIMIT 1", session_key).await.ok().flatten()
    }

    async fn mcp_policy(&self, session_key: &str) -> Result<Option<String>, String> {
        self.column("SELECT mcp_policy FROM topics WHERE session_key = ? LIMIT 1", session_key).await
    }
}
