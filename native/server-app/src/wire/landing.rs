//! `native/server-landing` in the server without Bun.
//!
//! One [`LandingHost`] implements the ports of the automatic merge. A method
//! either calls the public service of the crate that owns it, or answers
//! `not wired: <crate>::<function>`. An error always stops a land: it never
//! merges and never deletes.
//!
//! In the registry: [`LandingDesk`], what the rest of the server asks about lands.
//! [`records`] is what the other wirings call for the landing columns of a card.
//!
//! What no land can do yet, and why:
//! - `enqueueLand` (`routes/tasks-land*.ts`) is translated in no crate;
//! - a card's delivery cannot be resolved: `carriedBranch`, `isPlainBranchName`,
//!   `integrationBranch`, `resolveLandingBaseFresh` and the own-commit questions
//!   (`own-commits.ts`, `branch-status.ts`) are public nowhere;
//! - so the auto-lander (`AutoLandDeps`, `ThreadRules`), the pull request land
//!   (`GithubPulls`), the publisher and the history passes (`AuditBoard`,
//!   `LandedCards`, `BootPasses`) are not built.
//!
//! No route: `POST|GET /api/boards/:projectId/tasks/:taskId/land` are in
//! `server-tasks-api`.
//!
//! Of Bun's landing timers only the production checkout check is armed: it asks
//! git alone. The auto-land sweep needs `enqueueLand`; the landing audit, the
//! merged pull requests and the unpushed lands need the branch questions of
//! `server-worktrees`.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use axum::Router;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_core::{dirs, Ctx};
use topics_server_fleet::api::processes::{run_bounded, SpawnOptions};
use topics_server_landing::api::{CommitStatus, LandingTicket};
use topics_server_landing::auto_merge::{
    AutoMergeResult, BuildOutcome, LandSkipCode, MergePorts, ProjectScripts, RealignOutcome, RunnerGit, SigningRunner, TaskAutoMerge, TaskMergeTarget,
};
use topics_server_landing::github::landing_last_look::last_look;
use topics_server_landing::github::merge_queue::MergeQueue;
use topics_server_landing::history::delivery_branch_ref::{self as branch_ref, resolve_delivery_branch, DeliveryBranchDeps, DeliveryBranchRef};
use topics_server_landing::history::land_carry::{advance_live_checkout, precheck_live_checkout, AdvanceResult, RefusalCode};
use topics_server_landing::history::land_merge_undo::{self, undo_land_merge};
use topics_server_landing::history::merged_pr_proof::{fetch_merged_pull_requests, merged_pull_request_carries, BranchPullRequest, PullRequestState};
use topics_server_landing::history::Git;
use topics_server_landing::ports::*;
use topics_server_landing::records::boot::{check_production_checkout, timers, Pass, Timer};
use topics_server_landing::records::path::{last_approval_at, last_forced_approval_at};
use topics_server_landing::records::queue::LandingQueue;
use topics_server_review::api::ci::{github_gate, github_lane, is_github_call, repo_from_remote, QUEUE_FULL_CODE};
use topics_server_shared::server::{boot_timer_delay::boot_timer_delay, project_scripts, quiet_mode::quiet_skip};
use topics_server_shared::shared::spec_duplicate_ids as spec;

use super::tasks::Board;
use crate::App;

const NOT_ENQUEUE: &str = "server-landing::enqueueLand";
const NOT_BASE: &str = "server-worktrees::resolveLandingBaseFresh";
const NOT_BRANCH: &str = "server-worktrees::integrationBranch";
const NOT_CARRIED: &str = "server-worktrees::carriedBranch";
const NOT_PLAIN: &str = "server-worktrees::isPlainBranchName";
const NOT_STATUS: &str = "server-worktrees::commitStatusFromRepo";
const NOT_OWN: &str = "server-worktrees::listOwnCommits";
const NOT_SCRATCH: &str = "server-worktrees::scratchDir (worktree-scratch.ts)";

fn not_wired(what: &str) -> String {
    format!("not wired: {what}")
}

fn refuse<T>(what: &str) -> Answer<T> {
    Err(Thrown(not_wired(what)))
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
}

