//! `native/server-landing` in the server without Bun.
//!
//! One [`LandingHost`] implements the ports of the automatic merge and the
//! questions about branches. A method either calls the public service of the
//! crate that owns it, or answers `not wired: <crate>::<function>`. An error
//! always stops a land: it never merges and never deletes.
//!
//! In the registry: [`LandingDesk`], what the rest of the server asks about lands.
//! [`records`] is what the other wirings call for the landing columns of a card;
//! `sweeps` holds the timers.
//!
//! `enqueueLand`, `landDirect`, `tryAutoLand` and the sweep of the review cards
//! run through `server-landing::flow::Flow` (`flow.rs`). Refused at the desk,
//! before anything is written:
//! - a card whose turn may be live (nothing here cuts it);
//! - a board with a CI phase (its land is the pull request one, so no card is
//!   entered in the phase, which only sends red cards back);
//! - a repository whose origin is a server: the pull request land and GitHub's
//!   merge queue (`server-review::api::ci::Gh` as `server-landing::GithubPulls`,
//!   `card-pull-request.ts`) are not wired;
//! - `measure_node_delivery` (it says what it misses).
//!
//! The pre-review gate and its delivery rounds are in `checks.rs` and
//! `server-landing::flow`.
//!
//! The automatic land also leaves a card somebody took, and a quiet copy lands
//! nothing on its own.
//!
//! A landed card keeps its worktree and its branch: nobody can tell who is in them.
//!
//! No route: `POST|GET /api/boards/:projectId/tasks/:taskId/land` are in
//! `server-tasks-api`.
//!
//! Armed: the production checkout check, the landing audit, the merged pull
//! requests, the unpushed lands and the auto-land sweep.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use axum::Router;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_core::{dirs, Ctx};
use topics_server_attention::api::{merge_message_refused, neutralize_refused_merge_message};
use topics_server_attention::ports::{GitOutput as HookGit, HookOutput, PrePushRunner};
use topics_server_fleet::api::processes::{run_bounded, SpawnOptions};
use topics_server_landing::api::{CommitStatus, Flow, LandRunOpts, LandingTicket, LegRequest};
use topics_server_landing::ports::flow::{CheckoutRef, ChecksLeg};
use topics_server_landing::auto_merge::{
    declared_delivery_for, req_id_collisions, AutoMergeResult, BuildOutcome, DeclaredTask, LandSkipCode, MergePorts, ProjectScripts, RealignOutcome, RunnerGit,
    SigningRunner, SpecText, TaskAutoMerge, TaskMergeTarget,
};
use topics_server_landing::github::landing_last_look::last_look;
use topics_server_landing::github::merge_queue::MergeQueue;
use topics_server_landing::history::land_attribution_gate::find_or_resign_violations;
use topics_server_landing::history::task_landing_content_proof;
use topics_server_landing::history::delivery_branch_ref::{self as branch_ref, resolve_delivery_branch, DeliveryBranchDeps, DeliveryBranchRef};
use topics_server_landing::history::land_carry::{advance_live_checkout, photograph_work, precheck_live_checkout, AdvanceResult, RefusalCode};
use topics_server_landing::history::land_merge_undo::{self, undo_land_merge};
use topics_server_landing::history::merged_pr_proof::{fetch_merged_pull_requests, merged_pull_request_carries, BranchPullRequest, PullRequestState};
use topics_server_landing::history::Git;
use topics_server_landing::ports::*;
use topics_server_landing::ports::history::{LandText, RepoReads};
use topics_server_landing::records::path::{last_approval_at, last_forced_approval_at};
use topics_server_landing::records::queue::LandingQueue;
use topics_server_review::api::ci::{github_gate, github_lane, is_github_call, repo_from_remote, QUEUE_FULL_CODE};
use topics_server_shared::server::{project_scripts, quiet_mode::is_quiet_mode, subagent_store::subagent_branches_of};
use topics_server_shared::services::project_path_resolver::{build_project_candidates, resolve_project_path, AliasPathFinder, ProjectCandidate};
use topics_server_shared::shared::spec_duplicate_ids as spec;
use topics_server_shared::shared::migration_numbers;
use topics_server_system_around::integrations::ports::{CollisionRules, Git as UndoGit, GitOut, SpecDoc};
use topics_server_system_around::integrations::{change_undone, realign_collisions};
use topics_server_tasks::side::cards::branches::{card_own_branches_of, CardBranches, OwnBranchWiring};
use topics_server_tasks::side::cards::worktree_discard;
use topics_server_worktrees::api as trees;
use topics_server_worktrees::ports::BranchPorts;

use super::tasks::Board;
use crate::App;

mod capture;
mod checks;
mod flow;
mod live;
pub(super) mod records;
mod sweeps;

/// What a repository with a remote origin meets.
const NOT_PULLS: &str = "GitHub's pull request and merge queue land (server-review::api::ci::Gh as server-landing::ports::GithubPulls)";
const NOT_INSTALL: &str = "server-worktrees::installWorktreeDeps for a node checkout";

fn not_wired(what: &str) -> String {
    format!("not wired: {what}")
}

// ---- the runner ----

/// `lib/bounded-spawn.ts` for the blocking code of the landing: the fleet's
/// bounded spawn (deadline, process group) behind the GitHub gate of review.
#[derive(Default)]
pub(crate) struct BoundedRunner {
    /// Added to every program's environment. Empty outside the tests.
    extra: Mutex<Vec<(String, String)>>,
}

impl BoundedRunner {
    fn extra(&self) -> Vec<(String, String)> {
        self.extra.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    #[cfg(test)]
    pub(crate) fn set_env(&self, name: &str, value: &str) {
        self.extra.lock().unwrap_or_else(|p| p.into_inner()).push((name.into(), value.into()));
    }

    /// Where `bin` is on the `PATH` the programs are started with.
    fn which(&self, bin: &str) -> Option<String> {
        let added = self.extra().into_iter().rev().find(|(k, _)| k == "PATH").map(|(_, v)| v);
        let path = added.map(Into::into).or_else(|| std::env::var_os("PATH"))?;
        std::env::split_paths(&path).map(|dir| dir.join(bin)).find(|p| p.is_file()).map(|p| p.to_string_lossy().into_owned())
    }
}

/// The fleet's spawn is async and the landing blocks: its own small runtime,
/// entered from a thread of its own, so a call works from any caller.
fn spawner() -> Option<&'static tokio::runtime::Runtime> {
    static RUNTIME: OnceLock<Option<tokio::runtime::Runtime>> = OnceLock::new();
    RUNTIME.get_or_init(|| tokio::runtime::Builder::new_multi_thread().worker_threads(1).thread_name("landing-spawn").enable_all().build().ok()).as_ref()
}

impl Runner for BoundedRunner {
    fn run(&self, command: &Command<'_>) -> Output {
        let failed = |why: &str| Output { code: 1, stdout: String::new(), stderr: why.to_string() };
        let Some(runtime) = spawner() else { return failed("no runtime to start a program") };
        let argv: Vec<String> = command.argv.iter().map(|a| a.to_string()).collect();
        let extra = self.extra();
        let added = !extra.is_empty() || !command.env.is_empty();
        let env = added.then(|| {
            let own = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)));
            own.chain(extra).chain(command.env.iter().map(|(k, v)| (k.to_string(), v.to_string()))).collect()
        });
        let options = SpawnOptions {
            cwd: command.cwd.map(PathBuf::from),
            env,
            stdin_data: command.stdin.map(|s| s.as_bytes().to_vec()),
            timeout: if command.timeout.is_zero() { timeouts::QUERY } else { command.timeout },
            grace: None,
        };
        let run = async {
            if is_github_call(&argv) {
                if let Err(why) = github_gate().acquire(github_lane(&argv)).await {
                    return Output { code: QUEUE_FULL_CODE as i32, stdout: String::new(), stderr: why };
                }
            }
            let result = run_bounded(&argv, options).await;
            if result.spawn_failed {
                return failed(result.spawn_error.as_deref().unwrap_or("the program could not start"));
            }
            let code = if result.timed_out { 124 } else { result.exit_code.unwrap_or(1) };
            Output { code, stdout: result.stdout, stderr: result.stderr }
        };
        std::thread::scope(|scope| scope.spawn(|| runtime.block_on(run)).join()).unwrap_or_else(|_| failed("the run stopped"))
    }
}

// ---- the ports of the automatic merge ----

#[derive(Clone)]
pub(crate) struct LandingHost {
    ctx: Ctx,
    /// Weak: the desk holding this host lives in the registry of the app.
    app: Weak<App>,
    runner: Arc<BoundedRunner>,
    /// The lanes of the lands run on plain threads.
    runtime: tokio::runtime::Handle,
}

fn project_path(db: &Connection, project_id: &str) -> topics_server_core::rusqlite::Result<Option<String>> {
    db.query_row("SELECT path FROM projects WHERE id = ?1", [project_id], |r| r.get(0)).optional()
}

struct Folders;

impl topics_server_shared::ports::BoardIds for Folders {
    fn project_id_for_path(&self, path: &str) -> String {
        topics_server_usage::projects::project_id_for_path(path)
    }
}

/// The strings of one column, empty ones left out.
fn column(db: &Connection, sql: &str) -> topics_server_core::rusqlite::Result<Vec<String>> {
    let mut query = db.prepare(sql)?;
    let rows = query.query_map([], |r| r.get::<_, Option<String>>(0))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?.into_iter().flatten().filter(|s| !s.is_empty()).collect())
}

impl LandingHost {
    /// `buildProjectCandidates`: registered projects, the workspace folders, then
    /// the folders topics and terminals already name.
    fn candidates(&self) -> Answer<Vec<ProjectCandidate>> {
        let registered = self.read(|db| {
            let mut query = db.prepare("SELECT path, id FROM projects WHERE archived = 0 ORDER BY updated_at DESC")?;
            let rows = query.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            rows.collect::<Result<Vec<_>, _>>()
        })?;
        // Two sources, each best effort on its own.
        let mut extra = self.read(|db| column(db, "SELECT DISTINCT project_path FROM topics")).unwrap_or_default();
        extra.extend(self.read(|db| column(db, "SELECT DISTINCT cwd FROM terminal_sessions")).unwrap_or_default());
        Ok(build_project_candidates(&registered, &self.ctx.data_dir.join("workspace").to_string_lossy(), &extra))
    }

    /// Board id to checkout.
    fn board_path(&self, candidates: &[ProjectCandidate], board_project_id: &str) -> Option<String> {
        let mut finder = AliasPathFinder::new(&self.ctx.home.to_string_lossy());
        resolve_project_path(&Folders, board_project_id, candidates, |path| finder.alias_paths_of(path)).map(|c| c.path)
    }

    fn board(&self) -> Answer<Arc<Board>> {
        match self.app.upgrade().and_then(|app| app.services.find::<Board>()) {
            Some(board) => Ok(board),
            None => Err(Thrown(not_wired("server-tasks (no board)"))),
        }
    }

    /// `worktreeRootDir()`.
    fn worktree_root(&self) -> PathBuf {
        topics_server_native_agent::host::facts::worktree_root(&self.ctx.db).into()
    }

    fn read<T>(&self, query: impl FnOnce(&Connection) -> topics_server_core::rusqlite::Result<T>) -> Answer<T> {
        self.ctx.db.read_blocking(query).map_err(|e| Thrown(e.to_string()))
    }

    fn git(&self) -> Git<'_> {
        Git::land(self.runner.as_ref())
    }

    /// `None` when the card is unknown or unreadable.
    fn worktree_of(&self, task_id: &str) -> Answer<Option<topics_server_review::api::preview::PreviewWorktree>> {
        let host = super::review::hostname();
        self.read(|db| super::review::card_worktree(db, task_id, host.as_deref()))
    }
}

