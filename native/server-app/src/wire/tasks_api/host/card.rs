//! From a card to its checkout and its pull request: the closures of
//! `boot/tasks-router.ts` and `boot/preview-delivery.ts`, and the review gates
//! they call.

use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_agents_around::ports::{GitOutput, WorkRefRunner};
use topics_server_agents_around::services::work_ref_gate;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_landing::conflict::without_redone_branches;
use topics_server_landing::history::released_delivery::{released_delivery_safe, ListedWorktree, ReleasedDeliveryDeps};
use topics_server_review::api::ci::{self, Capped, Gh};
use topics_server_review::ports::ci::Priority;
use topics_server_tasks::side::cards::worktree_of::{worktree_of_task, TaskWorktreeDeps};
use topics_server_tasks_api::{Answer, PortError};
use topics_server_worktrees::api::{branch_status_from_repo, commit_is_ancestor, delivery_pointer, list_repo_worktrees, resolve_main_ref, BranchStatus, OwnCommitsOptions, TrashDoor, WorktreeManager};
use crate::wire::landing::LandingDesk;
use crate::wire::worktrees::trash_door;

use super::{block, board_path, git, not_wired, read, Env};
use crate::wire::tasks_api::identity::store::local_machine_id;

#[derive(Clone)]
struct Worktree {
    id: String,
    mode: String,
    branch: Option<String>,
    project_id: String,
    path: String,
}

/// `createWorktreeOfTask`.
fn of_task(env: &Env, task_id: &str) -> Option<Worktree> {
    let one = |sql: &str, key: &str| read(env, |c| c.query_row(sql, [key], |r| r.get::<_, Option<String>>(0)).optional()).flatten().flatten();
    let task = |id: &str| {
        read(env, |c| {
            c.query_row("SELECT assigned_topic_id, machine_id FROM tasks WHERE id = ?", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional()
        })
        .flatten()
    };
    let worktree = |id: &str| {
        read(env, |c| {
            c.query_row("SELECT mode, branch_name, project_id, abs_path, id FROM worktrees WHERE id = ?", [id], |r| {
                Ok(Worktree { mode: r.get(0)?, branch: r.get(1)?, project_id: r.get(2)?, path: r.get(3)?, id: r.get(4)? })
            })
            .optional()
        })
        .flatten()
    };
    let deps = TaskWorktreeDeps {
        task: &task,
        topic_worktree_id: &|topic| one("SELECT worktree_id FROM topics WHERE id = ?", topic),
        worktree: &worktree,
        last_attempt_worktree_id: &|task| {
            Ok(one("SELECT worktree_id FROM task_attempts WHERE task_id = ? AND worktree_id IS NOT NULL ORDER BY idx DESC LIMIT 1", task))
        },
        local_machine_id: &|| super::super::call(env, "machine_upsert_local_id", Vec::new()).ok().and_then(|v| v.as_str().map(String::from)),
    };
    worktree_of_task(&deps, task_id)
}

fn branch_worktree(env: &Env, task_id: &str) -> Option<Worktree> {
    of_task(env, task_id).filter(|w| w.mode == "branch")
}

/// `withTimeout`: `"timeout"` past the ceiling; the work goes on by itself.
fn bounded(ms: &Value, work: impl FnOnce() -> Value + Send + 'static) -> Value {
    let Some(ms) = ms.as_u64() else { return work() };
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = send.send(work());
    });
    receive.recv_timeout(Duration::from_millis(ms)).unwrap_or_else(|_| json!("timeout"))
}

fn commit_of(cwd: &str, reference: &str) -> Option<String> {
    let out = git::ask(cwd, &["rev-parse", "--verify", "--quiet", &format!("{reference}^{{commit}}")]);
    let sha = out.stdout.trim();
    (sha.len() == 40 && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))).then(|| sha.to_string())
}

