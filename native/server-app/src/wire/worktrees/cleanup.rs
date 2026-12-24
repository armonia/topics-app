//! The collector's ports as far as this server can answer them. What nobody can
//! tell is an error, and an error keeps the folder.

use std::path::Path;
use std::sync::{Arc, Mutex};

use topics_server_chat::api::{ExternalSessionsService, TurnLedger};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::{js, paths};
use topics_server_fleet::api::commands::Commands;
use topics_server_tasks::{AddCommentArgs, TaskService};
use topics_server_terminals::api::TerminalsHandle;
use topics_server_worktrees::api::{
    branch_status_from_repo, canonical_path, git, head_holds_commits_off_branch, head_status_of_checkout, iso_ms, list_repo_worktrees, may_lift_lock,
    own_ignored_at, read_lock_off_disk, real_dirt_paths, worktree_has_no_git, worktree_registration_lost, BranchState, HeadStatusRow, Manager, PlanPorts, RelocatePorts, TaskStatus, Worktree,
};
use topics_server_worktrees::ports::{CleanupPorts, Dirt, GcWorktree, LifecyclePorts, NoteKind, ProjectRef, TaskRef};

use super::super::review::{on_board, updated_frame};
use super::super::tasks::Board;
use super::store::Store;

/// The facts nobody in this server can give yet. Until they are here a pass keeps
/// every worktree and the timers stay off.
pub const MISSING: &str = "not wired: server-chat::ExternalSessionsService (sessions of other tools), server-dispatcher::is_in_flight (turns of the cards)";

/// Bun pins the tip of the branch before every removal of a pass (`pinBeforeFree`).
const NO_PIN: &str = "server-worktrees::archive_branch_ref";
const SUBAGENT_GRACE_MS: i64 = 24 * 3_600_000;

pub struct Host {
    pub store: Store,
    pub manager: Arc<Manager>,
    /// `None` without a board: the notes and the stamp are refused.
    pub board: Option<Arc<Board>>,
}

/// The row as a pass reads it; `None` for a mode this version does not know.
pub fn collectable(row: &Worktree) -> Option<GcWorktree> {
    let mode = serde_json::from_value(row.mode.clone().into()).ok()?;
    Some(GcWorktree {
        id: row.id.clone(),
        project_id: row.project_id.clone(),
        abs_path: row.abs_path.clone(),
        branch_name: row.branch_name.clone(),
        mode,
        source: row.source.clone(),
        created_at_ms: iso_ms(&row.created_at),
    })
}

impl Host {
    pub fn new(store: &Arc<Store>, manager: &Arc<Manager>) -> Host {
        let board = store.app.upgrade().and_then(|app| app.services.find::<Board>());
        Host { store: Store::clone(store), manager: manager.clone(), board }
    }

    /// `busyInside`: a terminal, a sub-agent, a script of Topics, a chat of this row
    /// mid-turn, or a session Topics did not start.
    fn inside(&self, path: &Path, row: Option<&str>) -> Result<bool, String> {
        let app = self.store.app.upgrade().ok_or("the server is stopping")?;
        let real = canonical_path(path);
        let is_in = |cwd: &str| !cwd.is_empty() && (paths::is_inside(Path::new(cwd), path) || paths::is_inside(Path::new(cwd), &real));
        let terminals = app.services.find::<TerminalsHandle>().ok_or_else(|| missing("server-terminals::live_cwds"))?;
        let commands = app.services.find::<Commands>().ok_or_else(|| missing("server-fleet::list_owned_scripts"))?;
        let turns = app.services.find::<Mutex<TurnLedger>>().ok_or_else(|| missing("server-chat::TurnLedger"))?;
        if terminals.0.live_cwds().iter().any(|cwd| is_in(cwd)) {
            return Ok(true);
        }
        let since = js::iso_time(js::now_ms() - SUBAGENT_GRACE_MS);
        let children = self.store.read(|c| {
            let mut statement = c.prepare("SELECT cwd FROM subagents WHERE state = 'running' OR ended_at IS NULL OR ended_at > ?")?;
            let rows = statement.query_map([since], |r| r.get::<_, Option<String>>(0))?.collect::<rusqlite::Result<Vec<_>>>();
            rows
        })?;
        if children.iter().flatten().any(|cwd| is_in(cwd)) || commands.list_owned_scripts().iter().any(|s| s["projectPath"].as_str().is_some_and(is_in)) {
            return Ok(true);
        }
        if let Some(row) = row {
            let chats = self.store.read(|c| {
                let mut statement = c.prepare("SELECT session_key FROM topics WHERE worktree_id = ?")?;
                let rows = statement.query_map([row], |r| r.get::<_, Option<String>>(0))?.collect::<rusqlite::Result<Vec<_>>>();
                rows
            })?;
            let turns = turns.lock().unwrap_or_else(|p| p.into_inner());
            if chats.iter().flatten().any(|key| turns.is_open(key, &[])) {
                return Ok(true);
            }
        }
        let census = app.services.find::<ExternalSessionsService>().ok_or_else(|| missing("server-chat::ExternalSessionsService"))?;
        Ok(!census.active_inside(&path.to_string_lossy()).is_empty() || !census.active_inside(&real.to_string_lossy()).is_empty())
    }