impl MergeCard for LandingHost {
    fn resolve_task_merge(&self, task_id: &str) -> Answer<Option<TaskMergeTarget>> {
        let Some(worktree) = self.worktree_of(task_id)? else { return Ok(None) };
        let Some(branch) = worktree.branch_name.filter(|b| worktree.mode == "branch" && !b.is_empty()) else { return Ok(None) };
        let Some(repo_path) = self.read(|db| project_path(db, &worktree.project_id))?.filter(|p| !p.is_empty()) else { return Ok(None) };
        let default_branch = trees::integration_branch(Path::new(&repo_path));
        Ok(Some(TaskMergeTarget { repo_path, branch, default_branch }))
    }
    fn default_branch_of(&self, repo: &str) -> Answer<String> {
        Ok(trees::integration_branch(Path::new(repo)))
    }
    fn declared_delivery(&self, task_id: &str) -> Answer<Option<DeclaredDelivery>> {
        let read = |db: &Connection| {
            db.query_row("SELECT project_id, delivery_branch, prior_branch, past_delivery_branches FROM tasks WHERE id = ?1", [task_id], |r| {
                Ok(DeclaredTask {
                    project_id: r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                    delivery_branch: r.get(1)?,
                    prior_branch: r.get(2)?,
                    past_delivery_branches: r.get::<_, Option<String>>(3)?.map(|all| all.split_whitespace().map(str::to_string).collect()),
                })
            })
            .optional()
        };
        let Some(task) = self.read(read)? else { return Ok(None) };
        // A checkout that cannot be resolved is said by the land, not guessed.
        let repo_path = self.candidates().map_err(|e| eprintln!("[land] checkout non risolto per {task_id} {}", e.0)).ok(); // allow-italian: the line Bun logs
        let repo_path = repo_path.and_then(|all| self.board_path(&all, &task.project_id));
        declared_delivery_for(self, &task, repo_path).map(Some)
    }
    fn own_branches(&self, task_id: &str) -> Answer<Vec<String>> {
        let board = self.board()?;
        let card = board.read(|svc| svc.get(task_id, None)).map_err(|e| Thrown(e.to_string()))?;
        let card: Option<CardBranches> = card.and_then(|found| serde_json::to_value(found.task).and_then(serde_json::from_value).ok());
        let attempts = self.read(|db| {
            let mut query = db.prepare("SELECT branch FROM task_attempts WHERE task_id = ?1 ORDER BY idx")?;
            let rows = query.query_map([task_id], |r| r.get::<_, Option<String>>(0))?;
            rows.collect::<Result<Vec<_>, _>>()
        })?;
        let worktree_branch = self.worktree_of(task_id)?.and_then(|w| w.branch_name);
        self.read(|db| {
            let session_key = |topic: &str| db.query_row("SELECT session_key FROM topics WHERE id = ?1", [topic], |r| r.get::<_, Option<String>>(0)).ok().flatten();
            let children = |key: &str| subagent_branches_of(db, key).into_iter().map(Some).collect();
            Ok(card_own_branches_of(OwnBranchWiring { card, attempt_branches: attempts, worktree_branch, session_key_of_topic: &session_key, child_branches_of: &children }))
        })
    }
    fn approved_at(&self, task_id: &str) -> Answer<Option<String>> {
        self.read(|db| Ok(last_approval_at(db, task_id)))
    }
    fn forced_at(&self, task_id: &str) -> Answer<Option<String>> {
        self.read(|db| Ok(last_forced_approval_at(db, task_id)))
    }
}

impl GitIdentity for LandingHost {
    fn env_for(&self, cwd: &str) -> Vec<(String, String)> {
        topics_server_files::exec::identity_env(Path::new(cwd))
    }
}

impl Checkouts for LandingHost {
    fn landing_base(&self, repo: &str, main: &str) -> Answer<LandingBase> {
        let base = trees::resolve_landing_base(self, Path::new(repo), main);
        Ok(LandingBase { reference: base.reference, stale: base.stale, fetch_error: Some(base.fetch_error).filter(|e| !e.is_empty()) })
    }
    fn scratch_dir(&self, kind: &str) -> Answer<String> {
        let kind = match kind {
            "land" => trees::ScratchKind::Land,
            "realign" => trees::ScratchKind::Realign,
            other => return Err(Thrown(format!("unknown scratch kind '{other}'"))),
        };
        Ok(trees::scratch_dir(kind, &self.worktree_root()).to_string_lossy().into_owned())
    }
    fn scratch_id(&self, parts: &[&str]) -> Answer<String> {
        Ok(trees::scratch_id(parts))
    }
    /// `discardWorktree`, and only of a throwaway checkout of the landing: any
    /// other folder is refused.
    fn discard(&self, repo: &str, path: &str) -> Answer<()> {
        let scratch = self.worktree_root().join("_scratch");
        let path = Path::new(path);
        let inside = path.strip_prefix(&scratch).is_ok_and(|rest| rest.components().count() > 0 && rest.components().all(|c| matches!(c, std::path::Component::Normal(_))));
        if !inside {
            return Err(Thrown(format!("refused to discard '{}': it is not a throwaway checkout of the landing", path.display())));
        }
        let git = |repo: &Path, args: &[&str]| {
            trees::run_git(repo, args, Vec::new(), trees::LONG);
        };
        let repo = Some(Path::new(repo)).filter(|r| !r.as_os_str().is_empty());
        worktree_discard::discard_worktree(&git, repo, path, &worktree_discard::delete_tree);
        Ok(())
    }
    fn registration_lost(&self, path: &str) -> Answer<bool> {
        Ok(topics_server_worktrees::api::worktree_registration_lost(Path::new(path)))
    }
    fn has_no_git(&self, path: &str) -> Answer<bool> {
        Ok(topics_server_worktrees::api::worktree_has_no_git(Path::new(path)))
    }
    fn is_own_git_root(&self, path: &str) -> Answer<bool> {
        Ok(topics_server_worktrees::api::is_own_git_root(Path::new(path), false))
    }
    fn real_dirt_paths(&self, porcelain: &str) -> Answer<Vec<String>> {
        Ok(topics_server_worktrees::api::real_dirt_paths(porcelain))
    }
}

fn own_commits<'a>(main: &'a str, others: Option<&'a [String]>, own_refs: &'a [String], own_ref_prefixes: &'a [String]) -> trees::OwnCommitsOptions<'a> {
    trees::OwnCommitsOptions { main_ref: main, others, own_refs, own_ref_prefixes }
}

fn status_of(status: trees::CommitStatus) -> CommitStatus {
    match status {
        trees::CommitStatus::Gone => CommitStatus::Gone,
        trees::CommitStatus::Merged => CommitStatus::Merged,
        trees::CommitStatus::Unmerged => CommitStatus::Unmerged,
        trees::CommitStatus::Empty => CommitStatus::Empty,
        trees::CommitStatus::Reverted => CommitStatus::Reverted,
    }
}

impl CommitFacts for LandingHost {
    fn is_plain_branch(&self, name: &str) -> Answer<bool> {
        Ok(trees::is_plain_branch_name(name))
    }
    fn carried_branch(&self, delivery: Option<&str>, prior: Option<&str>) -> Answer<Option<String>> {
        Ok(trees::carried_branch(delivery, prior, &HashSet::new()).map(str::to_string))
    }
    fn commit_is_in(&self, repo: &str, sha: &str, reference: &str) -> Answer<Option<bool>> {
        Ok(trees::commit_is_in(Path::new(repo), sha, reference))
    }
    fn commit_status(&self, repo: &str, sha: &str, main: &str) -> Answer<CommitStatus> {
        Ok(status_of(trees::commit_status_from_repo(self, Path::new(repo), Some(sha), main)))
    }
    fn content_is_on_main(&self, repo: &str, reference: &str, main: &str) -> Answer<bool> {
        Ok(trees::branch_content_is_on_main(Path::new(repo), reference, main))
    }
    fn content_was_on_main(&self, repo: &str, reference: &str, main: &str) -> Answer<bool> {
        Ok(trees::branch_content_was_on_main(self, Path::new(repo), reference, main))
    }
    fn other_local_branches(&self, repo: &str, branch: &str, main: &str, refs: &[String], prefixes: &[String]) -> Answer<Option<Vec<String>>> {
        Ok(trees::other_local_branches(Path::new(repo), branch, &own_commits(main, None, refs, prefixes)))
    }
    fn count_own_commits(&self, repo: &str, branch: &str, main: &str, others: &[String]) -> Answer<Option<i64>> {
        let count = trees::count_own_commits(Path::new(repo), branch, &own_commits(main, Some(others), &[], &[]));
        Ok(count.and_then(|n| i64::try_from(n).ok()))
    }
    fn landed_merge_exists(&self, repo: &str, task_id: &str, main: &str) -> Answer<bool> {
        let board = self.board()?;
        Ok(topics_server_tasks::side::runs::diff_range::landed_merge_range(&*board, repo, task_id, Some(main)).is_some())
    }
    fn migration_collision(&self, repo: &str, branch: &str, main: &str) -> Answer<Option<String>> {
        realign_collisions::migration_number_collision(self, &Collisions::default(), repo, branch, main).map_err(Thrown)
    }
    fn spec_id_collision(&self, cwd: &str, reference: &str, main: &str) -> Answer<Option<String>> {
        let rules = Collisions::default();
        let found = realign_collisions::spec_id_collision(self, &rules, cwd, reference, main).map_err(Thrown)?;
        match rules.failed.into_inner() {
            Some(error) => Err(Thrown(error)),
            None => Ok(found),
        }
    }
    fn manifest_out_of_order(&self, manifest: &str) -> Answer<bool> {
        Ok(topics_server_system_around::housekeeping::manifest_order::manifest_out_of_order(manifest))
    }
}

fn occurrence_out(o: spec::RequirementOccurrence) -> RequirementOccurrence {
    RequirementOccurrence { id: o.id, title: o.title, id_start: o.id_start, id_end: o.id_end, heading_line: o.heading_line }
}

/// `server-system-around::integrations::CollisionRules`: the requirement id rule of
/// the landing and the migration numbers of `server-shared`.
#[derive(Default)]
struct Collisions {
    /// A rule that could not be applied is no "no collision".
    failed: std::cell::RefCell<Option<String>>,
}

impl CollisionRules for Collisions {
    fn req_id_collisions(&self, main_specs: &[SpecDoc], change_specs: &[SpecDoc]) -> Vec<String> {
        let texts = |docs: &[SpecDoc]| docs.iter().map(|d| (d.path.clone(), d.text.clone())).collect::<Vec<_>>();
        let (main, changes) = (texts(main_specs), texts(change_specs));
        fn borrowed(docs: &[(String, String)]) -> Vec<SpecText<'_>> {
            docs.iter().map(|(path, text)| SpecText { path, text }).collect()
        }
        req_id_collisions(&borrowed(&main), &borrowed(&changes)).unwrap_or_else(|error| {
            *self.failed.borrow_mut() = Some(error);
            Vec::new()
        })
    }
    fn migrations_dir(&self) -> String {
        migration_numbers::MIGRATIONS_DIR.to_string()
    }
    fn number_collisions(&self, mine: &[String], base: &[String]) -> Vec<(i64, Vec<String>)> {
        // Migration counters are small whole numbers.
        migration_numbers::find_number_collisions(mine, base).into_iter().map(|c| (c.version as i64, c.files)).collect()
    }
}

impl SpecIds for LandingHost {
    fn plan_duplicate_ids(&self, merged: &str, main: Option<&str>) -> Answer<Vec<DuplicatePlan>> {
        let plans = spec::plan_duplicate_ids(merged, main).into_iter().map(|plan| match plan {
            spec::DuplicatePlan::Renumber { id, new_id, branch_occurrence } => DuplicatePlan::Renumber { id, new_id, branch_occurrence: occurrence_out(branch_occurrence) },
            spec::DuplicatePlan::Ambiguous { id, free_id } => DuplicatePlan::Ambiguous { id, free_id },
        });
        Ok(plans.collect())
    }
    fn apply_renumber(&self, text: &str, o: &RequirementOccurrence, new_id: &str) -> Answer<String> {
        let o = spec::RequirementOccurrence { id: o.id.clone(), title: o.title.clone(), id_start: o.id_start, id_end: o.id_end, heading_line: o.heading_line.clone() };
        Ok(spec::apply_renumber(text, &o, new_id))
    }
    fn rewrite_references(&self, text: &str, old_id: &str, new_id: &str, owned: &[usize], collapsed: &[usize]) -> Answer<Option<String>> {
        let lines = |all: &[usize]| all.iter().filter_map(|n| i64::try_from(*n).ok()).collect();
        let done = spec::rewrite_id_references(text, old_id, new_id, &lines(owned), &lines(collapsed));
        Ok((!done.ambiguous).then_some(done.text))
    }
}

impl ProjectTools for LandingHost {
    fn missing_package_manager(&self, dir: &str) -> Answer<Option<String>> {
        Ok(project_scripts::missing_package_manager(dir, |bin| self.runner.which(bin)))
    }
    fn run_script_argv(&self, dir: &str, args: &[&str]) -> Answer<Vec<String>> {
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        Ok(project_scripts::run_script_argv(Path::new(dir), &args))
    }
    fn install_dependencies(&self, dir: &str) -> Answer<InstallOutcome> {
        let app = self.app.upgrade().ok_or_else(|| Thrown("the server is closing".into()))?;
        let _inside = self.runtime.enter();
        let done = super::worktrees::install_deps(&app, Path::new(dir));
        let count = |n: usize| i64::try_from(n).ok();
        Ok(InstallOutcome { timed_out: done.timed_out, ok: count(done.ok), attempted: count(done.attempted) })
    }
    fn bundle_breakage(&self, dir: &str) -> Answer<Option<String>> {
        Ok(topics_server_system_around::housekeeping::bundle::bundle_breakage_reason(Path::new(dir)))
    }
}

