//! Stand-ins for the neighbours of the cleanup, for the tests and the parity
//! driver only: git and files are real, the rest is what the caller scripts.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::Deserialize;

use super::decide::TaskStatus;
use super::gate::TrashDoor;
use super::junk::real_dirt_paths;
use super::passes::GcSettings;
use super::root::OwnedRoots;
use super::root_gc::NewRow;
use crate::api::git;
use crate::git::{worktree_has_no_git, worktree_registration_lost};
use crate::lifecycle::worktree_admin_dir;
use crate::branches::{MergedPull, MergedPullsByBranch};
use crate::cleanup::{ProcessCwd, ProcessRead};
use crate::ports::*;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptedTask {
    pub task_id: String,
    pub status: TaskStatus,
    #[serde(default)]
    pub archived: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StandIn {
    /// The answer about ignored files; nothing precious when absent.
    pub own_ignored: Option<OwnIgnored>,
    pub archive_fails: bool,
    /// By worktree id.
    pub tasks: HashMap<String, ScriptedTask>,
    /// The task lookup fails with this.
    pub task_error: Option<String>,
}

impl WorktreePorts for StandIn {
    fn is_precious(&self, name: &str) -> bool {
        name.starts_with(".env") || [".local.json", ".db", ".pem", ".key"].iter().any(|end| name.ends_with(end)) || name.contains(".sqlite")
    }
    fn own_ignored(&self, _: &Path, _: Option<&Path>) -> OwnIgnored {
        self.own_ignored.clone().unwrap_or(OwnIgnored::None)
    }
    fn already_archived(&self, repo: &Path, sha: &str) -> bool {
        let out = git(repo, &["for-each-ref", "--contains", sha, "--format=%(refname)", "refs/topics/archive"]);
        out.ok() && !out.stdout.trim().is_empty()
    }
    fn archive_branch(&self, repo: &Path, branch: &str, id: &str) -> bool {
        !self.archive_fails && git(repo, &["update-ref", &format!("refs/topics/archive/{id}"), &format!("refs/heads/{branch}")]).ok()
    }
    fn discard(&self, _: Option<&Path>, path: &Path) -> Result<(), String> {
        std::fs::remove_dir_all(path).map_err(|error| error.to_string())
    }
    fn repo_of(&self, path: &Path) -> Option<PathBuf> {
        worktree_admin_dir(path)?.ancestors().nth(3).map(Path::to_path_buf)
    }
    fn task_of(&self, worktree_id: &str) -> Result<Option<TaskRef>, String> {
        if let Some(error) = &self.task_error {
            return Err(error.clone());
        }
        let found = self.tasks.get(worktree_id);
        Ok(found.map(|t| TaskRef { task_id: t.task_id.clone(), status: t.status, archived: t.archived }))
    }
}

/// What happens while a removal waits its turn in the manager's queue.
#[derive(Default)]
pub struct Meanwhile(pub Option<Box<dyn Fn() + Send + Sync>>);

impl std::fmt::Debug for Meanwhile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Meanwhile({})", self.0.is_some())
    }
}

/// The rest of the server, scripted. What it is asked to do is written in `acts`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptedHost {
    pub settings: GcSettings,
    #[serde(default)]
    pub rows: Vec<StoredRow>,
    #[serde(default)]
    pub roots: Option<OwnedRoots>,
    #[serde(default)]
    pub projects: Vec<KnownProject>,
    #[serde(default)]
    pub live_cwds: Vec<String>,
    #[serde(skip)]
    pub meanwhile: Meanwhile,
    /// A turn of the agent runs on every card.
    #[serde(skip)]
    pub busy: Arc<std::sync::atomic::AtomicBool>,
    /// The next questions about a turn that get no answer.
    #[serde(skip)]
    pub silent: Arc<std::sync::atomic::AtomicU32>,
    /// The lands still queued or running, by card: each question takes one away.
    #[serde(default)]
    pub lands_ahead: Mutex<u32>,
    #[serde(default)]
    pub active_chats: Vec<String>,
    #[serde(default)]
    pub external_active: Vec<String>,
    #[serde(default)]
    pub in_flight: Vec<String>,
    #[serde(default)]
    pub materialising: Vec<String>,
    #[serde(default)]
    pub previews: Vec<String>,
    /// By task.
    #[serde(default)]
    pub checkouts: HashMap<String, TaskCheckout>,
    #[serde(default)]
    pub delivery_commits: HashMap<String, String>,
    #[serde(default)]
    pub delivery_on_main: Option<bool>,
    #[serde(default)]
    pub idle_days: HashMap<String, f64>,
    /// The folders the scripts of Topics run in.
    #[serde(default)]
    pub scripts: Vec<String>,
    #[serde(default)]
    pub delete_error: Option<String>,
    #[serde(default)]
    pub delete_refused: bool,
    #[serde(default)]
    pub release_error: Option<String>,
    /// The processes of the machine, as (command, folder).
    #[serde(default)]
    pub processes: Vec<(String, String)>,
    /// Why they cannot be read.
    #[serde(default)]
    pub processes_unread: Option<String>,
    /// The Trash: a folder to move into. `None`: the system has none.
    #[serde(default)]
    pub trash: Option<String>,
    /// A removal is only written in `acts`: the gate is not asked to take the folder.
    #[serde(default)]
    pub folders_stay: bool,
    /// The Trash refuses with this.
    #[serde(default)]
    pub trash_refuses: Option<String>,
    #[serde(default)]
    pub report_dir: Option<String>,
    /// The merged pull requests on GitHub, by head branch.
    #[serde(default)]
    pub merged_pulls: MergedPullsByBranch,
    /// GitHub answers nothing but this.
    #[serde(default)]
    pub github_mute: Option<String>,
    #[serde(skip)]
    pub acts: Mutex<Vec<String>>,
    /// How long the lookup of many branches takes.
    #[serde(default)]
    pub lookup_ms: u64,
    /// One line per lookup on GitHub. Apart from `acts`: a lookup changes nothing.
    #[serde(skip)]
    pub lookups: Mutex<Vec<String>>,
}