/// `taskCheckoutRef`: branch worktrees only.
pub(super) fn checkout_ref(env: &Env, task_id: &str, timeout: &Value) -> Value {
    let Some(wt) = branch_worktree(env, task_id) else { return Value::Null };
    bounded(timeout, move || json!({ "cwd": wt.path, "commit": commit_of(&wt.path, "HEAD") }))
}

pub(super) fn has_branch_attempt(env: &Env, task_id: &str) -> Value {
    let found = read(env, |c| {
        c.query_row("SELECT 1 FROM task_attempts WHERE task_id = ? AND worktree_id IS NOT NULL LIMIT 1", [task_id], |_| Ok(())).optional()
    });
    json!(found.flatten().is_some())
}

/// `isPlainBranchName` of `services/branch-on-origin.ts`.
fn is_plain_branch(name: &str) -> bool {
    name.len() <= 200
        && name.chars().next().is_some_and(|c| c.is_ascii_alphanumeric() || "._".contains(c))
        && name.chars().all(|c| c.is_ascii_alphanumeric() || "._/-".contains(c))
        && !name.contains("..")
        && !name.ends_with('/')
        && !name.ends_with(".lock")
}

/// `strayBranches` and its reason: commits only on another branch this
/// worktree visited.
/// `redone`: drops the branches a redone base left behind.
fn stray(path: &str, delivered: &str, redone: impl Fn(Vec<String>) -> Vec<String>) -> Option<String> {
    let ask = |args: &[&str]| git::ask(path, args);
    let log = ask(&["reflog", "show", "--format=%gs", "HEAD"]);
    if log.code != 0 {
        return None;
    }
    let moves = log.stdout.split('\n').filter_map(|line| {
        let (from, to) = line.trim().strip_prefix("checkout: moving from ")?.split_once(" to ")?;
        (!from.contains(' ') && !to.contains(' ')).then_some([from, to])
    });
    let mut found = Vec::new();
    for branch in git::unique(moves.flatten().filter(|n| is_plain_branch(n))) {
        let full = format!("refs/heads/{branch}");
        if branch == delivered || ask(&["rev-parse", "--verify", "--quiet", &full]).code != 0 {
            continue;
        }
        let work = topics_server_core::work_branch::of(Path::new(path));
        let (origin, local) = (format!("refs/remotes/origin/{work}"), format!("refs/heads/{work}"));
        let base = if ask(&["rev-parse", "--verify", "--quiet", &origin]).code == 0 { &origin } else { &local };
        let count = ask(&["rev-list", "--count", &full, "--not", &format!("refs/heads/{delivered}"), base]);
        if count.code != 0 {
            return None;
        }
        match count.stdout.trim().parse::<u64>() {
            Ok(ahead) if ahead > 0 => found.push((branch.to_string(), ahead)),
            _ => {}
        }
    }
    let kept = redone(found.iter().map(|(branch, _)| branch.clone()).collect());
    let found: Vec<String> = found.into_iter().filter(|(branch, _)| kept.contains(branch)).map(|(branch, ahead)| format!("{branch} ({ahead} commit)")).collect();
    (!found.is_empty()).then(|| {
        format!(
            "commits only on another local branch: {}. The board publishes and lands only your branch `{delivered}`, and nobody pushes the others, so that work would never leave this machine. bring those commits into your branch (git merge or cherry-pick), THEN set status='review'",
            found.join(", ")
        )
    })
}

pub(super) fn stray_branches(env: &Env, task_id: &str, timeout: &Value) -> Value {
    // A base redone after a conflict: the registry learns the branch it is on.
    if let Some(desk) = env.app.services.find::<LandingDesk>() {
        desk.delivery_ref(task_id);
    }
    let Some(wt) = branch_worktree(env, task_id) else { return Value::Null };
    let Some(branch) = wt.branch.filter(|b| !b.is_empty()) else { return Value::Null };
    let (env, task) = (Env { app: env.app.clone() }, task_id.to_string());
    bounded(timeout, move || {
        let path = wt.path.clone();
        let tip = |branch: &str| commit_of(&path, &format!("refs/heads/{branch}"));
        // What cannot be read stays stray work: it is said, not dropped.
        let redone = |all: Vec<String>| read(&env, |db| without_redone_branches(db, &task, all.clone(), &tip)).unwrap_or(all);
        json!(stray(&wt.path, &branch, redone))
    })
}

