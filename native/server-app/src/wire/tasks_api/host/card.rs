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
use topics_server_review::api::ci::{self, Capped, Gh};
use topics_server_review::ports::ci::Priority;
use topics_server_tasks::side::cards::worktree_of::{worktree_of_task, TaskWorktreeDeps};
use topics_server_tasks_api::{Answer, PortError};

use super::{block, board_path, git, read, Env};

#[derive(Clone)]
struct Worktree {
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
            c.query_row("SELECT mode, branch_name, project_id, abs_path FROM worktrees WHERE id = ?", [id], |r| {
                Ok(Worktree { mode: r.get(0)?, branch: r.get(1)?, project_id: r.get(2)?, path: r.get(3)? })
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
fn stray(path: &str, delivered: &str) -> Option<String> {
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
        let origin = "refs/remotes/origin/main";
        let base = if ask(&["rev-parse", "--verify", "--quiet", origin]).code == 0 { origin } else { "refs/heads/main" };
        let count = ask(&["rev-list", "--count", &full, "--not", &format!("refs/heads/{delivered}"), base]);
        if count.code != 0 {
            return None;
        }
        match count.stdout.trim().parse::<u64>() {
            Ok(ahead) if ahead > 0 => found.push(format!("{branch} ({ahead} commit)")),
            _ => {}
        }
    }
    (!found.is_empty()).then(|| {
        format!(
            "commits only on another local branch: {}. The board publishes and lands only your branch `{delivered}`, and nobody pushes the others, so that work would never leave this machine. bring those commits into your branch (git merge or cherry-pick), THEN set status='review'",
            found.join(", ")
        )
    })
}

pub(super) fn stray_branches(env: &Env, task_id: &str, timeout: &Value) -> Value {
    let Some(wt) = branch_worktree(env, task_id) else { return Value::Null };
    let Some(branch) = wt.branch.filter(|b| !b.is_empty()) else { return Value::Null };
    bounded(timeout, move || json!(stray(&wt.path, &branch)))
}

struct WorkRef {
    root: PathBuf,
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

/// `worktreeDirtProbe`: "clean" and "could not look" are told apart.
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

pub(super) struct DeliveryRef {
    pub repo_path: String,
}

/// `resolveDeliveryBranch`: the worktree when there is one, else the branch
/// written on the card.
pub(super) fn delivery_ref(env: &Env, task_id: &str) -> Option<DeliveryRef> {
    if let Some(wt) = branch_worktree(env, task_id).filter(|w| w.branch.as_deref().is_some_and(|b| !b.is_empty())) {
        let store = read(env, |c| c.query_row("SELECT path FROM projects WHERE id = ?", [&wt.project_id], |r| r.get::<_, Option<String>>(0)).optional());
        if let Some(repo_path) = store.flatten().flatten().filter(|p| !p.is_empty()) {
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

fn spawner() -> Arc<Capped> {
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
    let done = block(ci::close_ci_draft(&gh, &cwd, &text("branch"), &text("reason"), input["closePr"] == json!(true)))?;
    serde_json::to_value(done).map_err(|e| PortError::new(e.to_string()))
}
