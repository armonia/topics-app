//! The steps of a land that the other groups of this crate wrote, behind the
//! land's own trait. Only names change here.

use std::collections::HashSet;
use std::sync::Arc;

use topics_server_core::js::now_ms;

use super::types::LandSkipCode;
use crate::github::land_stall::{LandStall, StallAnswer};
use crate::github::land_via_pull_request::{
    land_via_pull_request, requeue_note, GitMain, LandInput, LandPorts, LandViaPrResult, RealPace,
};
use crate::github::landing_last_look::last_look;
use crate::github::merge_queue_graphql::QueuePort;
use crate::history::land_attribution_gate::find_or_resign_violations;
use crate::history::land_carry::{
    advance_live_checkout, photograph_work, precheck_live_checkout, AdvanceResult, RefusalCode,
};
use crate::history::land_merge_undo::{self, undo_land_merge};
use crate::history::merged_pr_proof::{
    merged_pull_request_carries, BranchPullRequest, PullRequestState,
};
use crate::history::task_landing_content_proof::content_proof;
use crate::history::Git;
use crate::ports::history::RepoReads;
use crate::ports::*;

pub struct CrateSteps {
    /// One that signs commits: see `SigningRunner`.
    pub runner: Arc<dyn Runner>,
    pub repos: Arc<dyn RepoReads>,
    pub github: Arc<dyn GithubPulls>,
    pub queue: Arc<dyn QueuePort>,
}

impl CrateSteps {
    fn git(&self) -> Git<'_> {
        Git::land(self.runner.as_ref())
    }
}