pub(in crate::wire) struct WorkRef {
    pub(in crate::wire) root: PathBuf,
}

impl WorkRefRunner for WorkRef {
    fn git(&self, cwd: &Path, args: &[&str]) -> GitOutput {
        let out = git::ask(&cwd.to_string_lossy(), args);
        GitOutput { code: out.code, stdout: out.stdout, stderr: out.stderr }
    }
    fn spec_flow_cli(&self) -> Option<PathBuf> {
        work_ref_gate::spec_flow_cli(&self.root)
    }
    /// The CLI is a script: it runs with the `bun` of the machine, and without
    /// one the check is skipped like a CLI that cannot be spawned.
    fn run_check(&self, cli: &Path, worktree: &Path, base: &str) -> work_ref_gate::BoundedOutput {
        let cli = cli.to_string_lossy();
        let argv = ["bun", &cli, "check-work-ref", "--base", base];
        let options = topics_server_files::exec::Run {
            cwd: Some(worktree.to_path_buf()),
            env: vec![("GIT_TERMINAL_PROMPT".into(), "0".into()), ("NO_COLOR".into(), "1".into())],
            stdin: None,
        };
        match topics_server_files::exec::run(&argv, options, topics_server_files::exec::QUERY) {
            Ok(out) => work_ref_gate::BoundedOutput { spawn_failed: false, timed_out: out.timed_out, exit_code: out.code, stdout: out.stdout, stderr: out.stderr },
            Err(_) => work_ref_gate::BoundedOutput { spawn_failed: true, ..Default::default() },
        }
    }
}

/// `taskWorkRef`.
pub(super) fn work_ref(env: &Env, task_id: &str, timeout: &Value) -> Value {
    let Some(wt) = branch_worktree(env, task_id) else { return Value::Null };
    let runner = WorkRef { root: env.app.root.clone() };
    bounded(timeout, move || json!(work_ref_gate::work_ref_refusal(&runner, Path::new(&wt.path))))
}

/// `unpublishedDelivery`: why the delivery cites work nobody else can read, or `null`.
pub(super) fn unpublished_delivery(env: &Env, task_id: &str, project: &Value, summary: &Value, timeout: &Value) -> Value {
    let Some(desk) = env.app.services.find::<LandingDesk>() else { return Value::Null };
    let board = env.board();
    let question = read(env, |c| Ok(board.unpublished_question(c, task_id, project.as_str(), summary.as_str())));
    let Some(question) = question.flatten() else { return Value::Null };
    bounded(timeout, move || json!(question.refusal(desk.runner().as_ref())))
}

/// `worktreeDirtProbe`:"clean" and "could not look" are told apart.
fn probe(path: &str) -> Value {
    use topics_server_worktrees::git::{worktree_has_no_git, worktree_registration_lost};
    if worktree_registration_lost(Path::new(path)) {
        return json!({ "ok": false, "unregistered": true, "paths": [] });
    }
    if worktree_has_no_git(Path::new(path)) {
        eprintln!("[worktree] {path} has no .git: broken worktree, left untouched");
        return json!({ "ok": false, "noGit": true, "paths": [] });
    }
    let status = git::ask(path, &["status", "--porcelain"]);
    if status.code != 0 {
        return json!({ "ok": false, "paths": [] });
    }
    json!({ "ok": true, "paths": topics_server_worktrees::cleanup::real_dirt_paths(&status.stdout) })
}

