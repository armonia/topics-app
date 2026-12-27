//! The door of the automatic merge: what the rest of the server calls.

use std::sync::Arc;

use super::land::{comparable_main, Landing};
use super::on_main;
use super::queue::RepoQueue;
use super::realign::Realignment;
use super::target::{choose_merge_target, MergeTargetChoice};
use super::text::{filled, head, trim};
use super::types::*;
use crate::ports::*;

/// A line for the server's log, with the exception behind it when there is one.
pub type MergeLog = Arc<dyn Fn(&str, Option<&Thrown>) + Send + Sync>;

pub struct MergePorts {
    pub git: Arc<dyn LandGit>,
    pub card: Arc<dyn MergeCard>,
    pub checkouts: Arc<dyn Checkouts>,
    pub commits: Arc<dyn CommitFacts>,
    pub spec_ids: Arc<dyn SpecIds>,
    pub scripts: Arc<dyn RepoScripts>,
    pub messages: Arc<dyn MergeMessages>,
    pub pulls: Arc<dyn QueueDoor>,
    pub steps: Arc<dyn LandingSteps>,
    pub log: MergeLog,
}

impl MergePorts {
    pub(super) fn git(&self, cwd: &str, args: &[&str]) -> Answer<Output> {
        self.git.git(cwd, args)
    }

    /// Did git answer yes (exit 0).
    pub(super) fn holds(&self, cwd: &str, args: &[&str]) -> Answer<bool> {
        Ok(self.git(cwd, args)?.code == 0)
    }

    /// The trimmed answer, whatever the exit code; `None` when empty.
    pub(super) fn word(&self, cwd: &str, args: &[&str]) -> Answer<Option<String>> {
        Ok(filled(Some(&self.git(cwd, args)?.stdout)).map(str::to_owned))
    }

    pub(super) fn log(&self, line: &str) {
        (self.log)(line, None);
    }

    /// A waiting land while GitHub's merge queue holds the branch's pull request.
    pub(super) fn held_by_merge_queue(
        &self,
        repo: &str,
        branch: &str,
        task_id: Option<&str>,
    ) -> Answer<Option<AutoMergeResult>> {
        let tip = self
            .word(
                repo,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    &format!("{branch}^{{commit}}"),
                ],
            )
            .unwrap_or(None);
        let enqueue = |pr: u64, head: &str| -> Answer<Result<String, EnqueueRefused>> {
            let refused = |error: String| Ok(Err(EnqueueRefused { error, later: None }));
            let state = match self.pulls.requeue_state(repo, pr)? {
                None => return refused("the port cannot re-enqueue".into()),
                Some(Err(error)) => return refused(error),
                Some(Ok(state)) => state,
            };
            if state.head_ref_oid.as_deref() != Some(head) {
                return refused("the head moved".into());
            }
            if state.mergeable != "MERGEABLE" || !state.required_red.is_empty() {
                return Ok(Err(EnqueueRefused {
                    error: format!("non unibile o controlli rossi ({})", state.mergeable), // allow-italian: shown on the card
                    later: Some(state.mergeable == "UNKNOWN"),
                }));
            }
            Ok(self
                .pulls
                .enqueue(repo, &state.id, head)?
                .map_err(|error| EnqueueRefused { error, later: None }))
        };
        let (approved_at, forced_at) = match task_id {
            Some(id) => (self.card.approved_at(id)?, self.card.forced_at(id)?),
            None => (None, None),
        };
        let held = self.pulls.merge_queue_hold(
            repo,
            branch,
            tip.as_deref(),
            &Rearm {
                approved_at,
                forced_at,
                enqueue: &enqueue,
            },
        )?;
        Ok(held.map(|held| {
            AutoMergeResult::Skipped(Skipped {
                reason: held.reason,
                code: Some(held.code),
                note: held.note.filter(|n| !n.is_empty()),
            })
        }))
    }
}

pub struct TaskAutoMerge {
    ports: Arc<MergePorts>,
    queue: RepoQueue,
}

impl TaskAutoMerge {
    pub fn new(ports: MergePorts) -> Self {
        Self {
            ports: Arc::new(ports),
            queue: RepoQueue::default(),
        }
    }

    fn choose(
        &self,
        task_id: &str,
        declared: Option<&DeclaredDelivery>,
    ) -> Answer<MergeTargetChoice> {
        let live = self.ports.card.resolve_task_merge(task_id)?;
        choose_merge_target(live, declared, &|repo| {
            self.ports.card.default_branch_of(repo)
        })
    }

