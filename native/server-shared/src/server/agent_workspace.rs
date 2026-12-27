//! `server/lib/agent-workspace.ts`: the folder a session's agent works in.
//! Reads `topics` and `worktrees`; writes nothing.

use std::path::Path;

use topics_server_core::rusqlite::{Connection, OptionalExtension};

use crate::api::{env_value, Env};

/// A ready worktree, else the topic's project folder, else `None`. Any failure
/// is `None`.
pub fn get_topic_workspace_for_session(db: &Connection, session_key: &str, env: &Env) -> Option<String> {
    let (project, worktree, status): (Option<String>, Option<String>, Option<String>) = db
        .query_row(
            "SELECT t.project_path AS projectPath, w.abs_path AS wtAbs, w.status AS wtStatus
             FROM topics t LEFT JOIN worktrees w ON w.id = t.worktree_id
             WHERE t.session_key = ? LIMIT 1",
            [session_key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .ok()??;
    if let Some(worktree) = worktree.filter(|w| !w.is_empty()) {
        if status.as_deref() == Some("ready") && Path::new(&worktree).exists() {
            return Some(worktree);
        }
    }
    let mut path = project.filter(|p| !p.is_empty())?;
    // As Bun: any leading `~` is replaced, so `~name/x` lands under this home.
    if let Some(rest) = path.strip_prefix('~') {
        path = format!("{}{rest}", env_value(env, "HOME")?);
    }
    Path::new(&path).exists().then_some(path)
}

/// Never empty: the workspace, else `configured` (`CLAUDE_CODE_WORKSPACE`),
/// else the home, else `/tmp`.
pub fn agent_workspace_for_session(db: &Connection, session_key: &str, configured: Option<&str>, env: &Env) -> String {
    get_topic_workspace_for_session(db, session_key, env)
        .or_else(|| configured.filter(|c| !c.is_empty()).map(str::to_string))
        .or_else(|| env_value(env, "HOME").map(str::to_string))
        .unwrap_or_else(|| "/tmp".into())
}
