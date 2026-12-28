//! `server/services/worktree-idle-sweep.ts`: worktrees nobody touched for days go,
//! and before that what can be built again goes. The decision is pure; whatever
//! git cannot say leaves the worktree alone.

use std::path::{Path, PathBuf};

use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize, Serializer};
use topics_server_core::Db;
use topics_server_files::exec;

use super::decide::TaskStatus;
use super::disk::{filled, mtime_ms, quiet_git, real_text, Env, DAY_MS, HOUR_MS};
use super::junk::{is_worktree_junk, real_dirt_paths};
use super::processes::open_inside;
use crate::ports::{OwnIgnored, WorktreePorts};

/// Where cargo is, for a job without a login shell.
pub fn resolve_cargo(env: Env) -> Option<String> {
    if let Some(cargo) = filled(env, "CARGO").filter(|c| Path::new(c).exists()) {
        return Some(cargo);
    }
    let file = if cfg!(windows) { "cargo.exe" } else { "cargo" };
    let on_path = std::env::split_paths(&env("PATH").unwrap_or_default()).filter(|d| !d.as_os_str().is_empty()).map(|d| d.join(file)).find(|f| is_program(f));
    let home = env("CARGO_HOME").map_or_else(|| env("HOME").map_or_else(exec::home_dir, PathBuf::from).join(".cargo"), PathBuf::from);
    on_path.or_else(|| Some(home.join("bin").join(file)).filter(|f| f.exists())).map(|f| f.to_string_lossy().into_owned())
}

fn is_program(path: &Path) -> bool {
    #[cfg(unix)]
    let allowed = |m: &std::fs::Metadata| std::os::unix::fs::PermissionsExt::mode(&m.permissions()) & 0o111 != 0;
    #[cfg(not(unix))]
    let allowed = |_: &std::fs::Metadata| true;
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && allowed(&m))
}

