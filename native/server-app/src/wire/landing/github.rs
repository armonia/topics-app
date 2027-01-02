//! GitHub for the landing: the pull request port of `server-review::api::ci::Gh`
//! behind the landing's own traits, what the merge queue says of a branch
//! (`card-pull-request.ts`), and the publication of a card's branch.

use std::future::Future;
use std::path::Path;
use std::sync::Arc;

use serde_json::Value;
use topics_server_core::js;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_landing::auto_merge::{CrateSteps, LandSkipCode};
use topics_server_landing::github::merge_queue_ejection::{decide_ejection, EjectionRetry, EnqueueRefusal, GhEjection};
use topics_server_landing::github::merge_queue_graphql::GithubQueue;
use topics_server_landing::github::queue_red_hold::{ci_state, judge_queue_red, QueueRedVerdict, IS_REPAIR_BRANCH, REPAIR_CLOSED_AT};
use topics_server_landing::history::merged_pr_proof::{fetch_merged_pull_requests, BranchPullRequest};
use topics_server_landing::history::publish_delivery_branch::{open_draft_pull_request, Delivery, PublishMode, PublishOutcome, Publisher};
use topics_server_landing::ports::history::{BranchPublisher, DraftPullRequests, DraftRef, OpenPullRequest, OtherRounds, PushRefusal};
use topics_server_landing::ports::*;
use topics_server_review::api::ci as ci_api;
use topics_server_tasks::side::cards::pull_request as card_pr;
use topics_server_worktrees::api as trees;

use super::{LandingDesk, LandingHost};
use crate::wire::review::RunnerSpawn;

/// `githubPort()`: every `git` and `gh` call through the landing's runner, behind
/// the GitHub gate.
pub(super) struct Github {
    gh: ci_api::Gh,
    runtime: tokio::runtime::Handle,
    runner: Arc<dyn Runner>,
}

impl Github {
    /// Waits from any thread, one of the runtime's included.
    fn wait<T: Send>(&self, work: impl Future<Output = T> + Send) -> Result<T, String> {
        topics_server_core::off_the_loop(|| std::thread::scope(|scope| scope.spawn(|| self.runtime.block_on(work)).join())).map_err(|_| "the call to GitHub stopped".to_string())
    }

    fn ask<T: Send>(&self, work: impl Future<Output = Result<T, String>> + Send) -> Result<T, String> {
        self.wait(work)?
    }

    fn port(&self) -> &dyn ci_api::GithubPort {
        &self.gh
    }
}

fn number(pr: u64) -> Result<i64, String> {
    i64::try_from(pr).map_err(|_| format!("no pull request #{pr}"))
}

fn unsigned(pr: i64) -> Result<u64, String> {
    u64::try_from(pr).map_err(|_| format!("no pull request #{pr}"))
}