pub(super) fn dirt_probe(env: &Env, task_id: &str, timeout: &Value) -> Value {
    let Some(wt) = branch_worktree(env, task_id) else { return Value::Null };
    bounded(timeout, move || probe(&wt.path))
}

/// A branch worktree, clean, with no commit of its own. Every doubt is `false`.
pub(super) fn left_nothing(env: &Env, task_id: &str, timeout: &Value) -> Value {
    let Some(wt) = branch_worktree(env, task_id) else { return json!(false) };
    let (Some(branch), Some(repo)) = (wt.branch.clone(), project_path(env, &wt.project_id)) else { return json!(false) };
    bounded(timeout, move || {
        let state = probe(&wt.path);
        if state["ok"] != json!(true) || state["paths"].as_array().is_none_or(|p| !p.is_empty()) {
            return json!(false);
        }
        let repo = Path::new(&repo);
        let options = OwnCommitsOptions { main_ref: &resolve_main_ref(repo), own_refs: std::slice::from_ref(&branch), ..Default::default() };
        json!(delivery_pointer(repo, &branch, &options).is_some_and(|p| p.commit.is_none()))
    })
}

fn project_path(env: &Env, project_id: &str) -> Option<String> {
    let row = read(env, |c| c.query_row("SELECT path FROM projects WHERE id = ?", [project_id], |r| r.get::<_, Option<String>>(0)).optional());
    row.flatten().flatten().filter(|p| !p.is_empty())
}

/// `taskBranchStatus`: the branch against main, read by content, then its merged pull
/// request; `null` when there is no branch worktree to protect.
pub(super) fn branch_status(env: &Env, task_id: &str) -> Value {
    let Some(wt) = branch_worktree(env, task_id) else { return Value::Null };
    let (Some(branch), Some(repo)) = (wt.branch.filter(|b| !b.is_empty()), project_path(env, &wt.project_id)) else { return Value::Null };
    match env.app.services.find::<LandingDesk>() {
        Some(desk) => json!(desk.merged_branches.status(&desk.host, Path::new(&repo), Some(&branch))),
        None => json!(branch_status_from_repo(Path::new(&repo), Some(&branch), &topics_server_core::work_branch::of(Path::new(&repo)))),
    }
}

/// `taskMergedPrNote`: the files that differ from the card's merged pull request,
/// after `branch_status` said `unmerged`.
pub(super) fn merged_pr_note(env: &Env, task_id: &str) -> Value {
    let Some(wt) = of_task(env, task_id) else { return Value::Null };
    let (Some(repo), Some(desk)) = (project_path(env, &wt.project_id), env.app.services.find::<LandingDesk>()) else { return Value::Null };
    json!(desk.merged_branches.note(Path::new(&repo), wt.branch.as_deref()))
}

/// Into the system's Trash, never deleted instead; why the folder stayed, if it did.
fn to_trash(trash: &TrashDoor, repo: &str, path: &str) -> Option<String> {
    let moved = trash(Path::new(path));
    if let Err(error) = moved {
        return Some(format!("Cestino: {error}")); // allow-italian: thread line
    }
    if Path::new(path).exists() {
        return Some("Cestino: la cartella è ancora lì".into()); // allow-italian: thread line
    }
    // The registration of this folder only.
    let out = git::ask(repo, &["worktree", "remove", path]);
    if out.code != 0 {
        eprintln!("[worktree] {path} is in the Trash, git still lists it: {}", out.stderr.trim());
    }
    None
}

/// `deleteTaskWorktree`: worktree, branch and row, through the manager, which
/// refuses a folder with unsaved work. Where the system has no Trash git removes
/// the folder, without `--force`.
pub(super) fn delete_worktree(env: &Env, task_id: &str) -> Answer {
    delete_through(env, task_id, trash_door())
}