impl ScriptedHost {
    fn act(&self, what: String) {
        self.acts.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(what);
    }
    pub fn taken(&self) -> Vec<String> {
        std::mem::take(&mut *self.acts.lock().unwrap_or_else(|poisoned| poisoned.into_inner()))
    }
}

impl MergedPullPorts for ScriptedHost {
    fn merged_pulls_of(&self, repo: &Path, branch: &str) -> Result<Vec<MergedPull>, String> {
        self.lookups.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(format!("branch {branch}"));
        Ok(self.merged_pulls(repo)?.remove(branch).unwrap_or_default())
    }
    fn merged_pulls_of_each(&self, repo: &Path, branches: &[String]) -> MergedPullsOfEach {
        self.lookups.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(format!("{} branches of {}", branches.len(), repo.display()));
        std::thread::sleep(std::time::Duration::from_millis(self.lookup_ms));
        let listed = self.merged_pulls(repo);
        let of = |branch: &String| listed.clone().map(|mut all| all.remove(branch).unwrap_or_default());
        branches.iter().map(|branch| (branch.clone(), of(branch))).collect()
    }
    fn merged_pulls(&self, _: &Path) -> Result<MergedPullsByBranch, String> {
        self.github_mute.clone().map_or_else(|| Ok(self.merged_pulls.clone()), Err)
    }
    fn fetch_origin(&self, repo: &Path) {
        git(repo, &["fetch", "--quiet", "--no-tags", "origin"]);
    }
}