impl GithubPulls for Github {
    fn repo(&self, cwd: &str) -> Got<String> {
        self.ask(self.port().repo(cwd))
    }
    fn push(&self, cwd: &str, sha: &str, branch: &str, lease: Option<&str>) -> Got<Pushed> {
        Ok(match self.ask(self.port().push(cwd, sha, branch, lease))? {
            ci_api::Pushed::Done => Pushed::Pushed,
            ci_api::Pushed::NonFastForward => Pushed::NonFastForward,
        })
    }
    fn remote_head(&self, cwd: &str, branch: &str) -> Got<Option<String>> {
        self.ask(self.port().remote_head(cwd, branch))
    }
    fn contains(&self, cwd: &str, sha: &str, of: &str) -> Got<bool> {
        self.ask(self.port().contains(cwd, sha, of))
    }
    fn open_pull_request(&self, cwd: &str, repo: &str, branch: &str) -> Got<Option<OpenPull>> {
        let found = self.ask(self.port().open_pull_request(cwd, repo, branch))?;
        found.map(|pr| Ok(OpenPull { number: unsigned(pr.number)?, head_ref_oid: pr.head_ref_oid, base_ref_oid: pr.base_ref_oid })).transpose()
    }
    fn draft_pull_request(&self, cwd: &str, repo: &str, branch: &str, title: &str, body: &str) -> Got<u64> {
        unsigned(self.ask(self.port().draft_pull_request(cwd, repo, branch, title, body))?.number)
    }
    fn mark_ready(&self, cwd: &str, repo: &str, pr: u64) -> Got<()> {
        self.ask(self.port().mark_ready(cwd, repo, number(pr)?))
    }
    fn enable_auto_merge(&self, cwd: &str, repo: &str, pr: u64, subject: &str, queue: bool) -> Got<()> {
        self.ask(self.port().enable_auto_merge(cwd, repo, number(pr)?, subject, queue))
    }
    fn disable_auto_merge(&self, cwd: &str, repo: &str, pr: u64) -> Got<()> {
        self.ask(self.port().disable_auto_merge(cwd, repo, number(pr)?))
    }
    fn pull_request_state(&self, cwd: &str, repo: &str, pr: u64) -> Got<PullStatus> {
        let state = self.ask(self.port().pull_request_state(cwd, repo, number(pr)?))?;
        Ok(PullStatus {
            is_draft: state.is_draft,
            merged: state.merged,
            merge_commit: state.merge_commit,
            checks_pending: state.checks_pending,
            checks_green: state.checks_green,
        })
    }
}

impl ConflictPulls for Github {
    fn close_pull_request(&self, cwd: &str, repo: &str, pr: u64, comment: &str) -> Got<()> {
        self.ask(self.port().close_pull_request(cwd, repo, number(pr)?, comment))
    }
}

impl DraftPullRequests for Github {
    fn repo(&self, cwd: &str) -> Result<String, String> {
        GithubPulls::repo(self, cwd)
    }
    fn merged_pull_requests(&self, cwd: &str, repo: &str, branch: &str) -> Result<Vec<BranchPullRequest>, String> {
        fetch_merged_pull_requests(self.runner.as_ref(), cwd, repo, branch, timeouts::QUERY)
    }
    fn remote_head(&self, cwd: &str, branch: &str) -> Result<Option<String>, String> {
        GithubPulls::remote_head(self, cwd, branch)
    }
    fn draft_pull_request(&self, cwd: &str, repo: &str, branch: &str, title: &str, body: &str) -> Result<DraftRef, String> {
        let draft = self.ask(self.port().draft_pull_request(cwd, repo, branch, title, body))?;
        Ok(DraftRef { number: draft.number, url: draft.url })
    }
    fn open_pull_requests(&self, cwd: &str, repo: &str) -> Result<Vec<OpenPullRequest>, String> {
        let open = self.ask(self.port().open_pull_requests(cwd, repo))?;
        Ok(open.into_iter().map(|p| OpenPullRequest { number: p.pr.number, head_ref_name: p.head_ref_name, title: p.title }).collect())
    }
    fn set_pull_request_title(&self, cwd: &str, repo: &str, number: i64, title: &str) -> Result<(), String> {
        self.ask(self.port().set_pull_request_title(cwd, repo, number, title))
    }
    fn close_other_rounds(&self, rounds: &OtherRounds<'_>) -> Result<Vec<String>, String> {
        let round = ci_api::Round { cwd: rounds.cwd, repo: rounds.repo, task_id: rounds.task_id, branch: rounds.branch, base_branch: rounds.base_branch };
        Ok(self.wait(ci_api::close_other_rounds(self.port(), round, Some(rounds.keep), rounds.comment))?.problems)
    }
}

/// `ensureBranchOnOrigin`.
impl BranchPublisher for LandingHost {
    fn is_plain_branch_name(&self, name: &str) -> bool {
        trees::is_plain_branch_name(name)
    }
    fn ensure_on_origin(&self, repo: &str, branch: &str) -> Result<(), PushRefusal> {
        trees::ensure_branch_on_origin(self, Some(Path::new(repo)), branch).map_err(|no| PushRefusal { reason: no.reason, guard: no.guard })
    }
}

