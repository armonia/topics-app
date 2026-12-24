//! Small things both engines use.

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::Db;

pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// `crypto.randomUUID()`.
pub fn uuid() -> String {
    let mut b = [0u8; 16];
    // The system generator failing leaves an id of zeros plus the clock: unique enough for a message id.
    if getrandom::fill(&mut b).is_err() {
        b[..8].copy_from_slice(&(topics_server_core::js::now_ms() as u64).to_be_bytes());
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

/// `getTopicWorkspaceForSession`: a ready worktree, else the project checkout.
/// Blocking: for code already off the async threads.
pub fn topic_workspace_blocking(db: &Db, home: Option<&str>, session_key: &str) -> Option<String> {
    let (project, tree, status) = db
        .read_blocking(|c| {
            c.query_row(
                "SELECT t.project_path, w.abs_path, w.status FROM topics t \
                 LEFT JOIN worktrees w ON w.id = t.worktree_id WHERE t.session_key = ?1 LIMIT 1",
                [session_key],
                |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?)),
            )
            .optional()
        })
        .ok()
        .flatten()?;
    if let Some(tree) = tree.filter(|t| status.as_deref() == Some("ready") && Path::new(t).exists()) {
        return Some(tree);
    }
    let mut path = project.unwrap_or_default();
    if path.is_empty() {
        return None;
    }
    if path.starts_with('~') {
        path.replace_range(..1, home.filter(|h| !h.is_empty())?);
    }
    Path::new(&path).exists().then_some(path)
}

pub async fn topic_workspace(db: Db, home: Option<String>, session_key: String) -> Option<String> {
    tokio::task::spawn_blocking(move || topic_workspace_blocking(&db, home.as_deref(), &session_key)).await.ok().flatten()
}
