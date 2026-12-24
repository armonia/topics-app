//! `production-isolation.ts`: a chat bound to the production checkout works in
//! a detached checkout of its own, one per session, never in production.

use std::collections::HashMap;
use std::path::Path;

use super::js;
use crate::ports::ChatCheckouts;

/// A checkout quiet for this long may be taken over by a new chat.
pub const NATIVE_CHAT_ADOPT_IDLE_MS: i64 = 30 * 60_000;
/// Checkouts judged per new chat at most: each walks the tree and runs git.
const ADOPT_MAX_JUDGED: u32 = 6;

fn same(a: &str, b: &str) -> bool {
    matches!((js::realpath(a), js::realpath(b)), (Some(x), Some(y)) if x == y)
}

fn has_git(path: &str) -> bool {
    Path::new(path).join(".git").exists()
}

/// Moves an idle, clean checkout of another chat to `path` and puts it at main.
async fn adopt_idle_checkout(path: &str, production_root: &str, ports: &dyn ChatCheckouts, now: i64) -> bool {
    let parent = js::join(&[path, ".."]);
    let Ok(entries) = std::fs::read_dir(&parent) else { return false };
    let mut names: Vec<String> = entries.filter_map(|e| e.ok().map(|e| e.file_name().to_string_lossy().into_owned())).collect();
    names.sort();
    let own = path.rsplit('/').next();
    let since = now - NATIVE_CHAT_ADOPT_IDLE_MS;
    let mut refreshed: HashMap<String, bool> = HashMap::new();
    let mut judged = 0;
    for name in &names {
        if Some(name.as_str()) == own || judged >= ADOPT_MAX_JUDGED {
            continue;
        }
        let from = js::join(&[&parent, name]);
        if !has_git(&from) {
            continue;
        }
        if ports.is_live(name) || ports.last_claim(name) > since {
            continue;
        }
        let Some(repo) = ports.worktree_repo_of(&from).filter(|r| same(r, production_root)) else { continue };
        judged += 1;
        if ports.reason_to_keep(&from, since, &repo, &mut refreshed).await.is_some() {
            continue;
        }
        // Judging took seconds: decide again under the candidate's lock.
        let _lock = ports.lock(name).await;
        if ports.is_live(name) || ports.last_claim(name) > since {
            continue;
        }
        if ports.git(&repo, &["worktree", "move", &from, path]).await.0 != 0 {
            continue;
        }
        for reference in ["origin/main", "main"] {
            if ports.git(path, &["checkout", "-q", "--detach", reference]).await.0 == 0 {
                return true;
            }
        }
        // Could not be put at main: give the folder back untouched.
        ports.git(&repo, &["worktree", "move", path, &from]).await;
    }
    false
}

/// Where a session bound to the production checkout works; `None` elsewhere.
pub fn isolated_path_for(workspace: Option<&str>, session_key: &str, production_root: Option<&str>, root: Option<&str>, ports: &dyn ChatCheckouts) -> Option<String> {
    let workspace = workspace.filter(|w| !w.is_empty())?;
    let production = production_root.filter(|p| !p.is_empty())?;
    if !same(workspace, production) {
        return None;
    }
    Some(js::join(&[&ports.ensure_scratch_dir("native-chat", root), &ports.scratch_id(session_key)]))
}

/// The folder a native session works in: its own checkout when bound to
/// production, even before it exists, else `bound`.
pub fn session_workspace(bound: Option<&str>, session_key: &str, production_root: Option<&str>, root: Option<&str>, ports: &dyn ChatCheckouts) -> Option<String> {
    isolated_path_for(bound, session_key, production_root, root, ports).or_else(|| bound.map(str::to_string))
}

/// As `session_workspace`, with the checkout made if missing. An error rather
/// than a turn in production.
pub async fn ensure_isolated_workspace(
    workspace: Option<&str>,
    session_key: &str,
    production_root: Option<&str>,
    root: Option<&str>,
    ports: &dyn ChatCheckouts,
) -> Result<Option<String>, String> {
    let (Some(path), Some(production)) = (isolated_path_for(workspace, session_key, production_root, root, ports), production_root) else {
        return Ok(workspace.map(str::to_string));
    };
    // Under the sweep's lock: a removal in progress finishes first; the claim
    // tells a sweep already judging this checkout to leave it.
    let id = ports.scratch_id(session_key);
    let _lock = ports.lock(&id).await;
    ports.claim(&id);
    if has_git(&path) {
        return Ok(Some(path));
    }
    if adopt_idle_checkout(&path, production, ports, topics_server_core::js::now_ms()).await {
        return Ok(Some(path));
    }
    let mut result = ports.git(production, &["worktree", "add", "--detach", &path, "origin/main"]).await;
    if result.0 != 0 {
        result = ports.git(production, &["worktree", "add", "--detach", &path, "main"]).await;
    }
    if result.0 != 0 {
        return Err(format!(
            "This chat's project is the checkout the Topics server runs from, and its own checkout could not be made at {path}: {}",
            js::trim(&result.1)
        ));
    }
    Ok(Some(path))
}