/// What the board reads of the pull request of a branch.
impl card_pr::PullRequestSource for LandingHost {
    fn github_repo(&self, cwd: &str) -> Result<String, String> {
        self.repo(cwd).map_err(|t| t.0)?
    }
    fn run_command(&self, argv: &[String], cwd: &str) -> card_pr::Ran {
        let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
        let out = self.runner.run(&Command { argv: &argv, cwd: Some(cwd), timeout: timeouts::QUERY, ..Command::default() });
        card_pr::Ran { code: i64::from(out.code), out: out.stdout, err: out.stderr }
    }
}

/// What the board does about a pull request the queue threw out.
struct Back<'a> {
    host: &'a LandingHost,
    repo_path: &'a str,
    rearm: &'a Rearm<'a>,
}

impl Back<'_> {
    fn enqueue(&self, pr: u64, head: &str) -> Result<(), EnqueueRefusal> {
        let refused = |error: String, later: bool| EnqueueRefusal { error, later };
        match (self.rearm.enqueue)(pr, head) {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(no)) => Err(refused(no.error, no.later == Some(true))),
            Err(thrown) => Err(refused(thrown.0, false)),
        }
    }
}

impl card_pr::QueueReturn for Back<'_> {
    fn enqueue_pull_request(&self, number: i64, head: &str) -> Result<String, String> {
        let pr = unsigned(number)?;
        self.enqueue(pr, head).map(|()| "enqueued".to_string()).map_err(|no| no.error)
    }
    /// The merge group's jobs say whether the red is the card's own.
    fn queue_ejection(&self, request: Value) -> Value {
        let (Some(pr), Some(head)) = (request["number"].as_u64(), request["head"].as_str()) else { return Value::Null };
        let slug = self.host.repo(self.repo_path).map_err(|t| t.0).and_then(|found| found);
        let repo = slug.as_deref().unwrap_or("<owner>/<repo>");
        let reads = GhEjection { runner: self.host.runner.as_ref(), cwd: self.repo_path, repo, pr };
        let evidence = slug.clone().and_then(|_| reads.evidence(request["ejectedAt"].as_str()));
        let enqueue = |pr: u64, head: &str| self.enqueue(pr, head);
        let retry = (request["retry"] == true).then(|| EjectionRetry { earlier_red: request["earlierRed"] == true, enqueue: &enqueue });
        let branch = request["branch"].as_str().unwrap_or_default();
        let queue_red = |run: u64| self.host.queue_red(self.repo_path, run, request["ejectedAt"].as_str(), branch);
        serde_json::to_value(decide_ejection(&evidence, &reads, pr, head, repo, retry.as_ref(), Some(&queue_red))).unwrap_or(Value::Null)
    }
}

/// The hold as the land reads it. `None` when the value says nothing.
fn hold_of(said: Value) -> Option<QueueHold> {
    let code = match said["code"].as_str()? {
        "merge-queue-ejected-red" => LandSkipCode::MergeQueueEjectedRed,
        "pull-request-land-failed" => LandSkipCode::PullRequestLandFailed,
        _ => LandSkipCode::PullRequestWaitingCi,
    };
    let reason = said["reason"].as_str()?.to_string();
    Some(QueueHold { code, reason, note: said["note"].as_str().map(str::to_string) })
}

impl LandingHost {
    pub(super) fn github(&self) -> Github {
        let home = self.app.upgrade().map(|app| app.root.to_string_lossy().into_owned()).unwrap_or_default();
        let gh = ci_api::Gh { spawn: Arc::new(RunnerSpawn(self.runner.clone())), home };
        Github { gh, runtime: self.runtime.clone(), runner: self.runner.clone() }
    }