/// Git and the `pre-push` hook for the question about a merge message.
impl PrePushRunner for LandingHost {
    fn git(&self, cwd: &Path, args: &[&str], timeout: Duration, identity: bool) -> HookGit {
        let cwd = cwd.to_string_lossy();
        let added = if identity { self.env_for(&cwd) } else { Vec::new() };
        let env: Vec<(&str, &str)> = added.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        let mut argv = vec!["git", "-C", &cwd];
        argv.extend_from_slice(args);
        let out = self.runner.run(&Command { argv: &argv, env: &env, timeout, ..Command::default() });
        HookGit { code: out.code, stdout: out.stdout, stderr: out.stderr }
    }
    fn hook(&self, cwd: &Path, argv: &[String], stdin: &str, timeout: Duration) -> HookOutput {
        let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
        let cwd = cwd.to_string_lossy();
        // A hook that could not start or ran past the deadline exits non zero here: refused.
        let out = self.runner.run(&Command { argv: &argv, cwd: Some(&cwd), stdin: Some(stdin), timeout, ..Command::default() });
        HookOutput { spawn_failed: false, exit_code: Some(out.code), stderr: out.stderr, spawn_error: None }
    }
}

impl MergeMessages for LandingHost {
    fn neutralize_refused(&self, cwd: &str, neutral: &str) -> Answer<bool> {
        Ok(neutralize_refused_merge_message(self, Path::new(cwd), neutral))
    }
    fn refused(&self, cwd: &str, parent: &str, message: &str) -> Answer<bool> {
        Ok(merge_message_refused(self, Path::new(cwd), parent, message))
    }
}

impl LandingHost {
    /// `owner/name` of the checkout's origin.
    fn repo(&self, cwd: &str) -> Answer<Got<String>> {
        let out = self.runner.git(cwd, &["remote", "get-url", "origin"], timeouts::QUERY);
        if out.code != 0 {
            return Ok(Err(out.stderr.trim().to_string()));
        }
        Ok(repo_from_remote(out.stdout.trim()).ok_or_else(|| "origin is not a GitHub repository".to_string()))
    }

    /// Is `origin` on a server, where a pull request may own the branch. A folder
    /// or `file://` is not. `Err`: git could not say, which is no "no".
    fn origin_is_remote(&self, cwd: &str) -> Result<bool, String> {
        let listed = self.runner.git(cwd, &["remote"], timeouts::QUERY);
        if listed.code != 0 {
            return Err(listed.stderr.trim().to_string());
        }
        if !listed.stdout.lines().any(|name| name.trim() == "origin") {
            return Ok(false);
        }
        let out = self.runner.git(cwd, &["remote", "get-url", "origin"], timeouts::QUERY);
        if out.code != 0 {
            return Err(out.stderr.trim().to_string());
        }
        let url = out.stdout.trim();
        if url.starts_with("file://") {
            return Ok(false);
        }
        // `scheme://…`, or the `host:path` of ssh: a colon before the first slash.
        // One letter before the colon is a Windows drive.
        let scp = url.split('/').next().and_then(|head| head.split_once(':')).is_some_and(|(host, _)| host.len() > 1);
        Ok(url.contains("://") || scp)
    }
}

impl QueueDoor for LandingHost {
    /// `None`: this port cannot re-enqueue.
    fn requeue_state(&self, _cwd: &str, _pr: u64) -> Answer<Option<Got<RequeueFacts>>> {
        Ok(None)
    }
    fn enqueue(&self, _cwd: &str, _id: &str, _head: &str) -> Answer<Got<String>> {
        Ok(Err(not_wired(NOT_PULLS)))
    }
    /// A hold and not an error: an error inside a land is answered with
    /// `git merge --abort` on the repository.
    fn merge_queue_hold(&self, repo: &str, _branch: &str, _tip: Option<&str>, _rearm: &Rearm<'_>) -> Answer<Option<QueueHold>> {
        let held = |reason: String| Some(QueueHold { code: LandSkipCode::PullRequestLandFailed, reason, note: None });
        Ok(match self.origin_is_remote(repo) {
            Ok(false) => None,
            Ok(true) => held(not_wired(NOT_PULLS)),
            Err(error) => held(format!("origin unreadable: {error}")),
        })
    }
    fn merged_of(&self, cwd: &str, branch: &str) -> Answer<Got<Vec<QueuedPullRequest>>> {
        let slug = match self.repo(cwd)? {
            Ok(slug) => slug,
            Err(why) => return Ok(Err(why)),
        };
        let got = fetch_merged_pull_requests(self.runner.as_ref(), cwd, &slug, branch, timeouts::QUERY);
        Ok(got.map(|pulls| {
            pulls
                .into_iter()
                .filter_map(|pr| {
                    Some(QueuedPullRequest {
                        number: u64::try_from(pr.number?).ok()?,
                        state: match pr.state {
                            PullRequestState::Merged => PullState::Merged,
                            PullRequestState::Closed => PullState::Closed,
                            PullRequestState::Open => PullState::Open,
                        },
                        merge_commit: pr.merge_commit,
                        head_ref_oid: pr.head_ref_oid,
                        armed: false,
                        dequeued: false,
                        dequeues: 0,
                        into_default: pr.into_default == Some(true),
                    })
                })
                .collect()
        }))
    }
}

fn advance(result: std::io::Result<AdvanceResult>) -> Answer<Advance> {
    Ok(match result.map_err(|e| Thrown(e.to_string()))? {
        Ok(kept) => Advance { ok: true, kept, ..Advance::default() },
        Err(refusal) => Advance {
            ok: false,
            kept: Vec::new(),
            code: Some(match refusal.code {
                RefusalCode::DirtyOverlap => LandSkipCode::DirtyOverlap,
                RefusalCode::UntrackedCollision => LandSkipCode::UntrackedCollision,
                RefusalCode::DirtyCheckout => LandSkipCode::DirtyCheckout,
            }),
            files: refusal.files,
            detail: refusal.detail,
        },
    })
}

/// The steps that only ask git are the crate's own; the pull request land
/// refuses.
impl LandingSteps for LandingHost {
    fn undo_merge(&self, merge: LandMerge<'_>) -> Answer<Option<String>> {
        let LandMerge { cwd, branch, default_branch, before, live } = merge;
        Ok(undo_land_merge(self.git(), &land_merge_undo::LandMerge { cwd, branch, default_branch, before, live }))
    }
    fn attribution(&self, repo: &str, branch: &str, base: &str, exclude: &[String]) -> Answer<AttributionReading> {
        let check = find_or_resign_violations(self.git(), self, repo, branch, base, exclude);
        let violations = check.violations.map(|all| all.into_iter().map(|v| AttributionViolation { sha: v.sha, why: v.why }).collect());
        Ok(AttributionReading { violations, new_tip: check.new_tip })
    }
    fn last_look(&self, look: LastLook<'_>) -> Answer<Option<LastLookStop>> {
        let wanted = look.before_merge.map(|ask| move |sha: &str| ask(Some(sha)).map_err(|thrown| thrown.0));
        let wanted = wanted.as_ref().map(|ask| ask as &dyn Fn(&str) -> Result<Option<String>, String>);
        let stop = last_look(self.runner.as_ref(), look.cwd, look.branch, look.pinned, wanted);
        Ok(stop.map(|stop| {
            let code = if stop.code == "auto-land-stopped" { LandSkipCode::AutoLandStopped } else { LandSkipCode::NotAsMeasured };
            LastLookStop { code, reason: stop.reason }
        }))
    }
    fn content_proof(&self, repo: &str, sha: &str, main: &str, task_id: &str) -> Answer<Option<OnMainProof>> {
        let proof = task_landing_content_proof::content_proof(Git::query(self.runner.as_ref()), self, repo, sha, main, task_id);
        Ok(proof.map(|p| OnMainProof { commit: p.commit, repo_path: p.repo_path }))
    }
    fn merged_pull_request_carries(&self, got: &Got<Vec<QueuedPullRequest>>, sha: &str, is_ancestor: IsAncestor<'_>) -> Answer<bool> {
        let pulls = got.as_ref().map_err(Clone::clone).map(|pulls| {
            let proof = |pr: &QueuedPullRequest| BranchPullRequest {
                number: i64::try_from(pr.number).ok(),
                state: match pr.state {
                    PullState::Merged => PullRequestState::Merged,
                    PullState::Closed => PullRequestState::Closed,
                    PullState::Open => PullRequestState::Open,
                },
                merge_commit: pr.merge_commit.clone(),
                head_ref_oid: pr.head_ref_oid.clone(),
                into_default: Some(pr.into_default),
            };
            pulls.iter().map(proof).collect()
        });
        // Git that breaks is no proof.
        Ok(merged_pull_request_carries(&pulls, sha, &|sha, head| is_ancestor(sha, head).unwrap_or(false)))
    }
    fn land_via_pull_request(&self, request: LandViaPrRequest<'_>) -> Answer<LandViaPr> {
        let failed = |reason: String| LandViaPr::Failed { reason, no_local_merge: true, own_red: false, conflict: false };
        Ok(match self.origin_is_remote(request.cwd) {
            Ok(false) => LandViaPr::NoPr,
            Ok(true) => failed(not_wired(NOT_PULLS)),
            Err(error) => failed(format!("origin unreadable: {error}")),
        })
    }
    fn requeue_note(&self, pr: u64, requeued: &Requeued) -> Answer<String> {
        Ok(topics_server_landing::github::land_via_pull_request::requeue_note(pr, requeued.why.as_deref()))
    }
    fn photograph_work(&self, cwd: &str, task_id: &str) -> Answer<Option<String>> {
        Ok(photograph_work(self.git(), self, cwd, task_id, topics_server_core::js::now_ms()))
    }
    fn precheck_live_checkout(&self, cwd: &str, theirs: &str) -> Answer<Advance> {
        advance(precheck_live_checkout(self.git(), cwd, theirs))
    }
    fn advance_live_checkout(&self, cwd: &str, target: &str) -> Answer<Advance> {
        advance(advance_live_checkout(self.git(), cwd, target))
    }
}

// ---- branches ----

impl BranchPorts for LandingHost {
    fn github_turn(&self) -> Result<(), String> {
        let runtime = spawner().ok_or("no runtime for the GitHub queue")?;
        let argv = vec!["git".to_string(), "fetch".to_string()];
        let turn = async { github_gate().acquire(github_lane(&argv)).await };
        std::thread::scope(|scope| scope.spawn(|| runtime.block_on(turn)).join()).unwrap_or_else(|_| Err("the GitHub queue stopped".into()))
    }
    fn change_undone_on(&self, repo: &Path, base: &str, tip: &str, main_ref: &str) -> Option<bool> {
        change_undone::change_undone_on(self, &repo.to_string_lossy(), base, tip, main_ref)
    }
    fn some_hunk_undone_on(&self, repo: &Path, base: &str, tip: &str, main_ref: &str, paths: &[String]) -> Option<bool> {
        change_undone::some_hunk_undone_on(self, &repo.to_string_lossy(), base, tip, main_ref, paths)
    }
    // The five below serve node checkouts and the project check, which nothing here runs.
    fn install_deps(&self, _checkout: &Path) -> Result<(), String> {
        Err(not_wired(NOT_INSTALL))
    }
    fn discard_worktree(&self, _repo: Option<&Path>, _path: &Path) {
        eprintln!("[landing] {}", not_wired("server-worktrees::discardWorktree for a node checkout"));
    }
    fn drop_registrations_of(&self, _repo: &Path, _path: &Path) {
        eprintln!("[landing] {}", not_wired("server-worktrees::dropRegistrationsOf"));
    }
    fn worktree_repo_of(&self, _path: &Path) -> Option<PathBuf> {
        eprintln!("[landing] {}", not_wired("server-worktrees::worktreeRepoOf"));
        None
    }
    fn scratch_dir(&self, kind: &str) -> PathBuf {
        self.worktree_root().join("_scratch").join(kind)
    }
    fn projects_inside_worktrees(&self, _rows: &[trees::ProjectRow], _root: Option<&Path>) -> Vec<String> {
        Vec::new()
    }
    fn log(&self, message: &str) {
        eprintln!("{message}");
    }
}

