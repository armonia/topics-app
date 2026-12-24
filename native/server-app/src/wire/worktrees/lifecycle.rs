//! `LifecyclePorts` of the manager over this server.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_attention::api::AttentionStore;
use topics_server_core::js;
use topics_server_shared::services::lifecycle_hooks::LifecycleHooks;
use topics_server_shared::services::project_path_resolver as resolver;
use topics_server_worktrees::api::{self as wt, GcRunner, Worktree};
use topics_server_worktrees::ports::{OwnIgnored, BaseRef, Dirt, KnownProject, LifecyclePorts, OwnedScript};

use super::host::{install_command, kill_tree, Branches, Neighbours};

pub struct Lifecycle(pub Arc<Neighbours>);

impl Lifecycle {
    fn collector(&self) -> Option<Arc<GcRunner>> {
        self.0.find::<GcRunner>()
    }
}

impl LifecyclePorts for Lifecycle {
    fn project(&self, id: &str) -> Option<KnownProject> {
        self.0.project(id)
    }
    fn projects(&self) -> Vec<KnownProject> {
        self.0.projects()
    }
    fn canonical_project(&self, path: &Path, row_project: &dyn Fn(&str) -> Option<String>) -> Option<KnownProject> {
        let projects = self.0.projects();
        let rows: Vec<resolver::CanonicalProjectRow> = projects
            .iter()
            .map(|p| resolver::CanonicalProjectRow { id: p.id.clone(), path: p.path.clone(), slug: Some(p.slug.clone()), parent_id: None })
            .collect();
        let root = self.0.root().to_string_lossy().into_owned();
        let deps = resolver::CanonicalProjectDeps { git_facts: None, worktree_owner: Some(&row_project), worktree_root: Some(&root) };
        let found = resolver::canonical_project_for(&path.to_string_lossy(), &rows, &deps)?;
        projects.iter().find(|p| p.id == found.id).cloned()
    }

    fn root(&self) -> PathBuf {
        self.0.root()
    }
    fn default_root(&self) -> PathBuf {
        self.0.default_root()
    }
    fn owned_roots(&self, rows: &[Worktree]) -> Vec<PathBuf> {
        let paths: Vec<String> = rows.iter().map(|r| r.abs_path.clone()).collect();
        self.0.owned_roots(&paths).all().into_iter().map(PathBuf::from).collect()
    }
    fn claim_folder(&self, root: &Path, path: &Path, worktree_id: Option<&str>, project_id: Option<&str>) -> bool {
        let now = js::now_ms();
        wt::write_root_sentinel(root, now) && wt::mark_folder_owned(root, path, worktree_id, project_id, now)
    }
    fn forget_folder(&self, root: &Path, path: &Path) {
        wt::forget_folder_owned(root, path);
    }
    fn is_worktree_slot(&self, root: &Path, path: &Path) -> bool {
        wt::slug_and_name(root, path).is_some()
    }
    fn quarantined_from(&self, root: &Path, path: &Path) -> Option<PathBuf> {
        wt::find_quarantined(root, &path.to_string_lossy()).map(|q| PathBuf::from(q.from))
    }
    fn restore_quarantined(&self, root: &Path, path: &Path) -> Option<PathBuf> {
        wt::restore_quarantined(root, &path.to_string_lossy()).map(PathBuf::from)
    }
    fn quarantine(&self, root: &Path, path: &Path) -> Option<PathBuf> {
        wt::quarantine_ghost_folder(root, path, js::now_ms(), false)
    }
    fn name_for_adopted(&self, folder: &str, taken: &HashSet<String>) -> String {
        wt::name_for_adopted(folder, taken)
    }

    fn dirt(&self, path: &Path) -> Dirt {
        self.0.dirt(path)
    }
    fn live_inside(&self, path: &Path) -> bool {
        self.collector().is_none_or(|gc| gc.is_held_inside(&path.to_string_lossy()))
    }
    fn own_ignored(&self, path: &Path, repo: &Path) -> OwnIgnored {
        super::host::find_own_ignored(path, Some(repo))
    }
    fn task_active(&self, worktree_id: &str) -> bool {
        self.collector().is_none_or(|gc| gc.is_task_active(worktree_id).unwrap_or(true))
    }
    fn head_is_merged(&self, path: &Path, repo: &Path) -> bool {
        self.0.head_is_merged(path, repo)
    }
    fn abandon_days(&self) -> f64 {
        self.0.abandon_days()
    }

    /// A board nobody can read names every branch: the name is drawn again
    /// elsewhere rather than over a card's.
    fn branch_of_a_card(&self, branch: &str) -> bool {
        // An old database without the columns reads as no card, as in Bun.
        self.0.read(|db| Ok(wt::read_branch_lives(db).ok().is_some_and(|lives| lives.life(branch).is_some()))).unwrap_or(false)
    }
    fn base_ref(&self, repo: Option<&Path>, published_only: bool) -> BaseRef {
        let found = wt::resolve_worktree_base_ref(&Branches(self.0.clone()), repo, None, published_only);
        BaseRef { base_ref: found.base_ref, fallback: found.fallback, reason: found.reason }
    }
    fn carried_ref(&self, branch: &str) -> String {
        wt::carried_ref(branch)
    }
    fn fetch_remote_base(&self, repo: &Path, branch: &str) -> (Option<String>, String) {
        let found = wt::fetch_remote_base(&Branches(self.0.clone()), repo, branch);
        (found.reference, found.fetch_error)
    }

    fn install_command(&self, dir: &Path) -> Result<Vec<String>, String> {
        install_command(dir)
    }
    fn running_scripts(&self) -> Vec<OwnedScript> {
        self.0.scripts().unwrap_or_default()
    }
    fn kill_tree(&self, pid: u32, grace: Duration) -> Result<(), String> {
        kill_tree(&self.0, pid, grace);
        Ok(())
    }

    fn before_create(&self, payload: Value) -> Result<(), String> {
        let Some(hooks) = self.0.find::<LifecycleHooks>() else {
            return Err("not wired: server-shared::services::lifecycle_hooks::LifecycleHooks".into());
        };
        let Value::Object(payload) = payload else { return Ok(()) };
        let verdict = self.0.block_on(hooks.run("worktree-create", &payload));
        if verdict.ok { Ok(()) } else { Err(verdict.reason.unwrap_or_default()) }
    }
    /// Bun runs a cap pass here. It removes checkouts, so it stays off with the
    /// timers: see `super::NOT_ARMED`.
    fn after_create(&self, _project_id: &str) {}
    fn broadcast(&self, message: Value) {
        if let Some(app) = self.0.app() {
            app.ctx.events.publish(message);
        }
    }
    /// `recordSystemNotice` under the `worktree-gc` key.
    fn notify(&self, title: &str, body: &str, dedupe_key: &str) {
        let Some(store) = self.0.find::<std::sync::Mutex<AttentionStore>>() else {
            eprintln!("[worktrees] not wired: server-attention::AttentionStore ({title}: {body})");
            return;
        };
        let row = json!({ "kind": "system", "title": title, "body": body, "targetKind": null, "targetId": null,
            "groupKey": topics_server_attention::api::system_subject("worktree-gc"),
            "dedupeKey": format!("system:worktree-gc:{dedupe_key}"), "source": "push" });
        store.lock().unwrap_or_else(|p| p.into_inner()).record_history_row(&row);
    }
    fn log(&self, message: &str) {
        println!("{message}");
    }
}
