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
pub async fn topic_workspace(db: &Db, home: Option<String>, session_key: &str) -> Option<String> {
    let key = session_key.to_string();
    db.read(move |c| {
        let row = c
            .query_row(
                "SELECT t.project_path, w.abs_path, w.status FROM topics t \
                 LEFT JOIN worktrees w ON w.id = t.worktree_id WHERE t.session_key = ?1 LIMIT 1",
                [&key],
                |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?)),
            )
            .optional()?;
        let Some((project, tree, status)) = row else { return Ok(None) };
        if let Some(tree) = tree.filter(|t| status.as_deref() == Some("ready") && Path::new(t).exists()) {
            return Ok(Some(tree));
        }
        let mut path = project.unwrap_or_default();
        if path.is_empty() {
            return Ok(None);
        }
        if path.starts_with('~') {
            let Some(home) = home.filter(|h| !h.is_empty()) else { return Ok(None) };
            path.replace_range(..1, &home);
        }
        Ok(Path::new(&path).exists().then_some(path))
    })
    .await
    .ok()
    .flatten()
}