impl UndoGit for LandingHost {
    fn git(&self, cwd: &str, args: &[&str], env: &[(&str, &str)]) -> Result<GitOut, String> {
        let mut argv = vec!["git", "-C", cwd];
        argv.extend_from_slice(args);
        let out = self.runner.run(&Command { argv: &argv, env, timeout: timeouts::QUERY, ..Command::default() });
        Ok(GitOut { code: out.code, stdout: out.stdout, stderr: out.stderr })
    }
}

impl RepoReads for LandingHost {
    fn own_commits(&self, repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>> {
        trees::list_own_commits(Path::new(repo), branch, &own_commits(main_ref, None, &[], &[]))
    }
    fn commit_is_ancestor(&self, repo: &str, commit: &str, main_ref: &str) -> Option<bool> {
        trees::commit_is_ancestor(Path::new(repo), commit, main_ref)
    }
    fn commit_status(&self, repo: &str, commit: &str, main_ref: &str) -> CommitStatus {
        status_of(trees::commit_status_from_repo(self, Path::new(repo), Some(commit), main_ref))
    }
    fn branch_is_merged(&self, repo: &str, branch: &str) -> bool {
        trees::branch_status_from_repo(Path::new(repo), Some(branch), "main") == trees::BranchStatus::Merged
    }
    fn branch_exists(&self, repo: &str, branch: &str) -> bool {
        trees::branch_exists_in_repo(Path::new(repo), Some(branch))
    }
    fn published_main_ref(&self, repo: &str) -> String {
        trees::published_main_ref(Path::new(repo))
    }
    fn change_undone_on(&self, repo: &str, base: &str, tip: &str, main_ref: &str) -> Option<bool> {
        BranchPorts::change_undone_on(self, Path::new(repo), base, tip, main_ref)
    }
    fn landed_merge_range(&self, repo: &str, task_id: &str, main_ref: &str) -> Option<String> {
        let board = self.board().ok()?;
        topics_server_tasks::side::runs::diff_range::landed_merge_range(&*board, repo, task_id, Some(main_ref)).map(|found| found.range)
    }
    fn branch_content_is_on_main(&self, repo: &str, branch: &str, main_ref: &str) -> bool {
        trees::branch_content_is_on_main(Path::new(repo), branch, main_ref)
    }
    fn is_own_git_root(&self, dir: &str) -> bool {
        trees::is_own_git_root(Path::new(dir), false)
    }
    fn unique_source_files(&self, paths: &[String]) -> Vec<String> {
        trees::filter_unique_source_files(paths)
    }
    fn exclude_stdin(&self, refs: &[String]) -> String {
        trees::exclude_stdin(refs)
    }
}

impl LandText for LandingHost {
    fn card_tag(&self, task_id: &str) -> String {
        topics_server_review::api::ci::card_tag(task_id)
    }
    fn conflicted_files(&self, stdout: &str) -> Vec<String> {
        topics_server_metering::api::conflicted_files(stdout)
    }
}

// ---- where a card's delivery is ----

impl DeliveryBranchDeps for LandingHost {
    fn worktree_of_task(&self, task_id: &str) -> Option<branch_ref::DeliveryWorktree> {
        let worktree = self.worktree_of(task_id).ok().flatten()?;
        let mode = match worktree.mode.as_str() {
            "branch" => branch_ref::WorktreeMode::Branch,
            "reuse" => branch_ref::WorktreeMode::Reuse,
            _ => branch_ref::WorktreeMode::Detached,
        };
        Some(branch_ref::DeliveryWorktree { mode, branch_name: worktree.branch_name, project_id: worktree.project_id, abs_path: worktree.abs_path })
    }
    fn store_repo_path(&self, project_id: &str) -> Option<String> {
        self.read(|db| project_path(db, project_id)).ok().flatten()
    }
    fn recorded_delivery(&self, task_id: &str) -> Option<branch_ref::RecordedDelivery> {
        let read = |db: &Connection| {
            db.query_row("SELECT project_id, delivery_branch FROM tasks WHERE id = ?1", [task_id], |r| {
                Ok(branch_ref::RecordedDelivery { project_id: r.get::<_, Option<String>>(0)?.unwrap_or_default(), delivery_branch: r.get(1)? })
            })
            .optional()
        };
        self.read(read).ok().flatten()
    }
    fn board_repo_path(&self, board_project_id: &str) -> Option<String> {
        self.board_path(&self.candidates().ok()?, board_project_id)
    }
    fn branch_exists(&self, repo: &str, branch: &str) -> bool {
        self.runner.git(repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")], timeouts::QUERY).code == 0
    }
}

// ---- the desk ----

/// `<state dir>/.state/merge-queue.json`.
struct QueueFile(PathBuf);

impl QueueStateFile for QueueFile {
    fn read(&self) -> Result<Option<serde_json::Value>, String> {
        match std::fs::read(&self.0) {
            Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|e| e.to_string()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
    fn write(&self, json: &str) -> Result<(), String> {
        if let Some(folder) = self.0.parent() {
            std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
        }
        topics_server_shared::server::atomic_write::write_file_atomic(&self.0, json.as_bytes(), None).map_err(|e| e.to_string())
    }
}

/// What the rest of the server asks about lands. Every method but the lanes'
/// reads runs git or `gh`: call it off the async threads.
pub(crate) struct LandingDesk {
    pub(crate) host: LandingHost,
    /// The lanes of the lands.
    pub(crate) queue: LandingQueue,
    merge_queue: MergeQueue,
    auto_merge: Arc<TaskAutoMerge>,
    flow: OnceLock<Arc<Flow>>,
}

const NOT_MEASURE: &str = "server-landing::LandingDesk::measure_node_delivery (needs run_checks_gate and server-worktrees::NodeCheckouts)";

// Several of these are for `server-tasks-api` and `server-dispatcher`, which do
// not call them yet.
#[allow(dead_code)]
impl LandingDesk {
    fn new(ctx: Ctx, app: Weak<App>, state_dir: &Path, runtime: tokio::runtime::Handle) -> Self {
        let runner = Arc::new(BoundedRunner::default());
        let host = LandingHost { ctx, app, runner: runner.clone(), runtime };
        let shared = Arc::new(host.clone());
        let signing: Arc<dyn Runner> = Arc::new(SigningRunner { runner: runner.clone(), identity: shared.clone() });
        let auto_merge = Arc::new(TaskAutoMerge::new(MergePorts {
            git: Arc::new(RunnerGit(signing)),
            card: shared.clone(),
            checkouts: shared.clone(),
            commits: shared.clone(),
            spec_ids: shared.clone(),
            scripts: Arc::new(ProjectScripts { runner: runner.clone(), tools: shared.clone() }),
            messages: shared.clone(),
            pulls: shared.clone(),
            steps: shared,
            log: Arc::new(|line, thrown| eprintln!("{line} {}", thrown.map_or("", |t| t.0.as_str()))),
        }));
        let merge_queue = MergeQueue::new(runner, Arc::new(QueueFile(state_dir.join(".state").join("merge-queue.json"))));
        Self { host, queue: LandingQueue::default(), merge_queue, auto_merge, flow: OnceLock::new() }
    }

    fn flow_host(&self) -> flow::Host {
        flow::host(self.host.app.clone(), self.host.runtime.clone(), self.auto_merge.clone())
    }

    fn flow(&self) -> &Arc<Flow> {
        self.flow.get_or_init(|| flow::build(self.flow_host(), self.queue.clone()))
    }

    /// Why the card cannot be landed here, asked before anything is written.
    fn land_refusal(&self, task_id: &str) -> Option<String> {
        if self.flow_host().turn_may_be_live(task_id) || self.flow_host().assigned_session_is_live(task_id) {
            return Some(not_wired("server-dispatcher::TaskDispatcher (a turn of this card may be live and nobody can cut it)"));
        }
        self.origin_refusal(task_id)
    }

    /// The part of the refusal that is about the repository.
    fn origin_refusal(&self, task_id: &str) -> Option<String> {
        // No repository, or no branch: the flow says so on the card.
        let repo = match self.auto_merge.land_repo_path(task_id) {
            Ok(repo) => repo?,
            Err(error) => return Some(format!("the repository of the card is unreadable: {}", error.0)),
        };
        match self.host.origin_is_remote(&repo) {
            Ok(false) => None,
            Ok(true) => Some(not_wired(NOT_PULLS)),
            Err(error) => Some(format!("origin unreadable: {error}")),
        }
    }

    fn options(force: bool, signer: &str) -> LandRunOpts {
        LandRunOpts { force, signer: Some(signer.to_string()).filter(|s| !s.is_empty()), ..LandRunOpts::default() }
    }

    /// `enqueueLand`. An error means nothing was queued and nothing written.
    pub(crate) fn enqueue_land(&self, project_id: &str, task_id: &str, force: bool, signer: &str) -> Result<LandingTicket, String> {
        let mode = self.flow_host().ci_mode(project_id)?;
        if mode != "off" {
            return Err(not_wired("server-review::CiPhase (this board measures on CI around the land)"));
        }
        self.land_direct(project_id, task_id, force, signer)
    }

    /// `landDirect`: the land behind the CI phase, for the phase itself.
    pub(crate) fn land_direct(&self, project_id: &str, task_id: &str, force: bool, signer: &str) -> Result<LandingTicket, String> {
        if let Some(why) = self.land_refusal(task_id) {
            return Err(why);
        }
        Ok(self.flow().land_direct(project_id, task_id, Self::options(force, signer)))
    }

    /// Why this server must not merge the card on its own: what refuses a land a
    /// person asks, a card somebody took, and a board with a CI phase.
    fn auto_land_refusal(&self, task_id: &str) -> Option<String> {
        if let Some(why) = self.land_refusal(task_id) {
            return Some(why);
        }
        let card = self.host.read(|db| {
            let project: Option<String> = db.query_row("SELECT project_id FROM tasks WHERE id = ?1", [task_id], |r| r.get(0)).optional()?.flatten();
            Ok((project, topics_server_core::step_owners::is_held(db, task_id).ok()))
        });
        let (project, held) = match card {
            Ok((Some(project), Some(held))) => (project, held),
            _ => return Some("the card is unreadable".into()),
        };
        if held {
            return Some("a person has taken this card".into());
        }
        match self.flow_host().ci_mode(&project) {
            Ok(mode) if mode == "off" => None,
            Ok(_) => Some(not_wired("server-review::CiPhase (this board measures on CI around the land)")),
            Err(error) => Some(format!("the board's rules are unreadable: {error}")),
        }
    }

    /// `tryAutoLand`: the verdict of one card, and its land when it says yes.
    pub(crate) fn try_auto_land(&self, project_id: &str, task_id: &str) -> Result<(), String> {
        self.quiet_refusal()?;
        if let Some(why) = self.auto_land_refusal(task_id) {
            return Err(why);
        }
        let flow = self.flow();
        let lander = flow.auto_lander().ok_or("no automatic lander")?;
        lander.try_land(project_id, task_id, false).map(drop).map_err(|t| t.0)
    }

    /// The sweep of the review cards: how many were offered to the automatic land.
    pub(crate) fn sweep_auto_land(&self) -> Result<usize, String> {
        self.quiet_refusal()?;
        self.flow().sweep_auto_land()
    }

    /// A quiet copy merges nothing on its own.
    fn quiet_refusal(&self) -> Result<(), String> {
        if is_quiet_mode(&topics_server_shared::api::process_env()) {
            return Err("quiet mode: nothing lands on its own".into());
        }
        Ok(())
    }

    /// One leg of the pre-review gate (`runChecksGate`). `None`: no gate applies.
    pub(crate) fn run_checks_gate(&self, task_id: &str, project_id: &str, leg_ms: u64, fresh: bool) -> Result<Option<ChecksLeg>, String> {
        // The gate and the brakes are review's: without them no round can start.
        let app = self.host.app.upgrade().ok_or("the server is closing")?;
        if app.services.find::<super::review::ChecksGate>().is_none() || app.services.find::<topics_server_review::api::checks::Brakes>().is_none() {
            return Err(not_wired("server-review::ChecksGate"));
        }
        let mut request = LegRequest::new(task_id, project_id, leg_ms);
        request.fresh = fresh;
        Ok(self.flow().run_checks_gate(&request))
    }

    pub(crate) fn ci_mode(&self, project_id: &str) -> Result<String, String> {
        self.flow_host().ci_mode(project_id)
    }

    /// A turn of the card's agent may be open. `true` when unreadable.
    pub(crate) fn turn_is_live(&self, task_id: &str) -> bool {
        let known = self.host.read(|db| db.query_row("SELECT 1 FROM tasks WHERE id = ?1", [task_id], |_| Ok(())).optional());
        !matches!(known, Ok(Some(()))) || self.flow_host().turn_may_be_live(task_id) || self.flow_host().assigned_session_is_live(task_id)
    }

    /// The card's branch worktree on this machine and its HEAD.
    fn checkout_of(&self, task_id: &str) -> Result<Option<CheckoutRef>, String> {
        let worktree = self.host.worktree_of(task_id).map_err(|t| t.0)?;
        let Some(worktree) = worktree.filter(|w| w.mode == "branch" && Path::new(&w.abs_path).is_dir()) else { return Ok(None) };
        let head = self.host.runner.git(&worktree.abs_path, &["rev-parse", "HEAD"], timeouts::QUERY);
        let commit = (head.code == 0).then(|| head.stdout.trim().to_string()).filter(|sha| !sha.is_empty());
        Ok(Some(CheckoutRef { cwd: worktree.abs_path, commit }))
    }

    /// A delivery answered 202 is remembered, so that it outlives the client and
    /// the process (`rememberDelivery`).
    pub(crate) fn remember_delivery(&self, task_id: &str, pathname: &str, body: serde_json::Map<String, serde_json::Value>) {
        self.flow().remember_delivery(task_id, pathname, body);
    }
    pub(crate) fn forget_delivery_memo(&self, task_id: &str) {
        self.flow().forget_delivery_memo(task_id);
    }
    pub(crate) fn clear_checks_wait(&self, task_id: &str) {
        self.flow().clear_checks_wait(task_id);
    }
    pub(crate) fn tell_chat_about_checks_wait(&self, session_key: &str, topic_id: Option<&str>, task_id: &str, project_id: &str, task: Option<&serde_json::Value>) {
        self.flow().tell_chat_about_checks_wait(session_key, topic_id, task_id, project_id, task);
    }

    /// The snapshot of a delivery. Best effort, as in Bun: a delivery is never
    /// refused because git did not answer.
    pub(crate) fn capture_delivery(&self, task_id: &str) -> Result<(), String> {
        capture::capture(self, self.host.board().map_err(|t| t.0)?, task_id);
        Ok(())
    }

    /// The same, answering whether the card now has a branch to show.
    pub(crate) fn capture_delivery_for_edge(&self, task_id: &str) -> bool {
        match self.host.board() {
            Ok(board) => capture::capture(self, board, task_id),
            Err(error) => {
                eprintln!("[delivery] {task_id}: {}", error.0);
                false
            }
        }
    }

    pub(crate) fn measure_node_delivery(&self, _task_id: &str) -> Result<(), String> {
        Err(not_wired(NOT_MEASURE))
    }

    /// Sends the remembered PATCH again once nothing is running for the card.
    pub(crate) fn settle_delivery(&self, task_id: &str) -> Result<(), String> {
        self.flow().settle_delivery(task_id);
        Ok(())
    }

    /// At boot: the deliveries the previous process was still waiting on.
    fn resume_pending_deliveries(&self) {
        self.flow().resume_pending_deliveries();
    }

    /// The last ticket of the card; `None` when no land was ever queued for it.
    pub(crate) fn status(&self, task_id: &str) -> Option<LandingTicket> {
        self.queue.status(task_id)
    }

    /// `tryMerge` on its own, with the refusals of a land: the flow is what writes
    /// on the card.
    pub(crate) fn try_merge(&self, task_id: &str, title: &str) -> Result<AutoMergeResult, String> {
        if let Some(why) = self.land_refusal(task_id) {
            return Err(why);
        }
        self.auto_merge.try_merge(task_id, title, None).map_err(|t| t.0)
    }

    pub(crate) fn realign(&self, task_id: &str) -> Result<RealignOutcome, String> {
        if let Some(why) = self.land_refusal(task_id) {
            return Err(why);
        }
        self.auto_merge.realign(task_id).map_err(|t| t.0)
    }

    /// `bun run build:client` (or the project's manager), and a look at `public/`.
    pub(crate) fn build_client(&self, repo: &str) -> Result<BuildOutcome, String> {
        self.auto_merge.build_client(repo).map_err(|t| t.0)
    }

    pub(crate) fn delivery_ref(&self, task_id: &str) -> Option<DeliveryBranchRef> {
        resolve_delivery_branch(&self.host, task_id)
    }

    /// Is `main` of the card's repository behind GitHub's merge queue.
    pub(crate) fn merge_queue_mode(&self, task_id: &str) -> QueueMode {
        let Some(found) = self.delivery_ref(task_id) else { return QueueMode::Unknown };
        match self.host.repo(&found.repo_path) {
            Ok(Ok(repo)) => self.merge_queue.fresh_mode(&found.repo_path, &repo),
            _ => QueueMode::Unknown,
        }
    }

    pub(crate) fn landed_by_pull_request(&self, task_id: &str, commit: &str) -> Result<bool, String> {
        self.auto_merge.landed_pull_request_proof(task_id, commit).map(|branch| branch.is_some()).map_err(|t| t.0)
    }

    /// The merge queue of `owner/name`, from the cache when it is fresh enough.
    fn queue_of(&self, repo_path: &str) -> QueueMode {
        match self.host.repo(repo_path) {
            Ok(Ok(repo)) => self.merge_queue.mode(repo_path, &repo),
            // No GitHub origin: no queue.
            _ => QueueMode::Off,
        }
    }

    pub(crate) fn runner(&self) -> &Arc<BoundedRunner> {
        &self.host.runner
    }
}

// ---- wiring ----

pub fn install(app: &Arc<App>) {
    let runtime = tokio::runtime::Handle::current();
    app.services.put(Arc::new(LandingDesk::new(app.ctx.clone(), Arc::downgrade(app), &dirs::state_dir(&app.root), runtime)));
}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

pub fn start(app: &Arc<App>) {
    sweeps::arm(app, &topics_server_shared::api::process_env());
}

// The fake `git` and `gh` of these tests are shell scripts, so they build only where a shell runs them.
#[cfg(all(test, unix))]
mod tests {
    use std::process::Command as Program;
    use std::sync::atomic::{AtomicU32, Ordering};

    use topics_server_landing::records::queue::LandResult;
    use topics_server_review::ports::checks::ReviewDesk;
    use topics_server_review::ports::ci::{LandingPath, Lands};
    use topics_server_review::ports::evidence::DeliveryFiles;

    use super::super::review::ReviewHost;
    use topics_server_landing::ports::{BoardWrite, NewComment};
    use topics_server_landing::records::boot::Pass;

    use super::super::tasks::Board;
    use super::sweeps::{arm_production_check, production_timer, Sweeps};
    use super::*;

    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            static NEXT: AtomicU32 = AtomicU32::new(0);
            let path = std::env::temp_dir().join(format!("wire-landing-{name}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
            std::fs::create_dir_all(&path).unwrap();
            Self(std::fs::canonicalize(path).unwrap())
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// An app on a database with the real schema.
    fn app(folder: &Folder) -> Arc<App> {
        let data = folder.0.join("data");
        let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
        drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
        let file = topics_server_db::database_file_path(&data, false);
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = Ctx {
            db: topics_server_core::Db::new(Some(file), [topics_server_core::SOLE_WRITER.to_string()]),
            home: folder.0.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        App::build(ctx, folder.0.clone(), 1)
    }

    fn sql(app: &Arc<App>, statements: String) {
        let db = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
        db.busy_timeout(Duration::from_secs(10)).unwrap();
        db.execute_batch(&format!("PRAGMA foreign_keys = OFF; {statements}")).unwrap();
    }

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = Program::new("git").args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"]).args(args).current_dir(dir).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim_end().to_owned()
    }

    fn commit(dir: &Path, file: &str, text: &str) {
        std::fs::write(dir.join(file), text).unwrap();
        git(dir, &["add", file]);
        git(dir, &["commit", "-qm", file]);
    }

    /// `main` with one commit, and `topics/card` that adds `card.txt`; the
    /// checkout stays on `main`.
    fn repository(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        git(dir, &["init", "-q", "-b", "main"]);
        git(dir, &["config", "user.name", "t"]);
        git(dir, &["config", "user.email", "t@example.invalid"]);
        commit(dir, "work.txt", "one\n");
        git(dir, &["switch", "-qc", "topics/card"]);
        commit(dir, "card.txt", "card\n");
        git(dir, &["switch", "-q", "main"]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_landed_merge_is_found_in_the_history() {
        let folder = Folder::new("landed-merge");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        let desk = app.services.get::<LandingDesk>();
        let dir = repo.to_string_lossy().into_owned();
        let found = |id: &'static str| {
            let (desk, dir) = (desk.clone(), dir.clone());
            tokio::task::spawn_blocking(move || CommitFacts::landed_merge_exists(&desk.host, &dir, id, "main").map_err(|t| t.0))
        };
        assert_eq!(found("abcdef12-0000").await.unwrap(), Ok(false));
        git(&repo, &["merge", "--no-ff", "-qm", "merge task abcdef12-0000: A card", "topics/card"]);
        assert_eq!(found("abcdef12-0000").await.unwrap(), Ok(true));
    }

    fn unsaved(dir: &Path) {
        std::fs::write(dir.join("work.txt"), "unsaved\n").unwrap();
        std::fs::write(dir.join("new.txt"), "untracked\n").unwrap();
    }

    fn unsaved_work_is_there(dir: &Path) {
        assert_eq!(std::fs::read_to_string(dir.join("work.txt")).unwrap(), "unsaved\n");
        assert_eq!(std::fs::read_to_string(dir.join("new.txt")).unwrap(), "untracked\n");
    }

    /// A card of the registered repository `repo`, delivered on `topics/card`.
    fn delivered_card(app: &Arc<App>, repo: &Path) {
        let path = repo.to_string_lossy();
        let board = topics_server_usage::projects::project_id_for_path(&path);
        sql(
            app,
            format!(
                "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p1','r','r','{path}','x','x');
                 INSERT INTO tasks (id, project_id, text, created_at, updated_at, delivery_branch, delivery_commit, status)
                   VALUES ('t1','{board}','x','x','x','topics/card','{}','review');",
                git(repo, &["rev-parse", "topics/card"])
            ),
        );
    }

    fn program(dir: &Path, name: &str, script: &str) {
        std::fs::create_dir_all(dir).unwrap();
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    }

    /// The fake programs of `bin` first on the `PATH` of the landing's runner.
    fn fake_path(desk: &LandingDesk, bin: &Path) {
        desk.runner().set_env("PATH", &format!("{}:{}", bin.display(), std::env::var("PATH").unwrap()));
    }

    fn desk(app: &Arc<App>) -> Arc<LandingDesk> {
        app.services.get::<LandingDesk>()
    }

    /// A merge a person is resolving in the checkout.
    fn half_merged(repo: &Path) {
        git(repo, &["switch", "-qc", "other"]);
        commit(repo, "work.txt", "theirs\n");
        git(repo, &["switch", "-q", "main"]);
        commit(repo, "work.txt", "ours\n");
        assert!(!Program::new("git").args(["merge", "other"]).current_dir(repo).output().unwrap().status.success());
        std::fs::write(repo.join("work.txt"), "resolved by hand\n").unwrap();
    }

    fn half_merge_is_there(repo: &Path, head: &str) {
        assert_eq!(git(repo, &["rev-parse", "HEAD"]), head);
        assert_eq!(std::fs::read_to_string(repo.join("work.txt")).unwrap(), "resolved by hand\n");
        assert!(repo.join(".git/MERGE_HEAD").exists());
    }

    async fn blocking<T: Send + 'static>(desk: &Arc<LandingDesk>, ask: impl FnOnce(&LandingDesk) -> T + Send + 'static) -> T {
        let desk = desk.clone();
        tokio::task::spawn_blocking(move || ask(&desk)).await.unwrap()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_land_that_cannot_be_done_is_refused_and_nothing_is_written() {
        let folder = Folder::new("refused");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        delivered_card(&app, &repo);
        half_merged(&repo);
        let (desk, head) = (desk(&app), git(&repo, &["rev-parse", "HEAD"]));
        let refused = |why: &'static str| {
            let desk = desk.clone();
            async move {
                let said = blocking(&desk, |desk| {
                    [
                        desk.enqueue_land("p", "t1", false, "me").unwrap_err(),
                        desk.land_direct("p", "t1", false, "me").unwrap_err(),
                        desk.try_merge("t1", "title").unwrap_err(),
                        desk.realign("t1").unwrap_err(),
                    ]
                })
                .await;
                assert!(said.iter().all(|s| s.starts_with(why)), "{said:?}");
            }
        };

        // A turn that may be live.
        sql(&app, "INSERT INTO task_attempts (id, task_id, idx, state, created_at) VALUES ('a1','t1',0,'running','x');".into());
        refused("not wired: server-dispatcher::TaskDispatcher").await;
        sql(&app, "DELETE FROM task_attempts;".into());
        // An origin on a server: a pull request may own the branch.
        git(&repo, &["remote", "add", "origin", "git@github.com:owner/name.git"]);
        refused("not wired: GitHub's pull request and merge queue land").await;

        blocking(&desk, |desk| {
            assert!(desk.try_auto_land("p", "t1").is_err());
            // The sweep leaves a card of a server origin where it is.
            assert_eq!(desk.sweep_auto_land(), Ok(0));
            // No such card: the gate does not apply, and nothing is remembered to send again.
            assert_eq!(desk.run_checks_gate("t1", "p", 1, false), Ok(None));
            assert!(desk.measure_node_delivery("t1").is_err());
            assert_eq!(desk.settle_delivery("t1"), Ok(()));
        })
        .await;
        assert_eq!(desk.status("t1"), None);
        half_merge_is_there(&repo, &head);
        assert_eq!(value(&app, "SELECT COUNT(*) || '' FROM task_comments").as_deref(), Some("0"));
        assert_eq!(card(&app), ("review".into(), None));
    }

    /// The land of a person on a repository with no server origin, end to end.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_card_lands_on_main_and_closes_and_its_branch_stays() {
        let folder = Folder::new("landed");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        delivered_card(&app, &repo);
        let desk = desk(&app);
        let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();

        let settled = blocking(&desk, move |desk| {
            desk.enqueue_land(&project, "t1", false, "me").unwrap();
            desk.queue.when_settled("t1").unwrap()
        })
        .await;

        assert_eq!((settled.outcome, settled.error), (Some(topics_server_landing::api::LandOutcome::Landed), None), "{:?}", settled.reason);
        assert_eq!(std::fs::read_to_string(repo.join("card.txt")).unwrap(), "card\n");
        assert_eq!(card(&app), ("done".into(), Some("landed".into())));
        git(&repo, &["rev-parse", "--verify", "refs/heads/topics/card"]);
    }

    /// Bun sends a conflict back to the agent. Nothing can resume one here, so the
    /// card stays in review and says why; the repository is as it was.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_conflicting_land_stops_and_leaves_main_where_it_was() {
        let folder = Folder::new("conflict");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        commit(&repo, "card.txt", "main has its own\n");
        delivered_card(&app, &repo);
        let (desk, head) = (desk(&app), git(&repo, &["rev-parse", "main"]));
        let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();

        let settled = blocking(&desk, move |desk| {
            desk.enqueue_land(&project, "t1", false, "me").unwrap();
            desk.queue.when_settled("t1").unwrap()
        })
        .await;

        assert_ne!(settled.outcome, Some(topics_server_landing::api::LandOutcome::Landed));
        assert_eq!(git(&repo, &["rev-parse", "main"]), head);
        assert_eq!(std::fs::read_to_string(repo.join("card.txt")).unwrap(), "main has its own\n");
        assert_eq!(git(&repo, &["status", "--porcelain"]), "");
        assert_eq!(card(&app), ("review".into(), Some("unlanded".into())));
        let note = value(&app, "SELECT content FROM task_comments WHERE task_id = 't1' AND content LIKE '%NON riuscito%'").unwrap(); // allow-italian: the note Bun writes
        assert!(note.contains("server-dispatcher::TaskDispatcher::resume"), "{note}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_worktree_to_land_is_resolved_and_nothing_is_deleted() {
        let folder = Folder::new("worktree");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        delivered_card(&app, &repo);
        sql(
            &app,
            "INSERT INTO worktrees (id, project_id, name, branch_name, mode, abs_path, status, created_at, updated_at)
               VALUES ('w1','p1','one','topics/card','branch','/nowhere','ready','x','x');
             INSERT INTO task_attempts (id, task_id, idx, worktree_id, state, created_at) VALUES ('a1','t1',0,'w1','done','x');"
                .into(),
        );
        let desk = desk(&app);
        let target = desk.host.resolve_task_merge("t1").unwrap().unwrap();
        assert_eq!((target.repo_path.as_str(), target.branch.as_str(), target.default_branch.as_str()), (repo.to_str().unwrap(), "topics/card", "main"));
        let declared = desk.host.declared_delivery("t1").unwrap().unwrap();
        assert_eq!((declared.repo_path.as_deref(), declared.branch.as_deref(), declared.own_refs), (repo.to_str(), Some("topics/card"), vec!["topics/card".to_string()]));
        let host = desk.clone();
        let own = tokio::task::spawn_blocking(move || host.host.own_branches("t1").map_err(|t| t.0)).await.unwrap().unwrap();
        assert_eq!(own, ["topics/card"]);
        // Only a throwaway checkout of the landing is ever discarded.
        let scratch = Checkouts::scratch_dir(&desk.host, "land").unwrap();
        for other in [repo.to_string_lossy().into_owned(), format!("{scratch}/../../repo")] {
            assert!(desk.host.discard("", &other).unwrap_err().0.starts_with("refused to discard"));
        }
        assert!(repo.join("work.txt").exists());
        let found = desk.delivery_ref("t1").unwrap();
        assert_eq!((found.branch.as_str(), found.worktree_path.as_deref()), ("topics/card", Some("/nowhere")));
    }

    #[tokio::test]
    async fn the_live_checkout_advances_over_unsaved_work_and_goes_back_without_losing_it() {
        let folder = Folder::new("advance");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        let desk = desk(&app);
        let cwd = repo.to_string_lossy().into_owned();
        let (before, card) = (git(&repo, &["rev-parse", "main"]), git(&repo, &["rev-parse", "topics/card"]));
        unsaved(&repo);

        assert!(desk.host.precheck_live_checkout(&cwd, &card).unwrap().ok);
        assert!(desk.host.advance_live_checkout(&cwd, &card).unwrap().ok);
        assert_eq!(git(&repo, &["rev-parse", "main"]), card);
        unsaved_work_is_there(&repo);

        let undo = LandMerge { cwd: &cwd, branch: "main", default_branch: "topics/card", before: &before, live: true };
        assert_eq!(desk.host.undo_merge(undo).unwrap(), None);
        assert_eq!(git(&repo, &["rev-parse", "main"]), before);
        unsaved_work_is_there(&repo);
    }

    #[tokio::test]
    async fn an_untracked_file_in_the_way_stops_the_advance() {
        let folder = Folder::new("collision");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        std::fs::write(repo.join("card.txt"), "mine, never committed\n").unwrap();
        let (cwd, main) = (repo.to_string_lossy().into_owned(), git(&repo, &["rev-parse", "main"]));
        let got = desk(&app).host.advance_live_checkout(&cwd, "topics/card").unwrap();
        assert_eq!((got.ok, got.code), (false, Some(LandSkipCode::UntrackedCollision)));
        assert_eq!(git(&repo, &["rev-parse", "main"]), main);
        assert_eq!(std::fs::read_to_string(repo.join("card.txt")).unwrap(), "mine, never committed\n");
    }

    #[tokio::test]
    async fn review_reads_the_delivery_the_queue_mode_and_github_through_a_fake_gh() {
        let folder = Folder::new("review");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        git(&repo, &["remote", "add", "origin", "git@github.com:owner/name.git"]);
        delivered_card(&app, &repo);
        let (desk, host) = (desk(&app), app.services.get::<ReviewHost>());
        let bin = folder.0.join("bin");
        program(
            &bin,
            "gh",
            r#"case "$1 $2" in
  "api graphql") echo '{"data":{"repository":{"mergeQueue":{"url":"u"}}}}' ;;
  "pr list") echo '[{"mergeable":"CONFLICTING"}]' ;;
  "run list") echo 'completed:success' ;;
  *) exit 1 ;;
esac"#,
        );
        fake_path(&desk, &bin);