    /// `createQueueRedGate`: the state from the checkout's `origin/ci-state`, the repair cards from the board.
    pub(super) fn queue_red(&self, repo_path: &str, run_id: u64, ejected_at: Option<&str>, branch: &str) -> QueueRedVerdict {
        let Some(state) = ci_state(self.runner.as_ref(), repo_path) else { return QueueRedVerdict::None };
        let unreadable = std::cell::Cell::new(false);
        let repaired_at = |test: &str, since: &str| {
            let found = self.read(|db| db.query_row(REPAIR_CLOSED_AT, [test, since], |r| r.get::<_, String>(0)).optional());
            found.unwrap_or_else(|_| {
                unreadable.set(true);
                None
            })
        };
        let repair = self.read(|db| db.query_row(IS_REPAIR_BRANCH, [branch], |_| Ok(())).optional()).map(|found| found.is_some());
        let repair = repair.unwrap_or_else(|_| {
            unreadable.set(true);
            false
        });
        let verdict = judge_queue_red(&state, run_id, ejected_at, &repaired_at, js::now_ms(), repair);
        // A board that cannot be read judges nothing: the queue is judged as before.
        if unreadable.get() {
            QueueRedVerdict::None
        } else {
            verdict
        }
    }

    pub(super) fn queue_port(&self) -> GithubQueue {
        GithubQueue { runner: self.runner.clone(), modes: self.modes.clone() }
    }

    /// The land's own steps that talk to GitHub.
    pub(super) fn github_steps(&self) -> CrateSteps {
        CrateSteps { runner: self.runner.clone(), repos: Arc::new(self.clone()), github: Arc::new(self.github()), queue: Arc::new(self.queue_port()) }
    }

    /// `mergeQueueHold`: why the land stops before any realign, push or local
    /// gate. A GitHub that says nothing holds nothing.
    pub(super) fn queue_hold(&self, repo: &str, branch: &str, tip: Option<&str>, rearm: &Rearm<'_>) -> Option<QueueHold> {
        let read = card_pr::read_card_pull_request(self, repo, branch);
        let back = Back { host: self, repo_path: repo, rearm };
        let approved = card_pr::Rearm { approved_at: rearm.approved_at.clone(), forced_at: rearm.forced_at.clone() };
        card_pr::merge_queue_hold(&back, &read, repo, branch, tip, Some(&approved)).and_then(hold_of)
    }
}

impl LandingDesk {
    /// `publishDeliveryBranch`: the card's own branch on origin, with its draft
    /// pull request, or why the review is refused.
    pub(crate) fn publish_delivery(&self, repo_path: &str, branch: &str, mode: &str, commit: Option<&str>, task_id: &str) -> PublishOutcome {
        let host = &self.host;
        let drafts: Arc<dyn DraftPullRequests> = Arc::new(host.github());
        let open = |repo: &str, branch: &str, task: Option<&str>| open_draft_pull_request(&drafts, host, &self.published, repo, branch, task);
        let mode = match mode {
            "publish-script" => PublishMode::PublishScript,
            "none" => PublishMode::None,
            _ => PublishMode::Github,
        };
        let delivery = Delivery { repo_path: Some(repo_path), branch, mode, commit, task_id: Some(task_id) };
        Publisher { runner: host.runner.as_ref(), branches: host, open_pull_request: &open, memory: &self.published }.publish(&delivery, js::now_ms())
    }
}

/// Keeps the decision's two codes in step with [`hold_of`].
#[cfg(test)]
mod tests {
    use topics_server_landing::github::merge_queue_ejection::EjectionDecision;

    use super::*;

    #[test]
    fn an_ejection_decision_reads_as_its_hold() {
        let red = serde_json::to_value(EjectionDecision::MergeQueueEjectedRed { reason: "red".into() }).unwrap();
        assert_eq!(hold_of(red).map(|h| h.code), Some(LandSkipCode::MergeQueueEjectedRed));
        let waiting = serde_json::to_value(EjectionDecision::PullRequestWaitingCi { reason: "wait".into(), note: Some("n".into()) }).unwrap();
        assert_eq!(hold_of(waiting).map(|h| (h.code, h.note)), Some((LandSkipCode::PullRequestWaitingCi, Some("n".into()))));
        assert_eq!(hold_of(Value::Null).map(|h| h.code), None);
    }
}