fn advance(result: std::io::Result<AdvanceResult>) -> Answer<Advance> {
    Ok(match result.map_err(|error| Thrown(error.to_string()))? {
        Ok(kept) => Advance {
            ok: true,
            kept,
            ..Advance::default()
        },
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

/// The read behind `green_pull_request_head`. Whatever GitHub cannot say is "no".
pub fn green_head(
    github: &dyn GithubPulls,
    repo_path: &str,
    branch: &str,
    tip: &str,
) -> Option<String> {
    let repo = github.repo(repo_path).ok()?;
    let pr = github.open_pull_request(repo_path, &repo, branch).ok()??;
    if pr.head_ref_oid.as_deref() != Some(tip) {
        return None;
    }
    let state = github
        .pull_request_state(repo_path, &repo, pr.number)
        .ok()?;
    (!state.checks_pending && state.checks_green).then(|| tip.to_string())
}

impl LandingSteps for CrateSteps {
    fn green_pull_request_head(
        &self,
        repo: &str,
        branch: &str,
        tip: &str,
    ) -> Answer<Option<String>> {
        Ok(green_head(self.github.as_ref(), repo, branch, tip))
    }

    fn undo_merge(&self, merge: LandMerge<'_>) -> Answer<Option<String>> {
        let LandMerge {
            cwd,
            branch,
            default_branch,
            before,
            live,
        } = merge;
        Ok(undo_land_merge(
            self.git(),
            &land_merge_undo::LandMerge {
                cwd,
                branch,
                default_branch,
                before,
                live,
            },
        ))
    }

    fn attribution(
        &self,
        repo: &str,
        branch: &str,
        base: &str,
        exclude: &[String],
    ) -> Answer<AttributionReading> {
        let check =
            find_or_resign_violations(self.git(), self.repos.as_ref(), repo, branch, base, exclude);
        let violations = check.violations.map(|all| {
            all.into_iter()
                .map(|v| AttributionViolation {
                    sha: v.sha,
                    why: v.why,
                })
                .collect()
        });
        Ok(AttributionReading {
            violations,
            new_tip: check.new_tip,
        })
    }

    fn last_look(&self, look: LastLook<'_>) -> Answer<Option<LastLookStop>> {
        let wanted = look
            .before_merge
            .map(|ask| move |sha: &str| ask(Some(sha)).map_err(|thrown| thrown.0));
        let wanted = wanted
            .as_ref()
            .map(|ask| ask as &dyn Fn(&str) -> Result<Option<String>, String>);
        let stop = last_look(
            self.runner.as_ref(),
            look.cwd,
            look.branch,
            look.pinned,
            wanted,
        );
        Ok(stop.map(|stop| {
            let code = if stop.code == "auto-land-stopped" {
                LandSkipCode::AutoLandStopped
            } else {
                LandSkipCode::NotAsMeasured
            };
            LastLookStop {
                code,
                reason: stop.reason,
            }
        }))
    }

    fn content_proof(
        &self,
        repo: &str,
        sha: &str,
        main: &str,
        task_id: &str,
    ) -> Answer<Option<OnMainProof>> {
        let proof = content_proof(self.git(), self.repos.as_ref(), repo, sha, main, task_id);
        Ok(proof.map(|p| OnMainProof {
            commit: p.commit,
            repo_path: p.repo_path,
        }))
    }

    fn merged_pull_request_carries(
        &self,
        got: &Got<Vec<QueuedPullRequest>>,
        sha: &str,
        is_ancestor: IsAncestor<'_>,
    ) -> Answer<bool> {
        let pulls = got.as_ref().map_err(Clone::clone).map(|pulls| {
            pulls
                .iter()
                .map(|pr| BranchPullRequest {
                    number: i64::try_from(pr.number).ok(),
                    state: match pr.state {
                        PullState::Merged => PullRequestState::Merged,
                        PullState::Closed => PullRequestState::Closed,
                        PullState::Open => PullRequestState::Open,
                    },
                    merge_commit: pr.merge_commit.clone(),
                    head_ref_oid: pr.head_ref_oid.clone(),
                    into_default: pr.into_default,
                })
                .collect()
        });
        // Git that breaks is no proof.
        Ok(merged_pull_request_carries(&pulls, sha, &|sha, head| {
            is_ancestor(sha, head).unwrap_or(false)
        }))
    }

    fn land_via_pull_request(&self, request: LandViaPrRequest<'_>) -> Answer<LandViaPr> {
        let LandViaPrRequest {
            cwd,
            branch,
            merge_message,
            expected_head,
        } = request;
        let main = GitMain(self.runner.as_ref());
        let ports = LandPorts {
            github: self.github.as_ref(),
            queue: self.queue.as_ref(),
            main: &main,
            pace: &RealPace,
        };
        Ok(
            match land_via_pull_request(
                LandInput {
                    cwd,
                    branch,
                    merge_message,
                    expected_head,
                },
                ports,
            ) {
                LandViaPrResult::Merged { base_moved, .. } => LandViaPr::Merged {
                    base_moved: base_moved.map(|m| BaseMoved {
                        expected: m.expected,
                        actual: m.actual,
                    }),
                },
                LandViaPrResult::NoPr => LandViaPr::NoPr,
                LandViaPrResult::HeadDiffers { .. } => LandViaPr::HeadDiffers,
                LandViaPrResult::MainAhead => LandViaPr::MainAhead,
                LandViaPrResult::BaseDiffers { .. } => LandViaPr::BaseDiffers,
                LandViaPrResult::WaitingCi { pr } => LandViaPr::WaitingCi { pr },
                LandViaPrResult::CiNotGreen { pr } => LandViaPr::CiNotGreen { pr },
                LandViaPrResult::Queued { pr, requeued } => {
                    let requeued = requeued.map(|r| Requeued {
                        attempt: r.attempt as i64,
                        max: r.max as i64,
                        why: Some(r.why),
                    });
                    LandViaPr::Queued { pr, requeued }
                }
                LandViaPrResult::QueueUnknown { reason } => LandViaPr::QueueUnknown { reason },
                LandViaPrResult::Failed {
                    reason,
                    no_local_merge,
                    own_red,
                    conflict,
                } => LandViaPr::Failed {
                    reason,
                    no_local_merge,
                    own_red,
                    conflict,
                },
            },
        )
    }

    fn requeue_note(&self, pr: u64, requeued: &Requeued) -> Answer<String> {
        Ok(requeue_note(pr, requeued.why.as_deref()))
    }

    fn photograph_work(&self, cwd: &str, task_id: &str) -> Answer<Option<String>> {
        Ok(photograph_work(
            self.git(),
            self.repos.as_ref(),
            cwd,
            task_id,
            now_ms(),
        ))
    }

    fn precheck_live_checkout(&self, cwd: &str, theirs: &str) -> Answer<Advance> {
        advance(precheck_live_checkout(self.git(), cwd, theirs))
    }

    fn advance_live_checkout(&self, cwd: &str, target: &str) -> Answer<Advance> {
        advance(advance_live_checkout(self.git(), cwd, target))
    }
}

impl StallCounter for LandStall {
    fn round(&self, task_id: &str, stalled: bool, now_ms: i64) -> StallRound {
        match LandStall::round(self, task_id, stalled, now_ms) {
            StallAnswer::Retry => StallRound {
                retry: true,
                rounds: None,
                since: None,
            },
            StallAnswer::GiveUp { rounds, since } => StallRound {
                retry: false,
                rounds: Some(rounds.into()),
                since: Some(since),
            },
        }
    }

    fn keep_only(&self, in_review: &[String]) {
        LandStall::keep_only(self, &in_review.iter().cloned().collect::<HashSet<_>>());
    }
}