pub(super) fn delete_through(env: &Env, task_id: &str, trash: Option<TrashDoor>) -> Answer {
    let Some(wt) = of_task(env, task_id) else { return Ok(json!(false)) };
    let Some(manager) = env.app.services.find::<WorktreeManager>() else {
        return Err(not_wired("server-worktrees::WorktreeManager::delete"));
    };
    let door = trash.zip(project_path(env, &wt.project_id));
    let refused = std::cell::RefCell::new(None);
    let take = || {
        let (trash, repo) = door.as_ref()?;
        refused.replace(to_trash(trash, repo, &wt.path));
        refused.borrow().clone()
    };
    let take = door.is_some().then_some(&take as &dyn Fn() -> Option<String>);
    let gone = manager.delete_unless_held(&wt.id, Default::default(), &|| None, take).map_err(|e| PortError::new(e.to_string()))?;
    match refused.into_inner() {
        Some(why) => Err(PortError::new(why)),
        None => Ok(json!(gone)),
    }
}

/// The git questions of `releasedDeliverySafe`, on one repository.
struct Released {
    repo: PathBuf,
}

impl Released {
    fn on_main(&self, commit: &str) -> Option<bool> {
        let work = topics_server_core::work_branch::of(&self.repo);
        match commit_is_ancestor(&self.repo, commit, &work) {
            Some(true) => Some(true),
            _ => commit_is_ancestor(&self.repo, commit, &format!("origin/{work}")),
        }
    }
}

impl ReleasedDeliveryDeps for Released {
    fn commit_in_main(&self, commit: &str) -> Option<bool> {
        self.on_main(commit)
    }
    fn branch_in_main(&self, branch: &str) -> bool {
        self.on_main(&format!("refs/heads/{branch}")) == Some(true) || branch_status_from_repo(&self.repo, Some(branch), &topics_server_core::work_branch::of(&self.repo)) == BranchStatus::Merged
    }
    fn worktrees(&self) -> Option<Vec<ListedWorktree>> {
        let listed = list_repo_worktrees(&self.repo)?;
        Some(listed.into_iter().map(|w| ListedWorktree { path: w.path, branch: w.branch, head: w.head }).collect())
    }
    fn dirt(&self, path: &str) -> Option<Vec<String>> {
        let found = probe(path);
        (found["ok"] == json!(true)).then(|| serde_json::from_value(found["paths"].clone()).ok()).flatten()
    }
}

/// `taskReleasedDeliverySafe`: a released card goes to review only when its
/// delivery is on main and nothing uncommitted is left on it.
pub(super) fn released_delivery(env: &Env, task_id: &str, project_id: &str, timeout: &Value) -> Value {
    // A board with no repo has no main to read: the only yes there is a card
    // whose branch attempts left nothing.
    let Some(repo) = board_path(env, project_id) else { return json!(attempts_left_nothing(env, task_id)) };
    let row = read(env, |c| {
        c.query_row("SELECT delivery_commit, delivery_branch FROM tasks WHERE id = ?", [task_id], |r| {
            Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?))
        })
        .optional()
    })
    .flatten();
    let (commit, branch) = match row {
        Some((commit, branch)) => (commit, branch.or_else(|| of_task(env, task_id).and_then(|w| w.branch))),
        None => (None, None),
    };
    bounded(timeout, move || {
        let deps = Released { repo: PathBuf::from(&repo) };
        json!(released_delivery_safe(&deps, Some(&repo), commit.as_deref(), branch.as_deref()))
    })
}