fn project_path(db: &Connection, project_id: &str) -> topics_server_core::rusqlite::Result<Option<String>> {
    db.query_row("SELECT path FROM projects WHERE id = ?1", [project_id], |r| r.get(0)).optional()
}

impl LandingHost {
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
        if worktree.mode != "branch" || worktree.branch_name.as_deref().unwrap_or("").is_empty() {
            return Ok(None);
        }
        if self.read(|db| project_path(db, &worktree.project_id))?.unwrap_or_default().is_empty() {
            return Ok(None);
        }
        // There is a branch to land, and no way to tell into which.
        refuse(NOT_BRANCH)
    }
    fn default_branch_of(&self, _repo: &str) -> Answer<String> {
        refuse(NOT_BRANCH)
    }
    fn declared_delivery(&self, task_id: &str) -> Answer<Option<DeclaredDelivery>> {
        let known = self.read(|db| db.query_row("SELECT 1 FROM tasks WHERE id = ?1", [task_id], |_| Ok(())).optional())?;
        match known {
            None => Ok(None),
            Some(()) => refuse(NOT_CARRIED),
        }
    }
    fn own_branches(&self, _task_id: &str) -> Answer<Vec<String>> {
        refuse("server-worktrees::cardOwnBranches")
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
    fn landing_base(&self, _repo: &str, _main: &str) -> Answer<LandingBase> {
        refuse(NOT_BASE)
    }
    fn scratch_dir(&self, _kind: &str) -> Answer<String> {
        refuse(NOT_SCRATCH)
    }
    fn scratch_id(&self, _parts: &[&str]) -> Answer<String> {
        refuse(NOT_SCRATCH)
    }
    /// A deletion: never without the function that owns it.
    fn discard(&self, _repo: &str, _path: &str) -> Answer<()> {
        refuse("server-worktrees::discardScratch (worktree-scratch.ts)")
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

impl CommitFacts for LandingHost {
    fn is_plain_branch(&self, _name: &str) -> Answer<bool> {
        refuse(NOT_PLAIN)
    }
    fn carried_branch(&self, _delivery: Option<&str>, _prior: Option<&str>) -> Answer<Option<String>> {
        refuse(NOT_CARRIED)
    }
    fn commit_is_in(&self, _repo: &str, _sha: &str, _reference: &str) -> Answer<Option<bool>> {
        refuse("server-worktrees::commitIsAncestor")
    }
    fn commit_status(&self, _repo: &str, _sha: &str, _main: &str) -> Answer<CommitStatus> {
        refuse(NOT_STATUS)
    }
    fn content_is_on_main(&self, _repo: &str, _reference: &str, _main: &str) -> Answer<bool> {
        refuse("server-worktrees::branchContentIsOnMain")
    }
    fn content_was_on_main(&self, _repo: &str, _reference: &str, _main: &str) -> Answer<bool> {
        refuse("server-worktrees::branchContentWasOnMain")
    }
    fn other_local_branches(&self, _repo: &str, _branch: &str, _main: &str, _refs: &[String], _prefixes: &[String]) -> Answer<Option<Vec<String>>> {
        refuse(NOT_OWN)
    }
    fn count_own_commits(&self, _repo: &str, _branch: &str, _main: &str, _others: &[String]) -> Answer<Option<i64>> {
        refuse(NOT_OWN)
    }
    fn landed_merge_exists(&self, repo: &str, task_id: &str, main: &str) -> Answer<bool> {
        let Some(board) = self.app.upgrade().and_then(|app| app.services.find::<Board>()) else {
            return refuse("server-tasks::side::runs::landed_merge_range (no board)");
        };
        Ok(topics_server_tasks::side::runs::diff_range::landed_merge_range(&*board, repo, task_id, Some(main)).is_some())
    }
    fn migration_collision(&self, _repo: &str, _branch: &str, _main: &str) -> Answer<Option<String>> {
        refuse("server-system-around::integrations::realign_collisions (no CollisionRules)")
    }
    fn spec_id_collision(&self, _cwd: &str, _reference: &str, _main: &str) -> Answer<Option<String>> {
        refuse("server-system-around::integrations::realign_collisions (no CollisionRules)")
    }
    fn manifest_out_of_order(&self, manifest: &str) -> Answer<bool> {
        Ok(topics_server_system_around::housekeeping::manifest_order::manifest_out_of_order(manifest))
    }
}

fn occurrence_out(o: spec::RequirementOccurrence) -> RequirementOccurrence {
    RequirementOccurrence { id: o.id, title: o.title, id_start: o.id_start, id_end: o.id_end, heading_line: o.heading_line }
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
    fn install_dependencies(&self, _dir: &str) -> Answer<InstallOutcome> {
        refuse("server-worktrees::installWorktreeDeps")
    }
    fn bundle_breakage(&self, dir: &str) -> Answer<Option<String>> {
        Ok(topics_server_system_around::housekeeping::bundle::bundle_breakage_reason(Path::new(dir)))
    }
}

impl MergeMessages for LandingHost {
    fn neutralize_refused(&self, _cwd: &str, _neutral: &str) -> Answer<bool> {
        refuse("server-attention::notify::land::neutralize_refused_merge_message (no PrePushRunner)")
    }
    fn refused(&self, _cwd: &str, _parent: &str, _message: &str) -> Answer<bool> {
        refuse("server-attention: mergeMessageRefused (land-prepush-message.ts)")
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
    /// `None`: this port cannot re-enqueue.
    fn requeue_state(&self, _cwd: &str, _pr: u64) -> Answer<Option<Got<RequeueFacts>>> {
        Ok(None)
    }
    fn enqueue(&self, _cwd: &str, _id: &str, _head: &str) -> Answer<Got<String>> {
        refuse("server-landing::enqueue_pull_request (GitHub merge queue)")
    }
    fn merge_queue_hold(&self, _repo: &str, _branch: &str, _tip: Option<&str>, _rearm: &Rearm<'_>) -> Answer<Option<QueueHold>> {
        refuse("server-landing::decide_ejection (merge_queue_hold would read an ejected pull request as free)")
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

/// The steps that only ask git are the crate's own; those that need the
/// own-commit questions or a pull request port refuse.
impl LandingSteps for LandingHost {
    fn undo_merge(&self, merge: LandMerge<'_>) -> Answer<Option<String>> {
        let LandMerge { cwd, branch, default_branch, before, live } = merge;
        Ok(undo_land_merge(self.git(), &land_merge_undo::LandMerge { cwd, branch, default_branch, before, live }))
    }
    fn attribution(&self, _repo: &str, _branch: &str, _base: &str, _exclude: &[String]) -> Answer<AttributionReading> {
        refuse(NOT_OWN)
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
    fn content_proof(&self, _repo: &str, _sha: &str, _main: &str, _task_id: &str) -> Answer<Option<OnMainProof>> {
        refuse(NOT_STATUS)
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
    fn land_via_pull_request(&self, _request: LandViaPrRequest<'_>) -> Answer<LandViaPr> {
        refuse("server-review::api::ci::Gh as server-landing::ports::GithubPulls")
    }
    fn requeue_note(&self, pr: u64, requeued: &Requeued) -> Answer<String> {
        Ok(topics_server_landing::github::land_via_pull_request::requeue_note(pr, requeued.why.as_deref()))
    }
    fn photograph_work(&self, _cwd: &str, _task_id: &str) -> Answer<Option<String>> {
        refuse("server-worktrees: RepoReads for server-landing::history::land_carry::photograph_work")
    }
    fn precheck_live_checkout(&self, cwd: &str, theirs: &str) -> Answer<Advance> {
        advance(precheck_live_checkout(self.git(), cwd, theirs))
    }
    fn advance_live_checkout(&self, cwd: &str, target: &str) -> Answer<Advance> {
        advance(advance_live_checkout(self.git(), cwd, target))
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
    /// The registered projects only: the workspace scan and the folders the server
    /// merely references are not candidates here, so those cards resolve to nothing.
    fn board_repo_path(&self, board_project_id: &str) -> Option<String> {
        let paths = self.read(|db| db.prepare("SELECT path FROM projects")?.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()).ok()?;
        paths.into_iter().find(|path| topics_server_usage::projects::project_id_for_path(path) == board_project_id)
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
    /// The lanes of the lands: nothing enters them until `enqueueLand` exists.
    pub(crate) queue: LandingQueue,
    merge_queue: MergeQueue,
    auto_merge: TaskAutoMerge,
}

// `enqueue_land`, `try_merge`, `realign` and `build_client` are for
// `server-tasks-api` and `server-dispatcher`, which are not wired yet.
#[allow(dead_code)]
impl LandingDesk {
    fn new(ctx: Ctx, app: Weak<App>, state_dir: &Path) -> Self {
        let runner = Arc::new(BoundedRunner::default());
        let host = LandingHost { ctx, app, runner: runner.clone() };
        let shared = Arc::new(host.clone());
        let signing: Arc<dyn Runner> = Arc::new(SigningRunner { runner: runner.clone(), identity: shared.clone() });
        let auto_merge = TaskAutoMerge::new(MergePorts {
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
        });
        let merge_queue = MergeQueue::new(runner, Arc::new(QueueFile(state_dir.join(".state").join("merge-queue.json"))));
        Self { host, queue: LandingQueue::default(), merge_queue, auto_merge }
    }

    /// `enqueueLand`: always an error, so no caller takes a card for queued.
    pub(crate) fn enqueue_land(&self, _project_id: &str, _task_id: &str, _force: bool, _signer: &str) -> Result<LandingTicket, String> {
        Err(not_wired(NOT_ENQUEUE))
    }

    /// The last ticket of the card; `None` when no land was ever queued for it.
    pub(crate) fn status(&self, task_id: &str) -> Option<LandingTicket> {
        self.queue.status(task_id)
    }

    /// Refused before git is touched. The crate answers a port error inside a land
    /// with `git merge --abort` on the repository, which would also throw away a
    /// merge a person is resolving there; and no land could succeed yet.
    pub(crate) fn try_merge(&self, _task_id: &str, _title: &str) -> Result<AutoMergeResult, String> {
        Err(not_wired(NOT_BASE))
    }

    pub(crate) fn realign(&self, task_id: &str) -> Result<RealignOutcome, String> {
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

    pub(crate) fn runner(&self) -> &Arc<BoundedRunner> {
        &self.host.runner
    }
}

// ---- the landing columns of a card ----

/// The functions of `server-landing` that write a card. They read on a reader
/// and write through the board's one writer, so: never inside `Board::write`.
pub(super) mod records {
    use std::sync::Arc;

    use serde_json::Value;
    use topics_server_core::rusqlite::{params_from_iter, types::Value as Sql};
    use topics_server_landing::ports::{BoardRules, BoardWrite, BounceVerdict, NewComment, StatusEvent, TaskBoard};
    use topics_server_landing::records::path::{record_path_event, PathEvent, PATH_CATEGORY};
    use topics_server_landing::records::{RecordError, Records};
    use topics_server_shared::shared::media_kind;
    use topics_server_tasks::ports::Clock;
    use topics_server_tasks::pure::{board_base, comment_author};

    use super::super::review::on_board;
    use super::super::tasks::Board;

    fn sql(value: &Value) -> Sql {
        match value {
            Value::Null => Sql::Null,
            Value::Bool(b) => Sql::Integer(i64::from(*b)),
            Value::Number(n) => n.as_i64().map_or_else(|| Sql::Real(n.as_f64().unwrap_or(0.0)), Sql::Integer),
            Value::String(text) => Sql::Text(text.clone()),
            other => Sql::Text(other.to_string()),
        }
    }

    /// What `set_land_intent`, `retire_preview` and `record_path_event` ask of
    /// the board. The rest of the port belongs to reviews and merges, which the
    /// board does itself (`TaskService`): nothing here answers for them.
    struct Cards(Arc<Board>);

    fn unused(what: &str) {
        eprintln!("[landing] not wired: server-landing::TaskBoard::{what}");
    }

    impl Cards {
        fn statement(&self, change: &BoardWrite<'_>) -> Result<(String, Vec<Sql>), String> {
            match change {
                BoardWrite::Card { id, set, only_if } => {
                    let columns = set.iter().map(|(c, _)| format!("{c} = ?")).collect::<Vec<_>>().join(", ");
                    let held: String = only_if.iter().map(|(c, _)| format!(" AND {c} IS ?")).collect();
                    let mut values: Vec<Sql> = set.iter().map(|(_, v)| sql(v)).collect();
                    values.push(Sql::Text((*id).to_string()));
                    values.extend(only_if.iter().map(|(_, v)| sql(v)));
                    Ok((format!("UPDATE tasks SET {columns} WHERE id = ?{held}"), values))
                }
                BoardWrite::PathMark { task_id, event, at } => Ok((
                    "INSERT INTO activity_log (id, timestamp, category, level, title, entity_type, entity_id) VALUES (?, ?, ?, 'info', ?, 'task', ?)".into(),
                    [self.0.uuid().as_str(), at, PATH_CATEGORY, event, task_id].iter().map(|v| Sql::Text((*v).to_string())).collect(),
                )),
                other => Err(format!("not wired: server-landing::BoardWrite {other:?}")),
            }
        }
    }

    impl TaskBoard for Cards {
        fn write(&self, changes: &[BoardWrite<'_>]) -> Result<Vec<usize>, String> {
            let statements = changes.iter().map(|c| self.statement(c)).collect::<Result<Vec<_>, _>>()?;
            on_board(self.0.clone(), move |svc| {
                svc.db.execute_batch("SAVEPOINT landing_write")?;
                let done: Result<Vec<usize>, _> = statements.into_iter().map(|(sql, values)| svc.db.execute(&sql, params_from_iter(values))).collect();
                if done.is_err() {
                    svc.db.execute_batch("ROLLBACK TO landing_write")?;
                }
                svc.db.execute_batch("RELEASE landing_write")?;
                Ok(done?)
            })
        }
        /// Read on the writer: the caller holds a reader already.
        fn card(&self, id: &str) -> Option<Value> {
            let id = id.to_string();
            let found = on_board(self.0.clone(), move |svc| svc.get(&id, None)).map_err(|e| eprintln!("[landing] card: {e}")).ok()??;
            serde_json::to_value(found.task).ok()
        }
        fn card_with_counts(&self, id: &str) -> Option<Value> {
            self.card(id)
        }
        fn card_in_full(&self, id: &str) -> Option<Value> {
            self.card(id)
        }
        fn rejected_previews(&self, raw: Option<&str>) -> Vec<String> {
            topics_server_review::api::evidence::rejected_paths(raw)
        }
        fn add_comment(&self, _comment: &NewComment<'_>) -> Result<(), String> {
            unused("add_comment");
            Err("not wired: server-landing::TaskBoard::add_comment".into())
        }
        fn log_status(&self, _event: &StatusEvent<'_>) {
            unused("log_status");
        }
        fn ask_parked_children(&self, _id: &str) -> Option<Value> {
            unused("ask_parked_children");
            None
        }
        /// True: a card is never closed over steps nobody looked at.
        fn has_active_children(&self, _id: &str) -> bool {
            unused("has_active_children");
            true
        }
        fn child_left_flight(&self, _parent: &str, _by: &str) {
            unused("child_left_flight");
        }
        fn release_waits_on(&self, _blocker: &str, _at: &str) {
            unused("release_waits_on");
        }
        fn cap_review_bounce(&self, _id: &str, _to: &str, _by: &str) -> Result<BounceVerdict, String> {
            unused("cap_review_bounce");
            Err("not wired: server-landing::TaskBoard::cap_review_bounce".into())
        }
        fn agent_ask_on_thread(&self, _id: &str) -> Option<String> {
            unused("agent_ask_on_thread");
            None
        }
        fn write_system_delivery_ask(&self, _id: &str, _ask: Option<&str>, _fallback: Option<&str>) {
            unused("write_system_delivery_ask");
        }
        fn promote_review_preview(&self, _id: &str) {
            unused("promote_review_preview");
        }
        fn ensure_delivery_sheet(&self, _id: &str) {
            unused("ensure_delivery_sheet");
        }
        fn duplicate_preview_of(&self, _id: &str, _preview: &str) -> Option<String> {
            unused("duplicate_preview_of");
            None
        }
        fn notifications_seen(&self, _id: &str) {
            unused("notifications_seen");
        }
        fn late_note_written(&self, _id: &str, _project: Option<&str>) {
            unused("late_note_written");
        }
    }

    struct Rules(String);

    impl BoardRules for Rules {
        fn agent_author_sql(&self) -> &str {
            &self.0
        }
        fn status_event_enters(&self, content: &str, status: &str) -> bool {
            board_base::status_event_enters(content, status)
        }
        fn recorded_human(&self, by: &str) -> &'static str {
            if comment_author::recorded_actor("human", Some(by)) == "human" { "human" } else { "agent" }
        }
        fn is_agent_working(&self, dispatch_state: Option<&str>) -> bool {
            board_base::is_agent_working(dispatch_state)
        }
        /// Only the review decision reads it, and that one is `TaskService`'s.
        fn snapshot_columns(&self) -> &'static [&'static str] {
            &[]
        }
        fn is_delivery_sheet(&self, path: &str) -> bool {
            media_kind::is_delivery_sheet_path(Some(path))
        }
        fn is_auto_preview(&self, path: &str) -> bool {
            media_kind::is_auto_captured_preview(Some(path))
        }
        /// Only the question pass reads it, which nothing here runs.
        fn question_to_prose(&self, content: &str) -> String {
            content.to_string()
        }
    }

    fn run<T>(board: &Arc<Board>, ask: impl FnOnce(&Records) -> Result<T, RecordError>) -> Result<T, String> {
        let cards = Cards(board.clone());
        let rules = Rules(comment_author::agent_author_sql("author"));
        let now = || board.now();
        board
            .app
            .ctx
            .db
            .read_blocking(|db| Ok(ask(&Records { db, board: &cards, rules: &rules, now: &now }).map_err(|e| e.to_string())))
            .map_err(|e| e.to_string())?
    }

    /// Who decided to land the card, or nobody any more. The card as it is after.
    pub(crate) fn set_land_intent(board: &Arc<Board>, task_id: &str, who: Option<&str>, in_ci: bool) -> Result<Value, String> {
        run(board, |records| records.set_land_intent(task_id, who, in_ci))
    }

    pub(crate) fn retire_preview(board: &Arc<Board>, task_id: &str, reason: &str) -> Result<Value, String> {
        run(board, |records| records.retire_preview(task_id, reason))
    }

    /// One mark of the landing path. Best effort, as in Bun.
    pub(crate) fn path_mark(board: &Arc<Board>, task_id: &str, event: &str) -> Result<(), String> {
        let event = match event {
            "entered" => PathEvent::Entered,
            "ci_green" => PathEvent::CiGreen,
            "landed" => PathEvent::Landed,
            "approved" => PathEvent::Approved,
            "approved_over_red" => PathEvent::ApprovedOverRed,
            other => return Err(format!("unknown landing path event '{other}'")),
        };
        record_path_event(&Cards(board.clone()), task_id, event);
        Ok(())
    }
}

// ---- wiring ----

pub fn install(app: &Arc<App>) {
    app.services.put(Arc::new(LandingDesk::new(app.ctx.clone(), Arc::downgrade(app), &dirs::state_dir(&app.root))));
}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

const NOT_ARMED: &str = "[landing] not armed: auto-land sweep (not wired: server-landing::enqueueLand); landing audit, merged pull requests and unpushed lands (not wired: server-worktrees branch and own-commit questions)";

pub fn start(app: &Arc<App>) {
    static SAID: std::sync::Once = std::sync::Once::new();
    SAID.call_once(|| eprintln!("{NOT_ARMED}"));
    arm_production_check(app, &topics_server_shared::api::process_env());
}

/// Bun's timer of the production check; `None` in quiet mode.
fn production_timer(env: &topics_server_shared::api::Env) -> Option<Timer> {
    let delay = |d: Duration| Duration::from_millis(boot_timer_delay(d.as_millis() as f64, env) as u64);
    timers(&|what| quiet_skip(what, env), &delay).into_iter().find(|t| t.pass == Pass::ProductionCheckout)
}

/// `TOPICS_LIVE_CHECKOUT`, else the checkout the server runs from.
fn live_checkout(runner: &dyn Runner, root: &Path, env: &topics_server_shared::api::Env) -> Option<String> {
    if let Some(named) = env.get("TOPICS_LIVE_CHECKOUT").filter(|v| !v.is_empty()) {
        return Some(named.clone());
    }
    let out = runner.git(&root.to_string_lossy(), &["rev-parse", "--show-toplevel"], timeouts::QUERY);
    (out.code == 0).then(|| out.stdout.trim().to_string()).filter(|s| !s.is_empty())
}

fn arm_production_check(app: &Arc<App>, env: &topics_server_shared::api::Env) -> Option<tokio::task::JoinHandle<()>> {
    let timer = production_timer(env)?;
    let desk = app.services.find::<LandingDesk>()?;
    let script = app.root.join("scripts").join("live-checkout-check.sh").to_string_lossy().into_owned();
    let (root, env) = (app.root.clone(), env.clone());
    Some(tokio::spawn(async move {
        let runner = desk.runner().clone();
        let found = runner.clone();
        let Ok(Some(live)) = tokio::task::spawn_blocking(move || live_checkout(found.as_ref(), &root, &env)).await else { return };
        tokio::time::sleep(timer.first).await;
        loop {
            let (runner, script, live) = (runner.clone(), script.clone(), live.clone());
            if tokio::task::spawn_blocking(move || check_production_checkout(runner.as_ref(), &script, Some(&live))).await.is_err() {
                eprintln!("[live-checkout] controllo fallito"); // allow-italian: the line Bun logs
            }
            // The interval counts from the first run.
            tokio::time::sleep(timer.every).await;
        }
    }))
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

    #[tokio::test]
    async fn a_land_is_refused_by_name_and_the_repository_is_not_touched() {
        let folder = Folder::new("refused");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        delivered_card(&app, &repo);
        // A merge a person is resolving in the checkout.
        git(&repo, &["switch", "-qc", "other"]);
        commit(&repo, "work.txt", "theirs\n");
        git(&repo, &["switch", "-q", "main"]);
        commit(&repo, "work.txt", "ours\n");
        assert!(!Program::new("git").args(["merge", "other"]).current_dir(&repo).output().unwrap().status.success());
        std::fs::write(repo.join("work.txt"), "resolved by hand\n").unwrap();
        let (desk, head) = (desk(&app), git(&repo, &["rev-parse", "HEAD"]));

        assert_eq!(desk.enqueue_land("p", "t1", false, "me").unwrap_err(), "not wired: server-landing::enqueueLand");
        assert_eq!(desk.try_merge("t1", "title").unwrap_err(), "not wired: server-worktrees::resolveLandingBaseFresh");
        assert_eq!(desk.realign("t1").unwrap_err(), "not wired: server-worktrees::carriedBranch");
        assert_eq!(desk.landed_by_pull_request("t1", "abc").unwrap_err(), "not wired: server-worktrees::carriedBranch");
        assert_eq!(desk.status("t1"), None);
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]), head);
        assert_eq!(std::fs::read_to_string(repo.join("work.txt")).unwrap(), "resolved by hand\n");
        assert!(repo.join(".git/MERGE_HEAD").exists());
    }

    #[tokio::test]
    async fn a_worktree_to_land_asks_for_the_integration_branch_and_deletes_nothing() {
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
        assert_eq!(desk.realign("t1").unwrap_err(), "not wired: server-worktrees::integrationBranch");
        assert_eq!(desk.host.discard("repo", repo.to_str().unwrap()).unwrap_err().0, "not wired: server-worktrees::discardScratch (worktree-scratch.ts)");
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
        assert!(desk.host.commit_status("/r", "a", "main").is_err());
        assert!(desk.host.refused("/r", "a", "m").is_err());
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
}
