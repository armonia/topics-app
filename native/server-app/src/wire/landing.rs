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
//! run through `server-landing::flow::Flow` (`flow.rs`): a board with a CI phase
//! goes through `server-review::CiPhase`, a repository on GitHub through its pull
//! request and merge queue (`github.rs`, which also publishes delivery branches).
//! Refused at the desk, before anything is written:
//! - a card whose turn may be live (nothing here cuts it).
//!
//! The pre-review gate and its delivery rounds are in `checks.rs` and
//! `server-landing::flow`; the measure of a node's delivery is in `node_delivery.rs`.
//!
//! The automatic land also leaves a card somebody took, and a quiet copy lands
//! nothing on its own.
//!
//! A landed card loses its worktree and its branch once main holds the work, unless
//! something in the folder is unsaved or a turn may be open in it.
//!
//! No route: `POST|GET /api/boards/:projectId/tasks/:taskId/land` are in
//! `server-tasks-api`.
//!
//! Armed: the production checkout check, the landing audit, the merged pull
//! requests, the unpushed lands and the auto-land sweep.

use std::collections::{HashMap, HashSet};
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
use topics_server_landing::ports::flow::{CheckoutRef, ChecksLeg, FlowHost};
use topics_server_landing::auto_merge::{
    declared_delivery_for, req_id_collisions, AutoMergeResult, BuildOutcome, DeclaredTask, LandSkipCode, MergePorts, ProjectScripts, RealignOutcome, RunnerGit,
    SigningRunner, SpecText, TaskAutoMerge, TaskMergeTarget,
};
use topics_server_landing::github::landing_last_look::last_look;
use topics_server_landing::github::merge_queue::MergeQueue;
use topics_server_landing::github::node_delivery_proof::WorktreeLending;
use topics_server_landing::github::merge_queue_graphql::QueuePort;
use topics_server_landing::history::land_attribution_gate::find_or_resign_violations;
use topics_server_landing::history::task_landing_content_proof;
use topics_server_landing::history::delivery_branch_ref::{self as branch_ref, resolve_delivery_branch, DeliveryBranchDeps, DeliveryBranchRef};
use topics_server_landing::history::land_carry::{advance_live_checkout, photograph_work, precheck_live_checkout, AdvanceResult, RefusalCode};
use topics_server_landing::history::land_merge_undo::{self, undo_land_merge};
use topics_server_landing::history::merged_pr_proof::{fetch_merged_pull_requests, merged_pull_request_carries, BranchPullRequest, PullRequestState};
use topics_server_landing::history::publish_delivery_branch::PublishMemory;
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
use topics_server_worktrees::ports::{BranchPorts, MergedPullPorts};

use super::tasks::Board;
use crate::App;