    /// Lands the card's branch on main. Waits for its turn on the repository,
    /// taken once the card is read: two threads landing together never overlap,
    /// but which goes first is theirs to decide.
    pub fn try_merge(
        &self,
        task_id: &str,
        title: &str,
        delivery: Option<&DeliverySnapshot>,
    ) -> Answer<AutoMergeResult> {
        let ports = self.ports.as_ref();
        let nothing_delivered = DeliverySnapshot::default();
        let delivery = delivery.unwrap_or(&nothing_delivered);
        let delivered = filled(delivery.commit.as_deref());
        // `UNPLANTED_DELIVERY_COMMIT`: a node round that brought nothing here.
        if delivered.is_some_and(|sha| sha.len() == 40 && sha.bytes().all(|b| b == b'0')) {
            return Ok(AutoMergeResult::skipped(
                LandSkipCode::DeliveryAbsent,
                "la consegna del nodo non è arrivata in questo checkout: il giro è da rifare, il ramo che c'è qui non è il suo lavoro", // allow-italian: shown on the card
            ));
        }
        let declared = ports.card.declared_delivery(task_id)?;
        let choice = self.choose(task_id, declared.as_ref())?;
        let Some(target) = choice.target else {
            // "Nothing to land" closes the card, so a recorded commit must be on main.
            if let (Some(LandSkipCode::NoBranch), Some(sha)) = (choice.code, delivered) {
                let missing = match declared.as_ref().and_then(|d| filled(d.repo_path.as_deref())) {
                    Some(repo) => {
                        let branch = declared.as_ref().and_then(|d| filled(d.branch.as_deref())).or_else(|| filled(delivery.branch.as_deref()));
                        on_main::missing(ports, repo, sha, &comparable_main(ports, repo, &ports.card.default_branch_of(repo)?)?, branch)?
                    }
                    None => Some(format!("il checkout del progetto non si trova, quindi non so se il commit `{}` sia su main", head(sha, 8))), // allow-italian: shown on the card
                };
                if let Some(reason) = missing {
                    return Ok(AutoMergeResult::skipped(LandSkipCode::NotOnMain, reason));
                }
            }
            return Ok(AutoMergeResult::Skipped(Skipped {
                reason: choice.reason.unwrap_or_default(),
                code: choice.code,
                note: None,
            }));
        };
        let repo = target.repo_path.clone();
        let mut landing = Landing::new(ports, task_id, title, delivery, declared, target);
        Ok(self.queue.run(&repo, || match landing.run() {
            Ok(result) => result,
            Err(thrown) => {
                (ports.log)(
                    &format!("[automerge] tryMerge failed for {task_id}"),
                    Some(&thrown),
                );
                // A land that broke is a skip, never a broken approval.
                let _ = ports.git(&repo, &["merge", "--abort"]);
                AutoMergeResult::skipped(
                    LandSkipCode::InternalError,
                    format!("errore interno durante il merge: {}", thrown.0),
                ) // allow-italian: shown on the card
            }
        }))
    }

    /// Brings main into the card's branch before the checks measure it. A block is
    /// a verdict: the checks must not measure a stale base.
    pub fn realign(&self, task_id: &str) -> Answer<RealignOutcome> {
        let ports = self.ports.as_ref();
        let live = ports.card.resolve_task_merge(task_id)?;
        let declared = ports.card.declared_delivery(task_id)?;
        let Some(target) = choose_merge_target(live, declared.as_ref(), &|repo| {
            ports.card.default_branch_of(repo)
        })?
        .target
        else {
            return Ok(RealignOutcome::Done {
                note: None,
                commit: None,
            });
        };
        self.queue.run(&target.repo_path, || {
            let blocked = |reason| RealignOutcome::Blocked {
                reason,
                files: None,
                unmeasured: false,
                kept: false,
            };
            let fresh = ports
                .checkouts
                .landing_base(&target.repo_path, &target.default_branch)?;
            if fresh.stale {
                return Ok(RealignOutcome::Blocked {
                    reason: format!("base non aggiornata: il fetch di '{}' non è riuscito ({}), non riallineo il ramo su una copia vecchia di '{}'", fresh.reference, fresh.fetch_error.as_deref().unwrap_or("undefined"), target.default_branch), // allow-italian: shown on the card
                    files: None,
                    unmeasured: true,
                    kept: false,
                });
            }
            let realignment = Realignment {
                ports,
                repo: &target.repo_path,
                base: &fresh.reference,
                branch: &target.branch,
                keep_merge_on_red: true,
            };
            let run = realignment
                .run(&mut || ports.held_by_merge_queue(&target.repo_path, &target.branch, None))?;
            Ok(match run.blocked {
                None => RealignOutcome::Done {
                    note: run.note,
                    commit: run.commit,
                },
                Some(AutoMergeResult::Conflict {
                    realign_conflict, ..
                }) => {
                    let files = realign_conflict.map(|c| c.files).unwrap_or_default();
                    let shown = files
                        .iter()
                        .take(20)
                        .map(String::as_str)
                        .collect::<Vec<_>>()
                        .join(", ");
                    let shown = if shown.is_empty() {
                        "nessun file elencabile"
                    } else {
                        &shown
                    }; // allow-italian: shown on the card
                    RealignOutcome::Blocked {
                        reason: format!(
                            "riportare main nel ramo ha fatto conflitto su {} file: {shown}",
                            files.len()
                        ), // allow-italian: shown on the card
                        files: Some(files),
                        unmeasured: false,
                        kept: false,
                    }
                }
                Some(AutoMergeResult::Skipped(skipped)) => match skipped.code {
                    // Queued on GitHub: nothing merged, the checks measure the branch as it is.
                    Some(LandSkipCode::PullRequestWaitingCi) => RealignOutcome::Done {
                        note: None,
                        commit: None,
                    },
                    Some(LandSkipCode::RealignGatesRedKept) => RealignOutcome::Blocked {
                        reason: skipped.reason,
                        files: None,
                        unmeasured: false,
                        kept: true,
                    },
                    Some(LandSkipCode::RealignGatesUnmeasured) => RealignOutcome::Blocked {
                        reason: skipped.reason,
                        files: None,
                        unmeasured: true,
                        kept: false,
                    },
                    _ => blocked(skipped.reason),
                },
                Some(_) => RealignOutcome::Done {
                    note: run.note,
                    commit: run.commit,
                },
            })
        })
    }