impl RunnerPorts for ScriptedHost {
    fn settings(&self) -> GcSettings {
        self.settings.clone()
    }
    fn rows(&self) -> Result<Vec<StoredRow>, String> {
        Ok(self.rows.clone())
    }
    fn repair_row(&self, id: &str) -> Result<(), String> {
        self.act(format!("repair {id}"));
        Ok(())
    }
    fn register_row(&self, row: &NewRow) -> Result<String, String> {
        self.act(format!("register {}", serde_json::to_string(row).map_err(|e| e.to_string())?));
        Ok("new".into())
    }
    fn names_of_project(&self, _: &str) -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }
    fn read_processes(&self) -> ProcessRead {
        let all = || self.processes.iter().map(|(command, cwd)| ProcessCwd { command: command.clone(), cwd: cwd.clone() }).collect();
        self.processes_unread.clone().map_or_else(|| Ok(all()), Err)
    }
    fn delete_worktree(
        &self,
        id: &str,
        delete_branch: bool,
        include_foreign: bool,
        held_now: &dyn Fn() -> Option<String>,
        take: Option<&dyn Fn() -> Option<String>>,
    ) -> Result<bool, String> {
        if let Some(happens) = &self.meanwhile.0 {
            happens();
        }
        if let Some(why) = held_now() {
            self.act(format!("held {id} {why}"));
            return Ok(false);
        }
        self.act(format!("delete {id} branch={delete_branch} foreign={include_foreign}"));
        if let Some(error) = &self.delete_error {
            return Err(error.clone());
        }
        if self.delete_refused {
            return Ok(false);
        }
        // The manager hands the gate a folder that is there, never one already gone.
        let there = self.rows.iter().any(|row| row.id == id && Path::new(&row.abs_path).exists());
        match take.filter(|_| there && !self.folders_stay).and_then(|take| take()) {
            Some(why) => {
                self.act(format!("stays {id} {why}"));
                Ok(false)
            }
            None => Ok(true),
        }
    }
    fn read_open_paths(&self) -> ProcessRead {
        self.read_processes()
    }
    fn given_back(&self, _: &Path) -> Option<String> {
        None
    }
    fn trash(&self) -> Option<TrashDoor> {
        if let Some(why) = self.trash_refuses.clone() {
            return Some(Arc::new(move |_: &Path| Err(why.clone())));
        }
        let into = PathBuf::from(self.trash.as_ref()?);
        Some(Arc::new(move |path: &Path| topics_server_files::move_to_trash_dir(path, &into, false)))
    }
    fn report_dir(&self) -> Option<PathBuf> {
        self.report_dir.as_ref().map(PathBuf::from)
    }
    fn announce(&self, paths: &[String]) {
        self.act(format!("cleanup notice {}", serde_json::to_string(paths).unwrap_or_default()));
    }
    fn is_materialising(&self, id: &str) -> bool {
        self.materialising.iter().any(|m| m == id)
    }
    fn roots(&self) -> Option<OwnedRoots> {
        self.roots.clone()
    }
    fn external_active(&self, path: &str) -> bool {
        self.external_active.iter().any(|p| p == path)
    }
    fn projects(&self) -> Vec<KnownProject> {
        self.projects.clone()
    }
    fn live_cwds(&self) -> Vec<String> {
        self.live_cwds.clone()
    }
    fn chat_active(&self, session_key: &str) -> bool {
        self.active_chats.iter().any(|k| k == session_key)
    }
    fn is_in_flight(&self, task_id: &str) -> bool {
        self.in_flight_answer(task_id).unwrap_or(true)
    }
    fn in_flight_answer(&self, task_id: &str) -> Option<bool> {
        use std::sync::atomic::Ordering::SeqCst;
        // One thread asks: the closer's.
        if self.silent.load(SeqCst) > 0 {
            self.silent.fetch_sub(1, SeqCst);
            return None;
        }
        Some(self.busy.load(SeqCst) || self.in_flight.iter().any(|t| t == task_id))
    }
    fn turn_running(&self, session_key: &str) -> bool {
        self.active_chats.iter().any(|k| k == session_key)
    }
    fn land_pending(&self, _: &str) -> bool {
        let mut ahead = self.lands_ahead.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let pending = *ahead > 0;
        *ahead = ahead.saturating_sub(1);
        pending
    }
    fn checkout_of_task(&self, task_id: &str) -> Option<TaskCheckout> {
        self.checkouts.get(task_id).cloned()
    }
    fn delivery_commit(&self, task_id: &str) -> Option<String> {
        self.delivery_commits.get(task_id).cloned()
    }
    fn delivery_is_on_main(&self, _: &Path, _: &str) -> Result<Option<bool>, String> {
        Ok(self.delivery_on_main)
    }
    fn idle_days(&self, task_id: &str) -> Option<f64> {
        self.idle_days.get(task_id).copied()
    }
    fn release_task(&self, task_id: &str, how: Release, reason: &str) -> Result<(), String> {
        let how = if how == Release::Park { "park" } else { "keep" };
        self.act(format!("release {task_id} {how}: {reason}"));
        self.release_error.clone().map_or(Ok(()), Err)
    }
    fn comment(&self, task_id: &str, message: &str, kind: NoteKind) -> Result<(), String> {
        self.act(format!("comment {task_id} once={}: {message}", kind != NoteKind::Plain));
        Ok(())
    }
    fn set_delivery_branch(&self, task_id: &str, branch: &str) -> Result<(), String> {
        self.act(format!("stamp {task_id} {branch}"));
        Ok(())
    }
    fn announce_task(&self, task_id: &str) {
        self.act(format!("announce {task_id}"));
    }
    fn previews(&self) -> Vec<String> {
        self.previews.clone()
    }
    fn teardown_preview(&self, task_id: &str) -> Result<(), String> {
        self.act(format!("teardown {task_id}"));
        Ok(())
    }
    fn owned_scripts(&self) -> Vec<OwnedScript> {
        self.scripts.iter().map(|path| OwnedScript { pid: 1, project_path: path.clone() }).collect()
    }
    fn real_dirt(&self, path: &str) -> Result<Dirt, String> {
        let path = Path::new(path);
        if worktree_registration_lost(path) {
            return Ok(Dirt { unregistered: true, ..Dirt::default() });
        }
        if worktree_has_no_git(path) {
            return Ok(Dirt { no_git: true, ..Dirt::default() });
        }
        let status = git(path, &["status", "--porcelain"]);
        Ok(Dirt { ok: status.ok(), paths: real_dirt_paths(&status.stdout), ..Dirt::default() })
    }
    fn log(&self, message: &str) {
        self.act(format!("log {message}"));
    }
    fn warn(&self, message: &str) {
        self.act(format!("warn {message}"));
    }
}