/// A whole number is written without a decimal point, as JavaScript does.
fn js_number<S: Serializer>(value: &f64, out: S) -> Result<S::Ok, S::Error> {
    if !value.is_finite() {
        out.serialize_none()
    } else if value.fract() == 0.0 && value.abs() < 9e15 {
        out.serialize_i64(*value as i64)
    } else {
        out.serialize_f64(*value)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdlePolicy {
    #[serde(serialize_with = "js_number")]
    pub remove_after_days: f64,
    #[serde(serialize_with = "js_number")]
    pub slim_after_hours: f64,
}

pub const DEFAULT_IDLE_POLICY: IdlePolicy = IdlePolicy { remove_after_days: 7.0, slim_after_hours: 24.0 };

/// The flags, then the environment, then the default. Slimming never waits longer than removal.
pub fn idle_policy_from(argv: &[String], env: Env) -> IdlePolicy {
    let pick = |flag: &str, name: &str, fallback: f64| {
        let after_flag = argv.iter().position(|a| a == flag).and_then(|at| argv.get(at + 1)).cloned();
        let numbers = [after_flag, env(name)].into_iter().flatten().filter_map(|raw| raw.trim().parse::<f64>().ok());
        numbers.into_iter().find(|n| n.is_finite() && *n > 0.0).unwrap_or(fallback)
    };
    let remove_after_days = pick("--idle-days", "TOPICS_WORKTREE_IDLE_DAYS", DEFAULT_IDLE_POLICY.remove_after_days);
    let slim = pick("--slim-hours", "TOPICS_WORKTREE_SLIM_HOURS", DEFAULT_IDLE_POLICY.slim_after_hours);
    IdlePolicy { remove_after_days, slim_after_hours: slim.min(remove_after_days * 24.0) }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SkipReason {
    MainCheckout,
    Locked,
    MissingFolder,
    GitUnreadable,
    OpenProcess,
    ProcessProbeFailed,
    RecentlyActive,
    UncommittedChanges,
    UntrackedFiles,
    CardProbeFailed,
    ActiveCard,
    NotOnOrigin,
    OwnIgnoredFile,
    NotFullySaved,
}

impl SkipReason {
    pub fn as_str(self) -> &'static str {
        match self {
            SkipReason::MainCheckout => "main-checkout",
            SkipReason::Locked => "locked",
            SkipReason::MissingFolder => "missing-folder",
            SkipReason::GitUnreadable => "git-unreadable",
            SkipReason::OpenProcess => "open-process",
            SkipReason::ProcessProbeFailed => "process-probe-failed",
            SkipReason::RecentlyActive => "recently-active",
            SkipReason::UncommittedChanges => "uncommitted-changes",
            SkipReason::UntrackedFiles => "untracked-files",
            SkipReason::CardProbeFailed => "card-probe-failed",
            SkipReason::ActiveCard => "active-card",
            SkipReason::NotOnOrigin => "not-on-origin",
            SkipReason::OwnIgnoredFile => "own-ignored-file",
            SkipReason::NotFullySaved => "not-fully-saved",
        }
    }
}

/// The open card that uses a worktree.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActiveCard {
    Free,
    Held(String),
    /// The database did not answer: never "free".
    Unknown,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdleFacts {
    pub is_main: bool,
    pub locked: bool,
    pub exists: bool,
    /// False when any question to git failed.
    pub git_ok: bool,
    pub dirty: bool,
    pub untracked: bool,
    pub in_main: bool,
    pub same_as_origin: bool,
    /// Commits that exist nowhere else.
    pub unpublished: bool,
    pub last_activity_ms: f64,
    /// `None` when the probe failed.
    pub open_process: Option<bool>,
    pub active_card: ActiveCard,
    /// `None` when it was not asked.
    pub own_ignored: Option<OwnIgnored>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "action", rename_all = "lowercase")]
pub enum IdleDecision {
    /// Commits that exist nowhere else: only reported.
    Flag,
    Skip { reason: SkipReason },
    /// `blocked`: why it is not removed, when it is old enough.
    Slim { blocked: Option<SkipReason> },
    Remove,
}

pub fn decide_idle(f: &IdleFacts, now_ms: i64, policy: &IdlePolicy) -> IdleDecision {
    use SkipReason::*;
    let skip = |reason| IdleDecision::Skip { reason };
    if f.is_main {
        return skip(MainCheckout);
    }
    if f.locked {
        return skip(Locked);
    }
    if !f.exists {
        return skip(MissingFolder);
    }
    if !f.git_ok {
        return skip(GitUnreadable);
    }
    if f.unpublished {
        return IdleDecision::Flag;
    }
    match f.open_process {
        None => return skip(ProcessProbeFailed),
        Some(true) => return skip(OpenProcess),
        Some(false) => {}
    }
    let idle = now_ms as f64 - f.last_activity_ms;
    if idle < policy.slim_after_hours * HOUR_MS as f64 {
        return skip(RecentlyActive);
    }
    if idle < policy.remove_after_days * DAY_MS as f64 {
        return IdleDecision::Slim { blocked: None };
    }
    match removal_blocker(f) {
        None => IdleDecision::Remove,
        blocked => IdleDecision::Slim { blocked },
    }
}

fn removal_blocker(f: &IdleFacts) -> Option<SkipReason> {
    if f.dirty {
        return Some(SkipReason::UncommittedChanges);
    }
    if f.untracked {
        return Some(SkipReason::UntrackedFiles);
    }
    match f.active_card {
        ActiveCard::Unknown => return Some(SkipReason::CardProbeFailed),
        ActiveCard::Held(_) => return Some(SkipReason::ActiveCard),
        ActiveCard::Free => {}
    }
    if !f.same_as_origin && !f.in_main {
        return Some(SkipReason::NotOnOrigin);
    }
    match f.own_ignored {
        None | Some(OwnIgnored::Unreadable) => Some(SkipReason::GitUnreadable),
        Some(OwnIgnored::File(_)) => Some(SkipReason::OwnIgnoredFile),
        Some(OwnIgnored::None) => None,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeEntry {
    pub path: String,
    pub repo: String,
    pub branch: Option<String>,
    pub is_main: bool,
    pub locked: bool,
}

/// The worktrees of a repository, the main one first; empty when git does not answer.
pub fn list_worktrees(repo: &str) -> Vec<WorktreeEntry> {
    let (code, out) = quiet_git(repo, &["worktree", "list", "--porcelain"]);
    if code != 0 {
        return Vec::new();
    }
    let field = |block: &str, key: &str| block.lines().find_map(|l| l.strip_prefix(key)?.strip_prefix(' ').map(str::to_owned));
    let blocks: Vec<&str> = out.split("\n\n").filter(|b| !b.is_empty()).collect();
    let main = blocks.first().and_then(|b| field(b, "worktree")).unwrap_or_else(|| repo.to_owned());
    let entry = |(at, block): (usize, &&str)| {
        Some(WorktreeEntry {
            path: field(block, "worktree")?,
            repo: main.clone(),
            branch: field(block, "branch").map(|b| b.strip_prefix("refs/heads/").unwrap_or(&b).to_owned()),
            is_main: at == 0,
            locked: block.lines().any(|l| l == "locked" || l.starts_with("locked ")),
        })
    };
    blocks.iter().enumerate().filter_map(entry).collect()
}

/// What the caller knows beside git.
pub trait IdleHost {
    fn active_card(&self, path: &str, branch: Option<&str>) -> ActiveCard;
    /// A merged pull request with this very tip.
    fn landed_by_pr(&self, _branch: &str, _tip: &str, _repo: &str) -> bool {
        false
    }
    fn own_ignored(&self, path: &str, repo: &str) -> OwnIgnored;
}

fn commit_of(cwd: &str, reference: &str) -> Option<String> {
    let (code, out) = quiet_git(cwd, &["rev-parse", "--verify", "-q", &format!("{reference}^{{commit}}")]);
    (code == 0 && !out.is_empty()).then_some(out)
}

fn is_ancestor(cwd: &str, a: &str, b: &str) -> bool {
    quiet_git(cwd, &["merge-base", "--is-ancestor", a, b]).0 == 0
}

/// `open_paths`: `None` when the probe failed.
pub fn collect_idle_facts(e: &WorktreeEntry, host: &dyn IdleHost, open_paths: Option<&[String]>, now_ms: i64, policy: &IdlePolicy) -> IdleFacts {
    let base = IdleFacts {
        is_main: e.is_main,
        locked: e.locked,
        exists: Path::new(&e.path).exists(),
        git_ok: false,
        dirty: false,
        untracked: false,
        in_main: false,
        same_as_origin: false,
        unpublished: false,
        last_activity_ms: now_ms as f64,
        open_process: None,
        active_card: ActiveCard::Unknown,
        own_ignored: None,
    };
    if e.is_main || e.locked || !base.exists {
        return base;
    }
    let (code, git_dir) = quiet_git(&e.path, &["rev-parse", "--absolute-git-dir"]);
    if code != 0 {
        return base;
    }
    // Trimmed as in Bun: a first line " M file" loses its space, so that file is
    // still a change but its date is not read.
    let (code, status) = quiet_git(&e.path, &["status", "--porcelain=v1", "--untracked-files=normal"]);
    if code != 0 {
        return base;
    }
    let lines: Vec<&str> = status.split('\n').filter(|l| !l.is_empty()).collect();
    let unquoted = |path: &str| {
        let path = path.strip_prefix('"').unwrap_or(path);
        path.strip_suffix('"').unwrap_or(path).to_owned()
    };
    let untracked = lines.iter().filter_map(|l| l.strip_prefix("?? ")).any(|p| !is_worktree_junk(&unquoted(p)));
    let changes: Vec<&str> = lines.iter().filter(|l| !l.starts_with("?? ")).copied().collect();
    let dirty = !real_dirt_paths(&changes.join("\n")).is_empty();
    let commit_seconds = quiet_git(&e.path, &["log", "-1", "--format=%ct", "HEAD"]).1.parse::<f64>().unwrap_or(0.0);
    let touched = real_dirt_paths(&lines.join("\n"));
    let dates = touched.iter().take(200).map(|p| mtime_ms(&Path::new(&e.path).join(p)));
    let last_activity_ms = dates.fold((commit_seconds * 1000.0).max(mtime_ms(&Path::new(&git_dir).join("logs/HEAD"))), f64::max);
    // An unknown HEAD is never read as "in main".
    let Some(head) = commit_of(&e.path, "HEAD") else { return base };
    let in_main = ["refs/remotes/origin/main", "refs/heads/main"].iter().any(|m| commit_of(&e.path, m).is_some() && is_ancestor(&e.path, &head, m));
    let branch = e.branch.as_deref().filter(|b| !b.is_empty());
    let origin = branch.and_then(|b| commit_of(&e.path, &format!("refs/remotes/origin/{b}")));
    let same_as_origin = origin.as_deref() == Some(head.as_str());
    let on_origin = same_as_origin || origin.is_some_and(|tip| is_ancestor(&e.path, &head, &tip));
    let unpublished = !in_main && !on_origin && !branch.is_some_and(|b| host.landed_by_pr(b, &head, &e.repo));
    let names = [e.path.clone(), real_text(&e.path)];
    let mut facts = IdleFacts {
        git_ok: true,
        dirty,
        untracked,
        in_main,
        same_as_origin,
        unpublished,
        last_activity_ms,
        open_process: open_paths.map(|open| open_inside(open, &names)),
        active_card: host.active_card(&e.path, e.branch.as_deref()),
        // Asked only when it is the last thing in the way: it is the slow question.
        own_ignored: Some(OwnIgnored::None),
        ..base
    };
    facts.own_ignored = (decide_idle(&facts, now_ms, policy) == IdleDecision::Remove).then(|| host.own_ignored(&e.path, &e.repo));
    facts
}

/// Statuses under which a card still needs its worktree.
pub const ACTIVE_CARD_STATUSES: [&str; 4] = ["backlog", "todo", "in_progress", "review"];

fn is_active(status: TaskStatus, archived: bool) -> bool {
    !archived && status != TaskStatus::Done
}

/// The open card of a worktree, by its row or by its delivery branch.
pub fn active_card_over(db: &Db, ports: &dyn WorktreePorts, path: &str, branch: Option<&str>) -> ActiveCard {
    let real = real_text(path);
    let rows = db.read_blocking(|c| {
        c.prepare("SELECT id FROM worktrees WHERE abs_path IN (?, ?)")?.query_map([path, &real], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()
    });
    let Ok(rows) = rows else { return ActiveCard::Unknown };
    for id in rows {
        match ports.task_of(&id) {
            Err(_) => return ActiveCard::Unknown,
            Ok(Some(task)) if is_active(task.status, task.archived) => return ActiveCard::Held(task.task_id),
            Ok(_) => {}
        }
    }
    let Some(branch) = branch.filter(|b| !b.is_empty()) else { return ActiveCard::Free };
    let by_branch = db.read_blocking(|c| {
        c.query_row(
            "SELECT id FROM tasks WHERE delivery_branch = ? AND status IN ('backlog','todo','in_progress','review') AND COALESCE(archived, 0) = 0 LIMIT 1",
            [branch],
            |r| r.get::<_, String>(0),
        )
        .optional()
    });
    // An older database has no `delivery_branch`: the row is the only link.
    by_branch.ok().flatten().map_or(ActiveCard::Free, ActiveCard::Held)
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[test]
    fn the_cargo_variable_wins_when_the_file_is_there() {
        let here = std::env::current_exe().unwrap().to_string_lossy().into_owned();
        let env = |cargo: String| move |name: &str| (name == "CARGO").then(|| cargo.clone());
        assert_eq!(resolve_cargo(&env(here.clone())), Some(here.clone()));
        assert_ne!(resolve_cargo(&env("/no/such/cargo".into())), Some("/no/such/cargo".into()));
    }
}