        assert_eq!(Lands::integration_repo(&*host, "t1").await.as_deref(), repo.to_str());
        assert_eq!(Lands::merge_queue_mode(&*host, "t1").await.unwrap(), "on");
        assert_eq!(Lands::merge_queue_mode(&*host, "gone").await.unwrap(), "unknown");
        assert!(dirs::state_dir(&app.root).join(".state/merge-queue.json").exists());
        assert_eq!(ReviewDesk::review_pr_mergeable(&*host, "t1", "topics/card").await.as_deref(), Some("CONFLICTING"));
        let task = topics_server_review::ports::checks::SweepTask { id: "t1".into(), delivery_commit: Some("abc".into()), ..Default::default() };
        assert!(ReviewDesk::github_ci_green(&*host, &task).await);
        let card = git(&repo, &["rev-parse", "topics/card"]);
        assert_eq!(DeliveryFiles::files(&*host, "t1", &card).await.unwrap(), Some(vec!["card.txt".to_string()]));
        assert_eq!(DeliveryFiles::files(&*host, "gone", &card).await.unwrap(), None);

        // `gh` that fails is no answer.
        program(&bin, "gh", "exit 1");
        assert!(!ReviewDesk::github_ci_green(&*host, &task).await);
        assert_eq!(ReviewDesk::review_pr_mergeable(&*host, "t1", "topics/card").await, None);
    }

