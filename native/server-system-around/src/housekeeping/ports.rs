//! What area `housekeeping` needs from parts owned by other cards.

use serde_json::Value;

/// The git watcher and status cache, the protected-data rule and the socket hub
/// that the project file watcher talks to (`file-watcher.ts`).
pub trait ProjectWatchHost: Send + Sync {
    /// `reachesProtectedAppData`: a recursive watch there would cover other apps' data.
    fn reaches_protected_app_data(&self, path: &str) -> bool;
    /// `invalidateGitCache`: returns the new generation.
    fn invalidate_git_cache(&self, path: &str) -> u64;
    /// Does git ignore every one of these paths? Then no status can have moved.
    fn git_ignores(&self, _path: &str, _changed: &[std::path::PathBuf]) -> bool {
        false
    }
    /// `setGitStatusFileWatcher`.
    fn set_git_status_watcher(&self, path: &str, active: bool);
    /// `refreshGitStatus`.
    fn refresh_git_status(&self, path: &str, generation: u64);
    fn broadcast(&self, frame: Value);
}

/// A host known only at run time, so the watchers can be asked for by type.
impl<T: ProjectWatchHost + ?Sized> ProjectWatchHost for std::sync::Arc<T> {
    fn reaches_protected_app_data(&self, path: &str) -> bool {
        (**self).reaches_protected_app_data(path)
    }
    fn invalidate_git_cache(&self, path: &str) -> u64 {
        (**self).invalidate_git_cache(path)
    }
    fn git_ignores(&self, path: &str, changed: &[std::path::PathBuf]) -> bool {
        (**self).git_ignores(path, changed)
    }
    fn set_git_status_watcher(&self, path: &str, active: bool) {
        (**self).set_git_status_watcher(path, active)
    }
    fn refresh_git_status(&self, path: &str, generation: u64) {
        (**self).refresh_git_status(path, generation)
    }
    fn broadcast(&self, frame: Value) {
        (**self).broadcast(frame)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct UiStateRow {
    pub key: String,
    pub value: String,
    pub payload_version: Option<i64>,
    pub server_seq: Option<i64>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct KeyRename {
    pub from: String,
    pub to: String,
}

/// The owner of the `ui_state` table and of the pane store's canonical form
/// (`routes/ui-state.ts`, `lib/canonical-pane-state.ts`).
pub trait PaneStore {
    /// `canonicalPaneSnapshot`: the rewritten snapshot and the raw/canonical pairs.
    fn canonical_snapshot(&self, snapshot: &Value, now: i64) -> (Value, Vec<(String, String)>);
    /// `projectPanesKeyRenames`.
    fn key_renames(&self, pairs: &[(String, String)]) -> Vec<KeyRename>;
    fn pane_store(&self) -> Option<String>;
    /// In ONE immediate transaction: write the pane store with `payload_version`
    /// 2 and the next `server_seq`, then for each rename whose source exists,
    /// drop it when the target exists, else move it.
    fn rewrite(&self, value: String, renames: &[KeyRename]) -> Result<(Vec<KeyRename>, Vec<String>), String>;
}

/// The git side of the manifest reorder (`task-automerge.ts`).
pub use super::manifest_order::{ManifestRepo, Ran};