    /// One write on a card, then the card as it is now to the open boards.
    fn on_card(&self, task_id: &str, change: impl FnOnce(&TaskService) -> topics_server_tasks::Result<()> + Send + 'static) -> Result<(), String> {
        let board = self.board.clone().ok_or_else(|| missing("server-tasks::TaskService (no board)"))?;
        let id = task_id.to_string();
        let events = board.app.ctx.events.clone();
        let found = on_board(board, move |svc| {
            change(svc)?;
            svc.get(&id, None)
        })?;
        if let Some(found) = found {
            events.publish(updated_frame(&found.task));
        }
        Ok(())
    }
}

/// `taskOfWorktree`: through the topic, else the latest attempt not discarded.
fn task_of(c: &Connection, worktree: &str) -> rusqlite::Result<Option<(String, Option<String>, bool)>> {
    let read = |r: &rusqlite::Row<'_>| Ok((r.get(0)?, r.get(1)?, r.get::<_, Option<i64>>(2)?.unwrap_or(0) != 0));
    let topic: Option<String> = c.query_row("SELECT id FROM topics WHERE worktree_id = ? LIMIT 1", [worktree], |r| r.get(0)).optional()?;
    if let Some(topic) = topic {
        let found = c.query_row("SELECT id, status, archived FROM tasks WHERE assigned_topic_id = ? LIMIT 1", [topic], read).optional()?;
        if found.is_some() {
            return Ok(found);
        }
    }
    c.query_row(
        "SELECT t.id, t.status, t.archived FROM task_attempts a JOIN tasks t ON t.id = a.task_id \
         WHERE a.worktree_id = ? AND a.state <> 'discarded' ORDER BY a.created_at DESC LIMIT 1",
        [worktree],
        read,
    )
    .optional()
}

fn missing(function: &str) -> String {
    format!("not wired: {function}")
}

