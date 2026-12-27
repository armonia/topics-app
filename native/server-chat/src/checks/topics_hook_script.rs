//! `server/lib/topics-hook-script.ts`: where the hook scripts live and how they
//! get there. The scripts are embedded from their source in the repository.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::topics_hooks::{merge_hooks, topics_hooks_settings, topics_worktree_hooks_settings};
use crate::ports::HookScriptHost;

pub const POST_HOOK_SCRIPT: &str = include_str!("../../../../scripts/claude-hooks/post-hook.sh");
pub const WORKTREE_HOOK_SCRIPT: &str = include_str!("../../../../scripts/claude-hooks/worktree-hook.sh");

fn hooks_file(home: &Path, name: &str) -> PathBuf {
    home.join("claude-hooks").join(name)
}

pub fn hook_script_path(home: &Path) -> PathBuf {
    hooks_file(home, "post-hook.sh")
}

pub fn worktree_hook_path(home: &Path) -> PathBuf {
    hooks_file(home, "worktree-hook.sh")
}

pub fn delegation_hook_path(home: &Path) -> PathBuf {
    hooks_file(home, "delegation-nudge.sh")
}

/// The worktree hook a launched session gets, or `None` when switched off.
pub fn session_worktree_hook_path(home: &Path, host: &dyn HookScriptHost) -> Option<PathBuf> {
    (host.claude_worktree_hooks() != "off").then(|| worktree_hook_path(home))
}

/// `server/lib/topics-secret-path.ts`: the folder Topics keeps for itself, in the
/// words of the Claude CLI, whose Read, Grep and Glob then skip it in every mode.
pub const TOPICS_SECRET_CLI_RULE: &str = "Read(//**/.topics-secrets/**)";

/// The one `--settings` object of a Claude terminal pane.
pub fn claude_pane_settings(home: &Path, host: &dyn HookScriptHost) -> Value {
    let base = topics_hooks_settings(&hook_script_path(home).to_string_lossy());
    let worktree = session_worktree_hook_path(home, host).map(|p| topics_worktree_hooks_settings(&p.to_string_lossy()));
    json!({
        "hooks": merge_hooks(base.get("hooks"), worktree.as_ref().and_then(|w| w.get("hooks"))),
        "permissions": { "deny": [TOPICS_SECRET_CLI_RULE] },
    })
}

fn is_current(path: &Path, content: &str) -> bool {
    let Ok(text) = std::fs::read(path) else { return false };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if !std::fs::metadata(path).is_ok_and(|m| m.permissions().mode() & 0o777 == 0o755) {
            return false;
        }
    }
    String::from_utf8_lossy(&text) == content
}

/// Writes `content` at `path`, mode 0755, only when text or mode differ. `true`
/// when it wrote. The write is atomic: live sessions run this file.
pub fn write_hook_script(path: &Path, content: &str, host: &dyn HookScriptHost) -> Result<bool, String> {
    if is_current(path, content) {
        return Ok(false);
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    host.write_file_atomic(path, content, 0o755)?;
    Ok(true)
}