mod approval;
mod capture;
mod checks;
mod doors;
mod flow;
mod github;
mod live;
pub(crate) use live::{live, Live};
mod node_delivery;
mod node_proof;
pub(crate) use node_proof::NodeProofs;
mod release;
pub(super) mod records;
pub(super) use records::{deliver_to_review_by_system, record_delivery, record_landing_state};
mod sweeps;
pub(crate) use approval::BoardCards;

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

    /// Its programs are the scripts of a test.
    pub(crate) fn is_faked(&self) -> bool {
        !self.extra().is_empty()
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
        // The pace is GitHub's: a script of a test waits for nobody.
        let paced = is_github_call(&argv) && !(cfg!(test) && self.is_faked());
        let run = async {
            if paced {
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
        topics_server_core::off_the_loop(|| std::thread::scope(|scope| scope.spawn(|| runtime.block_on(run)).join())).unwrap_or_else(|_| failed("the run stopped"))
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
    /// What GitHub answered about the merge queue of each repository.
    modes: Arc<MergeQueue>,
    /// Every merged pull request already read, by repository.
    merged_index: Arc<trees::MergedPrIndex>,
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

    /// `worktreeRootDir()`, or the one of the registry.
    fn worktree_root(&self) -> PathBuf {
        if let Some(given) = self.app.upgrade().and_then(|app| app.services.find::<super::review::WorktreeRoot>()) {
            return given.0.clone();
        }
        topics_server_native_agent::host::facts::worktree_root(&self.ctx.db).into()
    }

    fn read<T>(&self, query: impl FnOnce(&Connection) -> topics_server_core::rusqlite::Result<T>) -> Answer<T> {
        self.ctx.db.read_blocking(query).map_err(|e| Thrown(e.to_string()))
    }

    fn git(&self) -> Git<'_> {
        Git::land(self.runner.as_ref())
    }

    /// The registry names the branch a worktree is on now.
    fn name_worktree_branch(&self, id: &str, branch: &str) -> Result<(), String> {
        let store = trees::WorktreeStore::new(self.ctx.db.clone(), self.runtime.clone());
        let patch = trees::WorktreePatch { branch_name: Some(branch.to_string()), ..Default::default() };
        // A thread of its own: the store blocks, and the caller may be on the runtime.
        topics_server_core::off_the_loop(|| std::thread::scope(|scope| scope.spawn(|| store.update(id, patch).map(drop).map_err(|e| e.to_string())).join())).map_err(|_| "the write stopped".to_string())?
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

/// The answer of the branch questions as the landing's ports say it.
pub(crate) fn work_word(found: trees::WorkOnMain) -> WorkOnMain {
    match found {
        trees::WorkOnMain::There => WorkOnMain::There,
        trees::WorkOnMain::Gone => WorkOnMain::Gone,
        trees::WorkOnMain::Unclear => WorkOnMain::Unclear,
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
    fn work_on_main(&self, repo: &str, sha: &str, main: &str) -> Answer<WorkOnMain> {
        Ok(work_word(trees::work_on_main(Path::new(repo), sha, main)))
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
}

impl QueueDoor for LandingHost {
    fn requeue_state(&self, cwd: &str, pr: u64) -> Answer<Option<Got<RequeueFacts>>> {
        let slug = match self.repo(cwd)? {
            Ok(slug) => slug,
            Err(why) => return Ok(Some(Err(why))),
        };
        Ok(Some(self.queue_port().requeue_state(cwd, &slug, pr)))
    }
    fn enqueue(&self, cwd: &str, id: &str, head: &str) -> Answer<Got<String>> {
        Ok(self.queue_port().enqueue(cwd, id, head).map(|()| "enqueued".to_string()))
    }
    /// Never an error: one inside a land is answered with `git merge --abort` on
    /// the repository.
    fn merge_queue_hold(&self, repo: &str, branch: &str, tip: Option<&str>, rearm: &Rearm<'_>) -> Answer<Option<QueueHold>> {
        Ok(self.queue_hold(repo, branch, tip, rearm))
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
                        into_default: pr.into_default,
                        base: None,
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

/// The steps of the crate; the pull request land goes through `github.rs`.
impl LandingSteps for LandingHost {
    fn green_pull_request_head(&self, repo: &str, branch: &str, tip: &str) -> Answer<Option<String>> {
        Ok(topics_server_landing::auto_merge::green_head(&self.github(), repo, branch, tip))
    }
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
                into_default: pr.into_default,
            };
            pulls.iter().map(proof).collect()
        });
        // Git that breaks is no proof.
        Ok(merged_pull_request_carries(&pulls, sha, &|sha, head| is_ancestor(sha, head).unwrap_or(false)))
    }
    fn land_via_pull_request(&self, request: LandViaPrRequest<'_>) -> Answer<LandViaPr> {
        self.github_steps().land_via_pull_request(request)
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
        topics_server_core::off_the_loop(|| std::thread::scope(|scope| scope.spawn(|| runtime.block_on(turn)).join())).unwrap_or_else(|_| Err("the GitHub queue stopped".into()))
    }
    fn change_undone_on(&self, repo: &Path, base: &str, tip: &str, main_ref: &str) -> Option<bool> {
        change_undone::change_undone_on(self, &repo.to_string_lossy(), base, tip, main_ref)
    }
    fn some_hunk_undone_on(&self, repo: &Path, base: &str, tip: &str, main_ref: &str, paths: &[String]) -> Option<bool> {
        change_undone::some_hunk_undone_on(self, &repo.to_string_lossy(), base, tip, main_ref, paths)
    }
    // The four below serve the node checkouts.
    fn install_deps(&self, checkout: &Path) -> Result<(), String> {
        let done = self.install_dependencies(&checkout.to_string_lossy()).map_err(|t| t.0)?;
        if done.timed_out || done.ok != done.attempted {
            return Err(format!("{} of {} installs done", done.ok.unwrap_or(0), done.attempted.unwrap_or(0)));
        }
        Ok(())
    }
    fn discard_worktree(&self, repo: Option<&Path>, path: &Path) {
        let repo = repo.map(|r| r.to_string_lossy().into_owned()).unwrap_or_default();
        if let Err(error) = Checkouts::discard(self, &repo, &path.to_string_lossy()) {
            eprintln!("[landing] {}", error.0);
        }
    }
    fn drop_registrations_of(&self, repo: &Path, path: &Path) {
        worktree_discard::drop_registrations_of(repo, path);
    }
    fn worktree_repo_of(&self, path: &Path) -> Option<PathBuf> {
        worktree_discard::worktree_repo_of(path)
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

/// GitHub for the branches a squash merge leaves behind.
impl MergedPullPorts for LandingHost {
    fn merged_pulls_of(&self, repo: &Path, branch: &str) -> Result<Vec<trees::MergedPull>, String> {
        let cwd = repo.to_string_lossy();
        let slug = self.repo(&cwd).map_err(|thrown| thrown.0)??;
        let pulls = fetch_merged_pull_requests(self.runner.as_ref(), &cwd, &slug, branch, timeouts::QUERY)?;
        let merged = |pr: BranchPullRequest| {
            let number = u64::try_from(pr.number?).ok()?;
            Some(trees::MergedPull { number, merge_commit: pr.merge_commit, head_ref_oid: pr.head_ref_oid, into_default: pr.into_default == Some(true) })
        };
        Ok(pulls.into_iter().filter_map(merged).collect())
    }
    fn merged_pulls(&self, repo: &Path) -> Result<trees::MergedPullsByBranch, String> {
        let cwd = repo.to_string_lossy();
        let slug = self.repo(&cwd).map_err(|thrown| thrown.0)??;
        self.merged_index.read(&slug, &|argv| {
            let out = self.runner.run(&Command { argv, cwd: Some(&cwd), timeout: timeouts::QUERY, ..Command::default() });
            trees::GitResult { code: out.code, stdout: out.stdout, stderr: out.stderr }
        })
    }
    fn fetch_origin(&self, repo: &Path) {
        let cwd = repo.to_string_lossy();
        self.runner.git(&cwd, &["fetch", "--quiet", "--no-tags", "origin"], timeouts::WRITE);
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
    /// A base redone after a conflict: the card and the registry still name the old branch.
    fn redone_as(&self, task_id: &str, branch: &str) -> String {
        self.read(|db| topics_server_landing::conflict::redone_branch(db, task_id, branch)).unwrap_or_else(|error| {
            eprintln!("[landing] ordered branch of {task_id}: {}", error.0);
            branch.to_string()
        })
    }
    fn adopt_branch(&self, task_id: &str, branch: &str) {
        let adopted = self.worktree_of(task_id).map_err(|t| t.0).and_then(|found| match found {
            Some(worktree) => self.name_worktree_branch(&worktree.id, branch),
            None => Ok(()),
        });
        if let Err(error) = adopted {
            eprintln!("[landing] {task_id}: worktree not moved to {branch}: {error}");
        }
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
    /// What the merged pull requests say of the branches of closing cards.
    pub(crate) merged_branches: trees::MergedBranchReader,
    /// The lanes of the lands.
    pub(crate) queue: LandingQueue,
    merge_queue: Arc<MergeQueue>,
    /// The publications of delivery branches already done.
    published: PublishMemory,
    auto_merge: Arc<TaskAutoMerge>,
    flow: OnceLock<Arc<Flow>>,
    held: Mutex<HashMap<String, LandRunOpts>>,
    nodes: node_delivery::NodeDeliveries,
}

// Several of these are for `server-tasks-api` and `server-dispatcher`, which do
// not call them yet.
#[allow(dead_code)]
impl LandingDesk {
    fn new(ctx: Ctx, app: Weak<App>, state_dir: &Path, runtime: tokio::runtime::Handle) -> Self {
        let runner = Arc::new(BoundedRunner::default());
        let merge_queue = Arc::new(MergeQueue::new(runner.clone(), Arc::new(QueueFile(state_dir.join(".state").join("merge-queue.json")))));
        let host = LandingHost { ctx, app, runner: runner.clone(), runtime, modes: merge_queue.clone(), merged_index: Arc::default() };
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
        Self { host, merged_branches: Default::default(), queue: LandingQueue::default(), merge_queue, published: PublishMemory::default(), auto_merge, flow: OnceLock::new(), held: Mutex::default(), nodes: Default::default() }
    }

    fn flow_host(&self) -> flow::Host {
        let signing = Arc::new(SigningRunner { runner: self.host.runner.clone(), identity: Arc::new(self.host.clone()) });
        flow::host(self.host.app.clone(), self.host.runtime.clone(), self.auto_merge.clone(), signing)
    }

    fn flow(&self) -> &Arc<Flow> {
        self.flow.get_or_init(|| flow::build(self.flow_host(), self.queue.clone()))
    }

    // The three below are asked by a read of the board, which building the flow does
    // itself: a flow not built yet knows nothing.

    /// A node's delivery is being measured here, or waits for a place.
    pub(crate) fn measures_on_a_node(&self, task_id: &str) -> bool {
        self.flow.get().and_then(|flow| flow.node_meter()).is_some_and(|meter| meter.is_measuring(task_id) || meter.is_queued(task_id))
    }

    pub(crate) fn land_fell(&self, project_id: &str, task_id: &str, delivery: Option<&str>) -> bool {
        self.flow.get().is_some_and(|flow| flow.land_fell(project_id, task_id, delivery))
    }

    pub(crate) fn main_was_red(&self, project_id: &str) -> bool {
        self.flow.get().is_some_and(|flow| flow.main_was_red(project_id))
    }

    /// Why the card cannot be landed here, asked before anything is written.
    fn land_refusal(&self, task_id: &str) -> Option<String> {
        if self.flow_host().turn_may_be_live(task_id) || self.flow_host().assigned_session_is_live(task_id) {
            return Some(not_wired("server-dispatcher::TaskDispatcher (a turn of this card may be live and nobody can cut it)"));
        }
        None
    }

    fn options(force: bool, signer: &str) -> LandRunOpts {
        LandRunOpts { force, signer: Some(signer.to_string()).filter(|s| !s.is_empty()), ..LandRunOpts::default() }
    }

    /// `enqueueLand`: through the CI phase of a board that has one. An error
    /// means nothing was queued and nothing written.
    pub(crate) fn enqueue_land(&self, project_id: &str, task_id: &str, force: bool, signer: &str) -> Result<LandingTicket, String> {
        if let Some(why) = self.land_refusal(task_id) {
            return Err(why);
        }
        Ok(self.flow().enqueue_land(project_id, task_id, Self::options(force, signer)))
    }

    /// `landDirect`: the land behind the CI phase, for the phase itself. `None`
    /// options are those of a person.
    pub(crate) fn land_direct(&self, project_id: &str, task_id: &str, force: bool, signer: &str) -> Result<LandingTicket, String> {
        if let Some(why) = self.land_refusal(task_id) {
            return Err(why);
        }
        let opts = self.held_options(task_id).unwrap_or_else(|| Self::options(force, signer));
        Ok(self.flow().land_direct(project_id, task_id, opts))
    }

    /// The options of a land the CI phase is about to ask back (a board that
    /// lands first and measures after): the phase carries only two flags, and the
    /// automatic land comes with its last look.
    fn hold_options(&self, task_id: &str, opts: Option<LandRunOpts>) {
        let mut held = self.held.lock().unwrap_or_else(|p| p.into_inner());
        match opts {
            Some(opts) => held.insert(task_id.to_string(), opts),
            None => held.remove(task_id),
        };
    }

    fn held_options(&self, task_id: &str) -> Option<LandRunOpts> {
        self.held.lock().unwrap_or_else(|p| p.into_inner()).remove(task_id)
    }

    fn has_held_options(&self, task_id: &str) -> bool {
        self.held.lock().unwrap_or_else(|p| p.into_inner()).contains_key(task_id)
    }

    /// The land the CI phase asks of itself. An automatic one that brings no look
    /// of its own is offered to the lander, never merged from here.
    pub(crate) fn land_from_phase(&self, project_id: &str, task_id: &str, force: bool, automatic: bool) -> Result<LandingTicket, String> {
        if automatic && !self.has_held_options(task_id) {
            self.try_auto_land(project_id, task_id)?;
            return Err("the automatic land is offered to the lander".to_string());
        }
        self.land_direct(project_id, task_id, force, "")
    }

    /// `enqueueLandOnDone`: a card dragged to Done lands when the board's switch
    /// says so.
    pub(crate) fn enqueue_land_on_done(&self, project_id: &str, task_id: &str, branch: &str) -> Result<Option<LandingTicket>, String> {
        if let Some(why) = self.land_refusal(task_id) {
            return Err(why);
        }
        Ok(self.flow().enqueue_land_on_done(project_id, task_id, branch))
    }

    /// Sends back a card closed over a CI that never gave a verdict. `true`: held.
    pub(crate) fn hold_done_for_silent_ci(&self, project_id: &str, task_id: &str) -> bool {
        self.flow().hold_done_for_silent_ci(project_id, task_id)
    }

    /// Why this server must not merge the card on its own: what refuses a land a
    /// person asks, and a card somebody took.
    fn auto_land_refusal(&self, task_id: &str) -> Option<String> {
        if let Some(why) = self.land_refusal(task_id) {
            return Some(why);
        }
        let held = self.host.read(|db| {
            let known = db.query_row("SELECT 1 FROM tasks WHERE id = ?1", [task_id], |_| Ok(())).optional()?;
            Ok(known.and_then(|()| topics_server_core::step_owners::is_held(db, task_id).ok()))
        });
        match held {
            Ok(Some(false)) => None,
            Ok(Some(true)) => Some("a person has taken this card".into()),
            _ => Some("the card is unreadable".into()),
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

    /// A bar that just turned green: the scheduled review starts now, not at the next sweep.
    pub(crate) fn start_scheduled_pass_on_green(&self, card: &serde_json::Value) -> Result<(), String> {
        self.quiet_refusal()?;
        self.flow().start_scheduled_pass_on_green(card);
        Ok(())
    }

    /// `sightDelegatedNow`.
    pub(crate) fn sight_delegated(&self, task_id: &str, project_id: &str) -> bool {
        FlowHost::sight_delegated(&self.flow_host(), task_id, project_id)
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

    pub(crate) fn is_delivering(&self, task_id: &str) -> bool {
        self.flow().is_delivering(task_id)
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

    /// `switchTaskBranch`: the card's live worktree moves to a branch of this name.
    /// The same name asked twice (a retried round) lands on the branch already made.
    fn switch_task_branch(&self, task_id: &str, branch: &str) -> Result<bool, String> {
        let worktree = self.host.worktree_of(task_id).map_err(|t| t.0)?;
        let Some(worktree) = worktree.filter(|w| w.mode == "branch") else { return Ok(false) };
        let made = self.host.runner.git(&worktree.abs_path, &["switch", "-C", branch], timeouts::QUERY);
        if made.code != 0 {
            return Err(made.stderr.trim().to_string());
        }
        self.host.name_worktree_branch(&worktree.id, branch).map(|()| true)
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
    let lending = WorktreeLending::default();
    app.services.put(Arc::new(lending.clone()));
    app.services.put(Arc::new(NodeProofs::new(Arc::downgrade(app), runtime.clone(), lending)));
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
mod tests;