    #[tokio::test]
    async fn review_sees_the_tickets_of_the_queue_and_the_stalled_cards() {
        let folder = Folder::new("queue");
        let app = app(&folder);
        let (desk, host) = (desk(&app), app.services.get::<ReviewHost>());
        desk.queue.enqueue("repo", "t1", || Ok(Some(LandResult { outcome: Some(topics_server_landing::api::LandOutcome::Waiting), reason: None })));
        let settled = Lands::when_landed(&*host, "t1").await.unwrap().unwrap();
        assert_eq!((settled["phase"].as_str(), settled["outcome"].as_str()), (Some("settled"), Some("waiting")));
        let status = Lands::land_status(&*host, "t1").await.unwrap();
        assert_eq!((status.phase.as_str(), status.outcome.as_deref()), ("settled", Some("waiting")));

        sql(&app, "INSERT INTO tasks (id, project_id, text, created_at, updated_at, stage, land_intent, land_intent_at) VALUES ('t2','p','x','x','x','ci','human','2000-01-01T00:00:00.000Z');".into());
        let stalled = LandingPath::stalled(&*host, topics_server_core::js::now_ms(), &[]).await.unwrap();
        assert_eq!(stalled.iter().map(|c| c.task_id.as_str()).collect::<Vec<_>>(), ["t2"]);
        assert_eq!(LandingPath::stall_minutes(&*host), 60);
    }

    #[tokio::test]
    async fn a_build_that_leaves_no_bundle_is_not_a_success() {
        let folder = Folder::new("build");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        std::fs::create_dir_all(repo.join("public")).unwrap();
        std::fs::write(repo.join("bun.lock"), "").unwrap();
        let (desk, bin) = (desk(&app), folder.0.join("bin"));
        program(&bin, "bun", "echo \"$@\" >> ran");
        fake_path(&desk, &bin);
        let out = desk.build_client(repo.to_str().unwrap()).unwrap();
        assert_eq!(out.code, 2);
        assert!(out.artifact.is_some(), "{out:?}");
        assert_eq!(std::fs::read_to_string(repo.join("ran")).unwrap(), "run build:client\nrun build:client\n");
    }

    #[tokio::test]
    async fn the_runner_passes_stdin_and_environment_and_kills_what_runs_too_long() {
        let runner = BoundedRunner::default();
        let run = |script: &str, timeout| runner.run(&Command { argv: &["sh", "-c", script], env: &[("WORD", "set")], stdin: Some("in"), timeout, cwd: None });
        let out = run("echo $WORD; cat", Duration::from_secs(20));
        assert_eq!((out.code, out.stdout.as_str()), (0, "set\nin"));
        assert_eq!(run("sleep 30", Duration::from_millis(200)).code, 124);
        assert_eq!(runner.run(&Command { argv: &["no-such-program-here"], ..Default::default() }).code, 1);
    }

    #[tokio::test]
    async fn the_pure_ports_answer_from_their_owners() {
        let folder = Folder::new("pure");
        let app = app(&folder);
        let desk = desk(&app);
        let text = "### Requirement: AB-01 — one\n### Requirement: AB-01 — two\n";
        let plans = desk.host.plan_duplicate_ids(text, Some("### Requirement: AB-01 — one\n")).unwrap();
        assert!(matches!(plans.as_slice(), [DuplicatePlan::Renumber { id, new_id, .. }] if id == "AB-01" && new_id == "AB-02"), "{plans:?}");
        assert_eq!(desk.host.approved_at("t1").unwrap(), None);
        assert_eq!(desk.host.scratch_id(&["a", "b"]).unwrap().len(), 16);
        // No repository, no collision to find; no package, nothing to install.
        assert_eq!(desk.host.migration_collision("/r", "b", "main").unwrap(), None);
        assert_eq!(desk.host.install_dependencies("/r").unwrap().attempted, Some(0));
        // A merge message nobody could ask git about reads as refused.
        assert!(desk.host.refused("/r", "a", "m").unwrap());
    }