impl CleanupPorts for Host {
    fn resolve_task(&self, worktree_id: &str) -> Result<Option<TaskRef>, String> {
        let found = self.store.read(|c| task_of(c, worktree_id))?;
        let Some((task_id, status, archived)) = found else { return Ok(None) };
        let status = match status.as_deref().unwrap_or("todo") {
            "backlog" => TaskStatus::Backlog,
            "todo" => TaskStatus::Todo,
            "in_progress" => TaskStatus::InProgress,
            "review" => TaskStatus::Review,
            "done" => TaskStatus::Done,
            other => return Err(format!("unknown task status '{other}'")),
        };
        Ok(Some(TaskRef { task_id, status, archived }))
    }
    fn is_busy(&self, _task_id: &str) -> Result<bool, String> {
        Err(missing("server-dispatcher::is_in_flight"))
    }
    fn live_inside(&self, wt: &GcWorktree) -> Result<bool, String> {
        self.inside(Path::new(&wt.abs_path), Some(&wt.id))
    }
    fn foreign(&self, wt: &GcWorktree) -> bool {
        // Roots nobody could read own nothing: the folder is somebody else's.
        self.manager.owned_roots().map_or(true, |roots| !roots.iter().any(|root| paths::is_inside(Path::new(&wt.abs_path), root)))
    }
    /// A lock its rule does not allow to lift, or one nobody can read.
    fn locked_by_others(&self, wt: &GcWorktree) -> bool {
        let path = Path::new(&wt.abs_path);
        let entry = match list_repo_worktrees(path) {
            Some(listed) => {
                let wanted = canonical_path(path);
                listed.into_iter().find(|w| canonical_path(Path::new(&w.path)) == wanted)
            }
            None => read_lock_off_disk(path),
        };
        entry.is_none_or(|entry| !may_lift_lock(&entry, self.store.abandon_days()))
    }
    fn disk_present(&self, abs_path: &str) -> bool {
        // What cannot be looked at counts as there.
        Path::new(abs_path).try_exists().unwrap_or(true)
    }
    /// `worktreeDirtProbe`.
    fn real_dirt(&self, abs_path: &str) -> Result<Dirt, String> {
        let path = Path::new(abs_path);
        if worktree_registration_lost(path) {
            return Ok(Dirt { unregistered: true, ..Dirt::default() });
        }
        if worktree_has_no_git(path) {
            return Ok(Dirt { no_git: true, ..Dirt::default() });
        }
        let status = git(path, &["status", "--porcelain"]);
        Ok(if status.ok() { Dirt { ok: true, paths: real_dirt_paths(&status.stdout), ..Dirt::default() } } else { Dirt::default() })
    }
    fn branch_status(&self, wt: &GcWorktree) -> Result<BranchState, String> {
        let Some(project) = self.store.project(&wt.project_id)? else { return Ok(BranchState::Gone) };
        let repo = Path::new(&project.path);
        let status = branch_status_from_repo(repo, wt.branch_name.as_deref(), "main")?;
        let off_branch = status != BranchState::Unmerged && head_holds_commits_off_branch(Path::new(&wt.abs_path), wt.branch_name.as_deref(), repo);
        Ok(if off_branch { BranchState::Unmerged } else { status })
    }
    fn head_status(&self, wt: &GcWorktree) -> Result<BranchState, String> {
        let project = self.store.project(&wt.project_id)?;
        let row = HeadStatusRow { abs_path: Path::new(&wt.abs_path), branch_name: wt.branch_name.as_deref(), mode: wt.mode };
        Ok(head_status_of_checkout(&row, project.as_ref().map(|p| Path::new(&p.path))))
    }
    /// Unknown: the age of a card's transcript cannot be read (`CardPorts::transcript_file`),
    /// and without it a card looks older than it is.
    fn idle_days(&self, _task_id: &str) -> Option<f64> {
        None
    }
    fn abandon_after_days(&self) -> f64 {
        0.0
    }
    fn can_abandon(&self) -> bool {
        false
    }
    // `release` is there; the removal that must follow it is not, and a card
    // is not parked for a folder that would stay.
    fn abandon(&self, _task_id: &str, _wt: &GcWorktree, _reason: &str) -> Result<bool, String> {
        Err(missing(NO_PIN))
    }
    fn can_unbind(&self) -> bool {
        false
    }
    fn unbind(&self, _task_id: &str, _wt: &GcWorktree, _reason: &str, _landed: bool) -> Result<bool, String> {
        Err(missing(NO_PIN))
    }
    fn delivery_landed(&self, _task_id: &str, _wt: &GcWorktree) -> Result<Option<bool>, String> {
        Ok(None)
    }
    fn archive_branch(&self, _task_id: &str, _wt: &GcWorktree) -> Result<bool, String> {
        Err(missing("server-worktrees::archive_branch_ref"))
    }
    fn reap(&self, _worktree_id: &str) -> Result<bool, String> {
        Err(missing(NO_PIN))
    }
    fn can_free_checkout(&self) -> bool {
        false
    }
    fn free_checkout(&self, _worktree_id: &str) -> Result<bool, String> {
        Err(missing(NO_PIN))
    }
    fn own_ignored(&self, wt: &GcWorktree) -> Result<Option<String>, String> {
        let project = self.store.project(&wt.project_id)?;
        Ok(own_ignored_at(Path::new(&wt.abs_path), project.as_ref().map(|p| Path::new(&p.path))))
    }
    fn note_on_task(&self, task_id: &str, message: &str, kind: NoteKind) {
        let once = matches!(kind, NoteKind::ServiceOnce);
        let args = AddCommentArgs {
            task_id: task_id.into(),
            author: "system".into(),
            content: message.into(),
            kind: once.then(|| "service".into()),
            once: once.then_some(true),
            ..Default::default()
        };
        if let Err(error) = self.on_card(task_id, move |svc| svc.add_comment(&args).map(drop)) {
            eprintln!("[worktree-gc] noteOnTask failed: {error}: {message}");
        }
    }
    fn stamp_delivery_branch(&self, task_id: &str, branch: &str) -> Result<(), String> {
        let (id, branch) = (task_id.to_string(), branch.to_string());
        self.on_card(task_id, move |svc| svc.set_delivery_branch(&id, &branch))
    }
    fn slim(&self, _wt: &GcWorktree) -> Result<u64, String> {
        Err(missing("server-worktrees::slim_worktree"))
    }
    // It writes a commit, and nothing can say the folder is still.
    fn can_commit_residue(&self) -> bool {
        false
    }
    fn commit_residue(&self, _wt: &GcWorktree) -> Result<bool, String> {
        Ok(false)
    }
    fn log(&self, message: &str) {
        println!("{message}");
    }
}

impl PlanPorts for Host {
    fn project_name(&self, project_id: &str) -> Option<String> {
        self.store.read(|c| c.query_row("SELECT name FROM projects WHERE id = ?", [project_id], |r| r.get(0)).optional()).ok().flatten()
    }
    fn quarantine_days(&self) -> i64 {
        self.store.quarantine_days()
    }
    fn removes_merged_foreign(&self) -> bool {
        self.store.removes_merged_foreign()
    }
    /// Only the timed passes count their failures, and they are not armed.
    fn resting(&self, _worktree_id: &str) -> bool {
        false
    }
}

impl RelocatePorts for Host {
    fn project_of(&self, path: &Path) -> Result<Option<ProjectRef>, String> {
        self.store.project_of(path)
    }
    fn live_inside(&self, path: &Path) -> Result<bool, String> {
        let wanted = canonical_path(path);
        let row = self.store.worktrees()?.into_iter().find(|w| canonical_path(Path::new(&w.abs_path)) == wanted);
        self.inside(path, row.as_ref().map(|w| w.id.as_str()))
    }
    fn task_active(&self, row_id: &str) -> Result<bool, String> {
        Ok(self.resolve_task(row_id)?.is_some_and(|task| !task.archived && task.status != TaskStatus::Done))
    }
}