    /// Rebuilds the served client after a landing and looks at what came out: an
    /// exit code is not a bundle. One second try, then it says so.
    pub fn build_client(&self, repo: &str) -> Answer<BuildOutcome> {
        let ports = self.ports.as_ref();
        self.queue.run(repo, || {
            let public = std::path::Path::new(repo).join("public");
            let public = public.to_string_lossy();
            let first = ports.scripts.build_client(repo)?;
            let broken = ports.scripts.verify_bundle(&public)?;
            let whole = |out: Output| BuildOutcome {
                code: out.code,
                stdout: out.stdout,
                stderr: out.stderr,
                artifact: None,
            };
            if first.code == 0 && broken.is_none() {
                return Ok(whole(first));
            }
            let why = broken.unwrap_or_else(|| format!("exit {}", first.code));
            ports.log(&format!(
                "[land] client bundle not servable after build ({why}), rebuilding once"
            ));
            let second = ports.scripts.build_client(repo)?;
            let broken = ports.scripts.verify_bundle(&public)?;
            if second.code == 0 && broken.is_none() {
                return Ok(whole(second));
            }
            // An exit 0 that produced nothing must not answer 0.
            let code = if second.code == 0 { 2 } else { second.code };
            Ok(BuildOutcome {
                code,
                artifact: broken,
                ..whole(second)
            })
        })
    }

    /// The checkout a land would merge into, without running git.
    pub fn resolve_repo_path(&self, task_id: &str) -> Answer<Option<String>> {
        let live = self.ports.card.resolve_task_merge(task_id)?;
        let declared = self.ports.card.declared_delivery(task_id)?;
        Ok(choose_merge_target(live, declared.as_ref(), &|repo| {
            self.ports.card.default_branch_of(repo)
        })?
        .target
        .map(|t| t.repo_path))
    }

    /// The same, or the project's own checkout when the branch is gone.
    pub fn land_repo_path(&self, task_id: &str) -> Answer<Option<String>> {
        if let Some(repo) = self.resolve_repo_path(task_id)? {
            return Ok(Some(repo));
        }
        // Bun's `?? null` keeps a declared path of blanks, as the empty string.
        Ok(self
            .ports
            .card
            .declared_delivery(task_id)?
            .and_then(|d| d.repo_path.as_deref().map(|repo| trim(repo).to_owned())))
    }

    /// The branch of the card whose merged pull request carries `sha`: after a
    /// squash and a pruned branch it is the only witness left.
    pub fn landed_pull_request_proof(&self, task_id: &str, sha: &str) -> Answer<Option<String>> {
        let declared = self.ports.card.declared_delivery(task_id)?;
        let repo = match self.resolve_repo_path(task_id)? {
            Some(repo) => Some(repo),
            None => declared
                .as_ref()
                .and_then(|d| filled(d.repo_path.as_deref()).map(str::to_owned)),
        };
        let (Some(repo), Some(declared), false) =
            (repo.filter(|r| !r.is_empty()), declared, sha.is_empty())
        else {
            return Ok(None);
        };
        let mut asked: Vec<&str> = Vec::new();
        for branch in declared
            .branch
            .iter()
            .chain(&declared.own_refs)
            .map(|b| trim(b))
            .filter(|b| !b.is_empty())
        {
            if asked.contains(&branch) {
                continue;
            }
            asked.push(branch);
            if on_main::carried_by_merged_pull_request(&self.ports, &repo, branch, sha)? {
                return Ok(Some(branch.to_owned()));
            }
        }
        Ok(None)
    }
}