/// `attemptsLeftNothing`: every attempt that had a worktree finished with a
/// measured zero and its worktree is gone, and the card records no delivery of
/// its own. An unmeasured attempt is unknown, not zero; a card of another
/// machine has its round there.
fn attempts_left_nothing(env: &Env, task_id: &str) -> bool {
    let card = read(env, |c| {
        c.query_row("SELECT delivery_commit, delivery_files_changed, machine_id FROM tasks WHERE id = ?", [task_id], |r| {
            Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<i64>>(1)?, r.get::<_, Option<String>>(2)?))
        })
        .optional()
    })
    .flatten();
    let Some((commit, files, machine)) = card else { return false };
    if commit.is_some_and(|c| !c.is_empty()) || files.unwrap_or(0) > 0 {
        return false;
    }
    if let Some(machine) = machine.filter(|m| !m.is_empty()) {
        if !local_machine_id(env).is_ok_and(|local| local == machine) {
            return false;
        }
    }
    read(env, |c| {
        c.query_row(
            "SELECT COUNT(*), COUNT(*) FILTER (WHERE files_changed IS 0 AND IFNULL(commit_sha, '') = ''
                AND NOT EXISTS (SELECT 1 FROM worktrees w WHERE w.id = a.worktree_id))
             FROM task_attempts a WHERE task_id = ? AND worktree_id IS NOT NULL",
            [task_id],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
        )
    })
    .is_some_and(|(all, empty)| all > 0 && all == empty)
}

pub(super) struct DeliveryRef {
    pub repo_path: String,
}

/// `resolveDeliveryBranch`: the worktree when there is one, else the branch
/// written on the card.
pub(super) fn delivery_ref(env: &Env, task_id: &str) -> Option<DeliveryRef> {
    if let Some(wt) = branch_worktree(env, task_id).filter(|w| w.branch.as_deref().is_some_and(|b| !b.is_empty())) {
        if let Some(repo_path) = project_path(env, &wt.project_id) {
            return Some(DeliveryRef { repo_path });
        }
    }
    let (project, branch) = read(env, |c| {
        c.query_row("SELECT project_id, delivery_branch FROM tasks WHERE id = ?", [task_id], |r| {
            Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?))
        })
        .optional()
    })
    .flatten()?;
    let branch = branch.map(|b| b.trim().to_string()).filter(|b| !b.is_empty())?;
    let repo_path = board_path(env, &project?)?;
    (git::ask(&repo_path, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")]).code == 0).then_some(DeliveryRef { repo_path })
}

/// `lowPriorityArgv`: agent work never competes with the person's.
struct Low;

impl Priority for Low {
    fn low(&self, argv: &[String]) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        if cfg!(target_os = "macos") && Path::new("/usr/sbin/taskpolicy").exists() {
            out.extend(["/usr/sbin/taskpolicy", "-c", "utility"].map(String::from));
        }
        if cfg!(unix) && Path::new("/usr/bin/nice").exists() {
            out.extend(["/usr/bin/nice", "-n", "15"].map(String::from));
        }
        out.extend_from_slice(argv);
        out
    }
}

pub(in crate::wire::tasks_api) fn spawner() -> Arc<Capped> {
    Arc::new(Capped { priority: Arc::new(Low) })
}

pub(super) fn read_pr_checks_now(_env: &Env, repo: &str, branch: &str) -> Answer {
    let now = block(ci::read_pr_checks_now(repo, branch, &*spawner()))?;
    serde_json::to_value(now).map_err(|e| PortError::new(e.to_string()))
}

/// `closeCiDraft`: closes the draft and deletes its branch on origin. Bun has
/// no quiet-mode guard here: it runs on a person's archive or land.
pub(super) fn close_delivery(env: &Env, input: &Value) -> Answer {
    let text = |k: &str| input[k].as_str().unwrap_or("").to_string();
    let cwd = text("cwd");
    if cwd.is_empty() {
        return Err(PortError::new("close_delivery: no checkout"));
    }
    let gh = Gh { spawn: spawner(), home: env.app.root.to_string_lossy().into_owned() };
    let done = block(ci::close_ci_draft(&gh, &cwd, &text("branch"), &text("reason"), input["closePr"] == json!(true), input["keepBranch"] == json!(true)))?;
    serde_json::to_value(done).map_err(|e| PortError::new(e.to_string()))
}
