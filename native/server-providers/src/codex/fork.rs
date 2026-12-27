//! `codex/fork.ts`: where a fork of a Codex chat starts, the size of the
//! parent's rollout at the click.

use std::path::Path;

use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{Db, DbError};

use super::ports::CodexHost;
use super::session::rollout_path;

pub(super) fn rollout_size(root: &Path, thread_id: &str) -> Option<u64> {
    std::fs::metadata(rollout_path(root, thread_id)?).ok().map(|m| m.len())
}

pub async fn thread_id(db: &Db, session_key: &str) -> Result<Option<String>, DbError> {
    let session_key = session_key.to_string();
    db.read(move |c| c.query_row("SELECT codex_thread_id FROM codex_sessions WHERE session_key = ?", [session_key], |r| r.get::<_, Option<String>>(0)).optional())
        .await
        .map(Option::flatten)
}

/// The thread and its rollout's size now, as `(ref, at)`.
pub async fn fork_point(db: &Db, root: &Path, session_key: &str) -> Result<Option<(String, String)>, DbError> {
    Ok(thread_id(db, session_key).await?.and_then(|id| {
        let size = rollout_size(root, &id)?;
        Some((id, size.to_string()))
    }))
}

/// A branch's pending fork.
#[derive(Debug, Clone)]
pub struct PendingFork {
    pub parent_thread_id: String,
    pub parent_rollout_exists: bool,
    pub parent_unchanged: bool,
}

pub fn fork_of(host: &dyn CodexHost, root: &Path, session_key: &str) -> Option<PendingFork> {
    let origin = host.fork_origin(session_key).filter(|o| o.runtime == "codex-cli")?;
    let parent = origin.parent_ref.filter(|r| !r.is_empty())?;
    let size = rollout_size(root, &parent);
    Some(PendingFork { parent_rollout_exists: size.is_some(), parent_unchanged: size.is_some_and(|s| Some(s.to_string()) == origin.parent_at), parent_thread_id: parent })
}