    #[tokio::test]
    async fn the_production_check_is_timed_as_in_bun_and_quiet_mode_arms_nothing() {
        let env = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<topics_server_shared::api::Env>();
        let timer = production_timer(&env(&[])).unwrap();
        assert_eq!((timer.first, timer.every), (Duration::from_secs(540), Duration::from_secs(600)));

        let folder = Folder::new("production");
        let app = app(&folder);
        let live = folder.0.join("live");
        std::fs::create_dir_all(&live).unwrap();
        program(&app.root.join("scripts"), "live-checkout-check.sh", "echo \"$1\" >> \"$1/asked\"");
        let named = live.to_string_lossy().into_owned();
        assert!(arm_production_check(&app, &env(&[("TOPICS_QUIET", "1"), ("TOPICS_LIVE_CHECKOUT", &named)])).is_none());

        let task = arm_production_check(&app, &env(&[("TOPICS_LIVE_CHECKOUT", &named), ("TOPICS_TEST_BOOT_TIMER_MS", "10")])).unwrap();
        for _ in 0..200 {
            if live.join("asked").exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        task.abort();
        assert_eq!(std::fs::read_to_string(live.join("asked")).unwrap(), format!("{named}\n"));
    }

    // ---- the passes over cards and repositories ----

    /// A repository with a bare origin that has `main`, and the card `t1` delivered
    /// on `topics/card`.
    fn published(folder: &Folder, app: &Arc<App>) -> (PathBuf, PathBuf) {
        let (repo, origin) = (folder.0.join("repo"), folder.0.join("origin.git"));
        repository(&repo);
        git(&folder.0, &["init", "-q", "--bare", "-b", "main", "origin.git"]);
        git(&repo, &["remote", "add", "origin", origin.to_str().unwrap()]);
        git(&repo, &["push", "-q", "origin", "main"]);
        delivered_card(app, &repo);
        (repo, origin)
    }

    async fn pass(app: &Arc<App>, pass: Pass) {
        let sweeps = Sweeps::of(app).unwrap();
        tokio::task::spawn_blocking(move || sweeps.run(pass, &Default::default(), &Default::default())).await.unwrap();
    }

    fn value(app: &Arc<App>, statement: &str) -> Option<String> {
        app.ctx.db.read_blocking(|db| db.query_row(statement, [], |r| r.get::<_, Option<String>>(0))).unwrap()
    }

    fn card(app: &Arc<App>) -> (String, Option<String>) {
        (value(app, "SELECT status FROM tasks WHERE id = 't1'").unwrap(), value(app, "SELECT landing_state FROM tasks WHERE id = 't1'"))
    }

    fn land_by_hand(repo: &Path) {
        git(repo, &["merge", "--no-ff", "-qm", "merge task t1: A card", "topics/card"]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_unpushed_land_goes_to_origin_and_closes_its_card() {
        let folder = Folder::new("unpushed");
        let app = app(&folder);
        let (repo, origin) = published(&folder, &app);
        land_by_hand(&repo);
        sql(&app, "UPDATE tasks SET landing_state = 'unpushed' WHERE id = 't1';".into());

        pass(&app, Pass::UnpushedLands).await;

        assert_eq!(git(&origin, &["rev-parse", "main"]), git(&repo, &["rev-parse", "main"]));
        assert_eq!(card(&app), ("done".into(), Some("landed".into())));
        assert_eq!(value(&app, "SELECT done_actor FROM tasks WHERE id = 't1'").as_deref(), Some("system"));
        let history = value(&app, "SELECT group_concat(kind, ',') FROM (SELECT kind FROM task_comments WHERE task_id = 't1' ORDER BY kind)");
        assert_eq!(history.as_deref(), Some("service,status"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_push_that_is_refused_leaves_the_card_unpushed() {
        let folder = Folder::new("refused-push");
        let app = app(&folder);
        let (repo, origin) = published(&folder, &app);
        land_by_hand(&repo);
        program(&origin.join("hooks"), "pre-receive", "exit 1");
        sql(&app, "UPDATE tasks SET landing_state = 'unpushed' WHERE id = 't1';".into());
        let before = git(&origin, &["rev-parse", "main"]);

        pass(&app, Pass::UnpushedLands).await;

        assert_eq!(git(&origin, &["rev-parse", "main"]), before);
        assert_eq!(card(&app), ("review".into(), Some("unpushed".into())));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_merged_pull_request_closes_its_card_and_a_silent_github_changes_nothing() {
        let folder = Folder::new("merged");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        git(&repo, &["remote", "add", "origin", "git@github.com:owner/name.git"]);
        delivered_card(&app, &repo);
        let (desk, bin) = (desk(&app), folder.0.join("bin"));
        program(&bin, "gh", "exit 1");
        fake_path(&desk, &bin);
        pass(&app, Pass::MergedPullRequests).await;
        assert_eq!(card(&app), ("review".into(), None));

        let head = git(&repo, &["rev-parse", "topics/card"]);
        let answer = format!(
            r#"{{"data":{{"repository":{{"defaultBranchRef":{{"name":"main"}},"pullRequests":{{"nodes":[{{"number":7,"state":"MERGED","mergedAt":"2026-01-02T00:00:00Z","baseRefName":"main","headRefOid":"{head}","mergeCommit":{{"oid":"abc1234"}}}}]}}}}}}}}"#
        );
        program(&bin, "gh", &format!("echo '{answer}'"));
        // A step still open keeps the card open, with no mark and no news.
        sql(&app, "INSERT INTO tasks (id, project_id, text, created_at, updated_at, parent_task_id, status) VALUES ('s1','p','step','x','x','t1','todo');".into());
        pass(&app, Pass::MergedPullRequests).await;
        assert_eq!(card(&app), ("review".into(), None));

        sql(&app, "UPDATE tasks SET status = 'done' WHERE id = 's1';".into());
        pass(&app, Pass::MergedPullRequests).await;
        assert_eq!(card(&app), ("done".into(), Some("landed".into())));
        let said = value(&app, "SELECT content FROM task_comments WHERE task_id = 't1' AND kind = 'service'").unwrap();
        assert!(said.contains("#7") && said.contains("abc1234"), "{said}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_audit_says_what_is_on_main_and_what_is_not() {
        let folder = Folder::new("audit");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        // The verdict by content needs lines that say something.
        git(&repo, &["switch", "-q", "topics/card"]);
        let lines: String = (0..8).map(|n| format!("export const delivered{n} = \"a line long enough to be recognised as this card's own work\";\n")).collect();
        commit(&repo, "card.txt", &lines);
        git(&repo, &["switch", "-q", "main"]);
        delivered_card(&app, &repo);
        sql(&app, "UPDATE tasks SET status = 'done' WHERE id = 't1';".into());

        pass(&app, Pass::LandingAudit).await;
        assert_eq!(card(&app), ("done".into(), Some("unlanded".into())));
        let notes = "SELECT COUNT(*) || '' FROM task_comments WHERE task_id = 't1' AND content LIKE 'Non è su main%'";
        assert_eq!(value(&app, notes).as_deref(), Some("1"));
        // The backfill measured the delivery on its way.
        assert_eq!(value(&app, "SELECT delivery_files_changed || '' FROM tasks WHERE id = 't1'").as_deref(), Some("1"));

        land_by_hand(&repo);
        pass(&app, Pass::LandingAudit).await;
        assert_eq!(card(&app), ("done".into(), Some("landed".into())));
        assert_eq!(value(&app, notes).as_deref(), Some("1"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_board_writes_and_answers_what_the_records_ask() {
        let folder = Folder::new("board");
        let app = app(&folder);
        sql(&app, "INSERT INTO tasks (id, project_id, text, created_at, updated_at, status, description) VALUES ('t1','p','x','x','x','review','d');".into());
        let board = app.services.get::<Board>();
        let asked = tokio::task::spawn_blocking(move || {
            records::run_on(&board, &records::own_readers(&board), |r| {
                r.board.add_comment(&NewComment { task_id: "t1", author: "system", content: "said".into(), ..Default::default() }).map_err(topics_server_landing::records::RecordError::Failed)?;
                let note = r.board.write(&[BoardWrite::Note { task_id: "t1", author: "system", content: "Claim: one", at: "x" }, BoardWrite::DropNotes { task_id: "t1", prefix: "Claim:" }]);
                let held = r.board.cap_review_bounce("t1", "in_progress", "system").map_err(topics_server_landing::records::RecordError::Failed)?;
                Ok((note, held.held))
            })
        });
        let (note, held) = asked.await.unwrap().unwrap();
        assert_eq!((note.unwrap(), held), (vec![1, 1], false));
    }

    /// What `dispatcher::start` puts in the registry, with no beat.
    fn dispatcher(app: &Arc<App>) {
        let host = crate::wire::dispatcher::DispatcherHost { app: app.clone() };
        app.services.put(Arc::new(topics_server_dispatcher::engine::Handle::spawn(Arc::new(host)).unwrap()));
    }

    fn turn(app: &Arc<App>, session_key: &str, on: bool) {
        let ledger = app.services.get::<Mutex<topics_server_chat::api::TurnLedger>>();
        ledger.lock().unwrap().set(session_key, topics_server_chat::api::TurnSource::Route, on);
    }

    /// The card of `delivered_card`, green on its commit, invisible, on a board that lands alone.
    fn green_card(app: &Arc<App>, repo: &Path) {
        delivered_card(app, repo);
        let board = topics_server_usage::projects::project_id_for_path(&repo.to_string_lossy());
        let head = git(repo, &["rev-parse", "topics/card"]);
        sql(
            app,
            format!(
                r#"INSERT INTO board_settings (project_id, max_agents, dispatch_auto_merge, review_checks) VALUES ('{board}', 2, 1, '[{{"name":"t","cmd":"true"}}]');
                   INSERT INTO task_labels (task_id, label, source, created_at) VALUES ('t1', 'invisibile', 'agent', 'x');
                   UPDATE tasks SET checks_state = 'pass', checks_commit = '{head}', checks_json = '[{{"name":"t","cmd":"true","ok":true}}]' WHERE id = 't1';"#
            ),
        );
    }

    fn status_of_card(app: &Arc<App>) -> String {
        app.ctx.db.read_blocking(|db| db.query_row("SELECT status FROM tasks WHERE id = 't1'", [], |r| r.get(0))).unwrap()
    }

    /// The sweep, then the lanes: true when `main` got the card's commit.
    async fn swept_onto_main(app: &Arc<App>, repo: &Path, wait: Duration) -> bool {
        let desk = desk(app);
        blocking(&desk, |desk| desk.sweep_auto_land()).await.unwrap();
        let until = std::time::Instant::now() + wait;
        loop {
            if repo.join("card.txt").exists() && status_of_card(app) == "done" {
                return true;
            }
            if std::time::Instant::now() > until {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    const LANDS: Duration = Duration::from_secs(30);
    const STAYS: Duration = Duration::from_secs(3);

    #[tokio::test(flavor = "multi_thread")]
    async fn the_sweep_lands_a_green_card_nobody_has_to_look_at() {
        let folder = Folder::new("auto-land");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        green_card(&app, &repo);
        dispatcher(&app);
        assert!(swept_onto_main(&app, &repo, LANDS).await, "{}", status_of_card(&app));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_card_whose_chat_has_a_turn_open_is_not_merged() {
        let folder = Folder::new("live-turn");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        green_card(&app, &repo);
        dispatcher(&app);
        sql(&app, "UPDATE tasks SET assigned_topic_id = 'abcdef12-topic' WHERE id = 't1';".into());
        turn(&app, "topic:abcdef12", true);
        let said = blocking(&desk(&app), |desk| desk.land_direct("p", "t1", false, "me").map(|_| ()).unwrap_err()).await;
        assert!(said.starts_with("not wired: server-dispatcher::TaskDispatcher (a turn"), "{said}");
        assert!(!swept_onto_main(&app, &repo, STAYS).await);
        assert_eq!(status_of_card(&app), "review");
        // The turn over, the next round lands it.
        turn(&app, "topic:abcdef12", false);
        assert!(swept_onto_main(&app, &repo, LANDS).await);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn open_turns_are_counted_and_unknown_without_a_dispatcher() {
        let folder = Folder::new("open-turns");
        let app = app(&folder);
        assert!(super::live::open_turns(&app, false).is_err(), "nobody can say");
        assert!(super::live::session_is_live(&app, "topic:a"));
        dispatcher(&app);
        let counted = || {
            let app = app.clone();
            tokio::task::spawn_blocking(move || (super::live::open_turns(&app, false), super::live::session_is_live(&app, "topic:a")))
        };
        assert_eq!(counted().await.unwrap(), (Ok(0), false));
        turn(&app, "topic:a", true);
        assert_eq!(counted().await.unwrap(), (Ok(1), true));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_board_with_a_ci_phase_and_a_card_somebody_took_do_not_land_alone() {
        let folder = Folder::new("left-alone");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        green_card(&app, &repo);
        dispatcher(&app);
        let refused = || async {
            blocking(&desk(&app), |desk| desk.try_auto_land("p", "t1").unwrap_err()).await
        };
        sql(&app, "INSERT INTO card_holds (card_id, held_by, held_at) VALUES ('t1', 'me', 'x');".into());
        assert_eq!(refused().await, "a person has taken this card");
        assert!(!swept_onto_main(&app, &repo, STAYS).await);
        sql(&app, r#"DELETE FROM card_holds; UPDATE board_settings SET review_checks = '[{"name":"t","cmd":"github-ci: unit"}]';"#.into());
        assert!(refused().await.starts_with("not wired: server-review::CiPhase"));
        assert!(!swept_onto_main(&app, &repo, STAYS).await);
        assert_eq!(status_of_card(&app), "review");
    }

    #[test]
    fn a_quiet_copy_arms_no_auto_land_sweep() {
        let env = |quiet: &str| topics_server_shared::api::Env::from([("TOPICS_QUIET".to_string(), quiet.to_string())]);
        assert!(super::sweeps::auto_land_timer(&env("1")).is_none());
        let (first, every) = super::sweeps::auto_land_timer(&env("")).unwrap();
        assert_eq!((first, every), (Duration::from_secs(90), Duration::from_secs(600)));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_conflicting_land_sends_the_card_back_when_an_agent_can_be_resumed() {
        let folder = Folder::new("conflict-resume");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        commit(&repo, "card.txt", "theirs\n");
        delivered_card(&app, &repo);
        dispatcher(&app);
        // Taken by a person: whoever is asked to resume it starts no agent.
        sql(&app, "UPDATE tasks SET assigned_topic_id = 'abcdef12-topic' WHERE id = 't1'; INSERT INTO card_holds (card_id, held_by, held_at) VALUES ('t1', 'me', 'x');".into());
        let desk = desk(&app);
        let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
        blocking(&desk, move |desk| desk.land_direct(&project, "t1", false, "me").map(|_| ())).await.unwrap();
        let until = std::time::Instant::now() + LANDS;
        while status_of_card(&app) != "in_progress" && std::time::Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(status_of_card(&app), "in_progress");
        assert_eq!(std::fs::read_to_string(repo.join("card.txt")).unwrap(), "theirs\n");
    }


    #[tokio::test(flavor = "multi_thread")]
    async fn a_delivery_is_photographed_from_the_cards_own_commit() {
        let folder = Folder::new("capture");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        delivered_card(&app, &repo);
        sql(&app, "UPDATE tasks SET delivery_commit = NULL WHERE id = 't1';".into());
        assert_eq!(blocking(&desk(&app), |desk| desk.capture_delivery("t1")).await, Ok(()));
        let head = git(&repo, &["rev-parse", "topics/card"]);
        assert_eq!(value(&app, "SELECT delivery_commit FROM tasks WHERE id = 't1'"), Some(head.clone()));
        assert_eq!(value(&app, "SELECT CAST(delivery_files_changed AS TEXT) || ' ' || delivery_insertions FROM tasks WHERE id = 't1'"), Some("1 1".into()));
        // `card.txt` is a technical file: the labels say nobody has to look at it.
        assert_eq!(value(&app, "SELECT group_concat(label) FROM task_labels WHERE task_id = 't1' AND source = 'derived' AND label = 'invisibile'"), Some("invisibile".into()));
        assert_eq!(git(&repo, &["for-each-ref", "--format=%(objectname)", "refs/consegne/"]), head); // allow-italian: the ref name
        // A card git cannot answer for keeps its columns.
        sql(&app, "UPDATE tasks SET delivery_branch = 'topics/gone' WHERE id = 't1';".into());
        assert_eq!(blocking(&desk(&app), |desk| desk.capture_delivery("t1")).await, Ok(()));
        assert_eq!(value(&app, "SELECT delivery_commit FROM tasks WHERE id = 't1'"), Some(head));
    }

    /// What the two review wirings register, with no timer.
    fn review(app: &Arc<App>) {
        dispatcher(app);
    }

    /// The card of `delivered_card`, in progress in a branch worktree of `repo`, on
    /// a board whose bar is one command.
    fn delivering(app: &Arc<App>, folder: &Folder, repo: &Path, cmd: &str) -> PathBuf {
        delivered_card(app, repo);
        let tree = folder.0.join("tree");
        git(repo, &["worktree", "add", "-q", tree.to_str().unwrap(), "topics/card"]);
        let board = topics_server_usage::projects::project_id_for_path(&repo.to_string_lossy());
        sql(
            app,
            format!(
                r#"INSERT INTO board_settings (project_id, max_agents, review_checks) VALUES ('{board}', 0, '[{{"name":"bar","cmd":"{cmd}"}}]');
                   INSERT INTO worktrees (id, project_id, name, branch_name, mode, abs_path, status, created_at, updated_at)
                     VALUES ('w1','p1','one','topics/card','branch','{}','ready','x','x');
                   INSERT INTO task_attempts (id, task_id, idx, worktree_id, state, created_at) VALUES ('a1','t1',0,'w1','done','x');
                   UPDATE tasks SET status = 'in_progress' WHERE id = 't1';"#,
                tree.display()
            ),
        );
        tree
    }

    async fn legs(app: &Arc<App>) -> ChecksLeg {
        let project = value(app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
        for _ in 0..600 {
            let project = project.clone();
            let leg = blocking(&desk(app), move |desk| desk.run_checks_gate("t1", &project, 500, false)).await.unwrap().expect("a gate applies");
            if leg != ChecksLeg::Pending {
                return leg;
            }
        }
        panic!("the round never ended");
    }

    fn checks_of_card(app: &Arc<App>) -> (Option<String>, Option<String>) {
        (value(app, "SELECT checks_state FROM tasks WHERE id = 't1'"), value(app, "SELECT checks_commit FROM tasks WHERE id = 't1'"))
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_delivery_is_measured_by_its_commands_and_a_red_one_is_refused() {
        for (cmd, ok, state) in [("test -f card.txt", true, "pass"), ("test -f absent.txt", false, "fail")] {
            let folder = Folder::new("gate");
            let app = app(&folder);
            let repo = folder.0.join("repo");
            repository(&repo);
            let tree = delivering(&app, &folder, &repo, cmd);
            review(&app);

            let ChecksLeg::Verdict(verdict) = legs(&app).await else { panic!("no verdict for {cmd}") };
            assert_eq!(verdict.ok, ok, "{}", verdict.comment);
            assert_eq!(checks_of_card(&app), (Some(state.into()), Some(git(&tree, &["rev-parse", "HEAD"]))));
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_card_in_review_with_no_verdict_is_measured_by_the_sweep() {
        let folder = Folder::new("sweep-measure");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        delivering(&app, &folder, &repo, "test -f card.txt");
        review(&app);
        sql(&app, "UPDATE tasks SET status = 'review' WHERE id = 't1';".into());

        blocking(&desk(&app), |desk| desk.sweep_auto_land()).await.unwrap();
        until(|| checks_of_card(&app).0.as_deref() == Some("pass")).await;
        assert_eq!(status_of_card(&app), "review");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_red_card_in_review_goes_back_to_its_agent() {
        let folder = Folder::new("sweep-red");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        delivering(&app, &folder, &repo, "test -f card.txt");
        review(&app);
        let head = git(&repo, &["rev-parse", "topics/card"]);
        sql(
            &app,
            format!(r#"UPDATE tasks SET status = 'review', delivery_commit = '{head}', checks_state = 'fail', checks_commit = '{head}', checks_json = '[{{"name":"bar","cmd":"c","ok":false,"code":1}}]' WHERE id = 't1';"#),
        );

        blocking(&desk(&app), |desk| desk.sweep_auto_land()).await.unwrap();
        until(|| status_of_card(&app) != "review").await;
        assert!(["in_progress", "todo"].contains(&status_of_card(&app).as_str()), "{}", status_of_card(&app));
        assert_eq!(git(&repo, &["rev-parse", "main"]), git(&repo, &["rev-parse", "topics/card~1"]), "nothing was merged");
    }

    async fn until(holds: impl Fn() -> bool) {
        let end = std::time::Instant::now() + LANDS;
        while !holds() {
            assert!(std::time::Instant::now() < end, "it never held");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_quiet_copy_restarts_no_delivery() {
        let folder = Folder::new("quiet-delivery");
        let app = app(&folder);
        let env = |quiet: &str| topics_server_shared::api::Env::from([("TOPICS_QUIET".to_string(), quiet.to_string())]);
        assert!(super::sweeps::arm_pending_deliveries(&app, &env("1")).is_none());
        assert!(super::sweeps::arm_pending_deliveries(&app, &env("")).is_some());
    }

    /// The agent's own `update_task(status="review")`: a 202 while the bar runs,
    /// and the server sends the same PATCH again when nobody else does.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_delivery_whose_client_stopped_asking_reaches_review_when_the_bar_ends() {
        use tower::ServiceExt;

        let folder = Folder::new("reissue");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        delivering(&app, &folder, &repo, "sleep 1");
        review(&app);
        sql(
            &app,
            "INSERT INTO topics (id, name, slug, session_key, worktree_id, created_at, updated_at) VALUES ('abcdef12-topic','t','t','topic:abcdef12','w1','x','x');
             UPDATE tasks SET assigned_topic_id = 'abcdef12-topic' WHERE id = 't1';"
                .into(),
        );

        let mut request = axum::http::Request::builder()
            .method("PATCH")
            .uri("/api/sessions/topic%3Aabcdef12/tasks/t1")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(r#"{"status":"review","summary":"card.txt aggiunto, si guarda nel ramo","legMs":100}"#))
            .unwrap();
        let owner = topics_server_core::Caller {
            role: Some(topics_server_core::Role::Owner),
            address: std::net::Ipv4Addr::LOCALHOST.into(),
            via_tunnel: false,
            ..topics_server_core::Caller::unknown()
        };
        request.extensions_mut().insert(owner);
        let answer = app.router().with_state(app.ctx.clone()).oneshot(request).await.unwrap();
        let status = answer.status().as_u16();
        let said = axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap();
        assert_eq!(status, 202, "{}", String::from_utf8_lossy(&said));
        assert_eq!(status_of_card(&app), "in_progress");

        until(|| status_of_card(&app) == "review").await;
        assert_eq!(checks_of_card(&app).0.as_deref(), Some("pass"));
        until(|| value(&app, "SELECT CAST(COUNT(*) AS TEXT) FROM pending_deliveries").as_deref() == Some("0")).await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_green_bar_of_a_free_model_is_not_a_pass() {
        let folder = Folder::new("free");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        delivering(&app, &folder, &repo, "test -f card.txt");
        review(&app);
        sql(&app, "UPDATE tasks SET model = 'free-auto:x' WHERE id = 't1';".into());

        let ChecksLeg::Verdict(verdict) = legs(&app).await else { panic!("no verdict") };
        assert!(!verdict.ok, "{}", verdict.comment);
        assert_ne!(checks_of_card(&app).0.as_deref(), Some("pass"));
    }

    /// The CI phase's automatic land carries no look of its own: it merges nothing.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_phase_merges_nothing_on_the_automatic_path() {
        let folder = Folder::new("phase-auto");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        delivered_card(&app, &repo);
        dispatcher(&app);
        let head = git(&repo, &["rev-parse", "main"]);
        let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
        let host = app.services.get::<ReviewHost>();
        let automatic = topics_server_review::ports::ci::LandOptions { recheck: true, force: false };

        let answer = Lands::land_direct(&*host, &project, "t1", &automatic).await;

        assert!(answer["error"].is_string(), "{answer}");
        assert!(desk(&app).status("t1").is_none(), "nothing was queued");
        assert_eq!(git(&repo, &["rev-parse", "main"]), head);
    }
}
