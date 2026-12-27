//! Landing a card by letting GitHub merge the pull request that already tested it.
//!
//! Without a merge queue: only the exact commit the caller means, only on the
//! current origin/main, only when local main can fast forward, only on a green
//! CI. Every failed exit after the lookup turns auto-merge back off, or the pull
//! request would merge later behind a land already reported as failed.
//!
//! With a merge queue main is never pushed and never merged locally: the pull
//! request goes in the queue and every decision reads GitHub, never a memory of
//! this process.

use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;
use serde::Serialize;
use topics_server_core::{js, other_base::other_base_reason};

use super::merge_group_verdict::{classify_merge_group, group_red_report, GroupVerdict};
use super::merge_queue::QUEUE_UNKNOWN_REASON;
use super::merge_queue_graphql::QueuePort;
use super::text::{head, pattern, trim};
use crate::ports::{
    GithubPulls, Got, Output, PullState, Pushed, QueueMode, QueuedPullRequest, Runner,
};

pub use super::merge_group_verdict::MERGE_GROUP_RED_INSTRUCTION;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct BaseMoved {
    pub expected: String,
    pub actual: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Requeued {
    pub attempt: usize,
    pub max: usize,
    pub why: String,
}

fn no(flag: &bool) -> bool {
    !flag
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(
    tag = "status",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum LandViaPrResult {
    Merged {
        commit: String,
        /// The merge landed on another base than the one read at enable time: the tree is not the tested one.
        #[serde(skip_serializing_if = "Option::is_none")]
        base_moved: Option<BaseMoved>,
    },
    /// No pull request path here: the caller's own local merge.
    NoPr,
    /// GitHub would merge something else than the commit to land.
    HeadDiffers {
        pr_head: Option<String>,
        expected: String,
    },
    /// Local main has commits origin lacks: GitHub's merge would not fast forward here.
    MainAhead,
    /// GitHub would merge onto a base nobody tested.
    BaseDiffers {
        pr_base: Option<String>,
        origin_main: String,
    },
    WaitingCi {
        pr: u64,
    },
    /// The CI concluded and is not green: nothing merges, not even locally.
    CiNotGreen {
        pr: u64,
    },
    /// In GitHub's queue, or armed to enter it.
    Queued {
        pr: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        requeued: Option<Requeued>,
    },
    /// GitHub did not say: no local merge, no push, the land retries.
    QueueUnknown {
        reason: String,
    },
    Failed {
        reason: String,
        /// The merge queue guards main: the caller must stop, not merge locally.
        #[serde(skip_serializing_if = "no")]
        no_local_merge: bool,
        /// The queue threw it out for a red job of the card's own.
        #[serde(skip_serializing_if = "no")]
        own_red: bool,
        /// GitHub says it cannot merge into main.
        #[serde(skip_serializing_if = "no")]
        conflict: bool,
    },
}

use LandViaPrResult as Land;

fn failed(reason: String) -> Land {
    Land::Failed {
        reason,
        no_local_merge: false,
        own_red: false,
        conflict: false,
    }
}

fn queued(pr: u64) -> Land {
    Land::Queued { pr, requeued: None }
}

pub struct OriginMain {
    /// Local HEAD is contained in origin/main.
    pub behind: bool,
    pub tip: String,
}

/// The checkout parked on main that must end up on the merged commit.
pub trait MainCheckout: Send + Sync {
    /// After a fetch.
    fn origin_main(&self, cwd: &str) -> Got<OriginMain>;
    /// Fetches origin/main and the pull request's head.
    fn fetch_merged(&self, cwd: &str, pr: u64) -> Got<()>;
    fn fast_forward(&self, cwd: &str, commit: &str) -> Got<()>;
    fn first_parent(&self, cwd: &str, commit: &str) -> Option<String>;
}

const GIT_TIMEOUT: Duration = Duration::from_secs(30);

/// The real git.
pub struct GitMain<'a>(pub &'a dyn Runner);

impl GitMain<'_> {
    fn git(&self, cwd: &str, args: &[&str]) -> Output {
        self.0.git(cwd, args, GIT_TIMEOUT)
    }

    fn done(&self, what: &str, out: &Output) -> Got<()> {
        if out.code == 0 {
            Ok(())
        } else {
            Err(format!(
                "git {what} exited {}: {}",
                out.code,
                head(trim(&out.stderr), 300)
            ))
        }
    }

    fn fetch_main(&self, cwd: &str) -> Got<()> {
        self.done(
            "fetch origin main",
            &self.git(cwd, &["fetch", "origin", "main"]),
        )
    }
}

impl MainCheckout for GitMain<'_> {
    fn origin_main(&self, cwd: &str) -> Got<OriginMain> {
        self.fetch_main(cwd)?;
        let ancestor = self.git(cwd, &["merge-base", "--is-ancestor", "HEAD", "origin/main"]);
        // 0 = ancestor, 1 = not; anything else is git failing to answer.
        if ancestor.code != 1 {
            self.done("merge-base --is-ancestor", &ancestor)?;
        }
        let tip = self.git(cwd, &["rev-parse", "origin/main"]);
        self.done("rev-parse origin/main", &tip)?;
        Ok(OriginMain {
            behind: ancestor.code == 0,
            tip: trim(&tip.stdout).into(),
        })
    }

    fn fetch_merged(&self, cwd: &str, pr: u64) -> Got<()> {
        let out = self.git(
            cwd,
            &["fetch", "origin", "main", &format!("refs/pull/{pr}/head")],
        );
        self.done(&format!("fetch origin main pull/{pr}/head"), &out)
    }

    fn fast_forward(&self, cwd: &str, commit: &str) -> Got<()> {
        self.fetch_main(cwd)?;
        self.done(
            &format!("merge --ff-only {commit}"),
            &self.git(cwd, &["merge", "--ff-only", commit]),
        )
    }

    fn first_parent(&self, cwd: &str, commit: &str) -> Option<String> {
        let out = self.git(cwd, &["rev-parse", &format!("{commit}^1")]);
        (out.code == 0)
            .then(|| trim(&out.stdout).to_string())
            .filter(|p| !p.is_empty())
    }
}

/// How long the land waits for a merge GitHub has already accepted.
pub trait Pace: Send + Sync {
    fn now_ms(&self) -> i64;
    fn sleep(&self, time: Duration);
    fn poll(&self) -> Duration {
        Duration::from_secs(15)
    }
    /// Checks already concluded: past this it is a refusal, not a wait.
    fn deadline(&self) -> Duration {
        Duration::from_secs(2 * 60)
    }
}

pub struct RealPace;

impl Pace for RealPace {
    fn now_ms(&self) -> i64 {
        js::now_ms()
    }
    fn sleep(&self, time: Duration) {
        std::thread::sleep(time);
    }
}

#[derive(Clone, Copy, Debug)]
pub struct LandInput<'a> {
    /// The checkout that must end up on the merged commit: clean and on main.
    pub cwd: &'a str,
    pub branch: &'a str,
    pub merge_message: &'a str,
    pub expected_head: &'a str,
}

/// Everything a land through GitHub talks to.
#[derive(Clone, Copy)]
pub struct LandPorts<'a> {
    pub github: &'a dyn GithubPulls,
    pub queue: &'a dyn QueuePort,
    pub main: &'a dyn MainCheckout,
    pub pace: &'a dyn Pace,
}

/// gh missing (exit 127) or not logged in: only the local merge exists on this machine.
static GH_UNAVAILABLE: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r"(?i-u)exited 127\b|ENOENT|not found|gh auth login|not logged in|authenticat")
});

fn no_merge_commit(pr: u64) -> Land {
    failed(format!(
        "pull request #{pr} is merged but GitHub reports no merge commit"
    ))
}

fn fast_forward(main: &dyn MainCheckout, cwd: &str, commit: &str) -> Land {
    match main.fast_forward(cwd, commit) {
        Ok(()) => Land::Merged {
            commit: commit.into(),
            base_moved: None,
        },
        Err(reason) => failed(reason),
    }
}

/// Lands through the branch's open pull request, then fast forwards local main onto the result.
pub fn land_via_pull_request(input: LandInput<'_>, ports: LandPorts<'_>) -> Land {
    let LandPorts {
        github,
        queue,
        main,
        pace,
    } = ports;
    let cwd = input.cwd;
    // A checkout with no GitHub origin has nothing to reuse.
    let Ok(repo) = github.repo(cwd) else {
        return Land::NoPr;
    };
    match queue.mode(cwd, &repo) {
        // Unknown is never off: the old path would merge locally and push a main the ruleset may refuse.
        QueueMode::Unknown => {
            return Land::QueueUnknown {
                reason: QUEUE_UNKNOWN_REASON.into(),
            }
        }
        QueueMode::On => {
            return match land_through_queue(input, ports, &repo) {
                Land::Failed {
                    reason,
                    own_red,
                    conflict,
                    ..
                } => Land::Failed {
                    reason,
                    no_local_merge: true,
                    own_red,
                    conflict,
                },
                other => other,
            }
        }
        QueueMode::Off => {}
    }

    let open = match github.open_pull_request(cwd, &repo, input.branch) {
        Ok(Some(open)) => open,
        Ok(None) => return Land::NoPr,
        Err(error) if GH_UNAVAILABLE.is_match(&error) => return Land::NoPr,
        Err(error) => {
            return failed(format!(
                "cannot look up the pull request of {}: {error}",
                input.branch
            ))
        }
    };
    let pr = open.number;
    let turned_off = || match github.disable_auto_merge(cwd, &repo, pr) {
        Ok(()) => "auto-merge turned off".to_string(),
        Err(error) => format!("and auto-merge could not be turned off: {error}"),
    };
    let fail_off = |reason: String| failed(format!("{reason}, {}", turned_off()));

    // GitHub merges the pull request's head, whatever the caller holds locally.
    if open.head_ref_oid.as_deref() != Some(input.expected_head) {
        return Land::HeadDiffers {
            pr_head: open.head_ref_oid,
            expected: input.expected_head.into(),
        };
    }
    let state = match github.pull_request_state(cwd, &repo, pr) {
        Ok(state) => state,
        Err(error) => return fail_off(format!("cannot read pull request #{pr}: {error}")),
    };
    // Already merged by an earlier attempt: land what is already there.
    if state.merged {
        return state
            .merge_commit
            .filter(|c| !c.is_empty())
            .map_or_else(|| no_merge_commit(pr), |c| fast_forward(main, cwd, &c));
    }

    // Past this point GitHub merges on origin, which cannot be taken back.
    let origin = match main.origin_main(cwd) {
        Ok(origin) => origin,
        Err(reason) => return fail_off(reason),
    };
    if !origin.behind {
        return Land::MainAhead;
    }
    if open.base_ref_oid.as_deref() != Some(origin.tip.as_str()) {
        return Land::BaseDiffers {
            pr_base: open.base_ref_oid,
            origin_main: origin.tip,
        };
    }
    if state.is_draft {
        if let Err(error) = github.mark_ready(cwd, &repo, pr) {
            return failed(format!(
                "cannot take pull request #{pr} out of draft: {error}"
            ));
        }
    }
    // Without required checks on the base GitHub merges an armed pull request at once, red or pending.
    if state.checks_pending {
        return Land::WaitingCi { pr };
    }
    if !state.checks_green {
        return Land::CiNotGreen { pr };
    }
    if let Err(error) = github.enable_auto_merge(cwd, &repo, pr, input.merge_message, false) {
        return fail_off(format!(
            "cannot enable auto-merge on pull request #{pr}: {error}"
        ));
    }

    let merged = |commit: Option<String>| -> Land {
        let Some(commit) = commit.filter(|c| !c.is_empty()) else {
            return no_merge_commit(pr);
        };
        let done = fast_forward(main, cwd, &commit);
        if !matches!(done, Land::Merged { .. }) {
            return done;
        }
        // The base moved while GitHub waited: the merge landed on a tree nobody tested.
        let moved = main
            .first_parent(cwd, &commit)
            .filter(|parent| *parent != origin.tip);
        Land::Merged {
            commit,
            base_moved: moved.map(|actual| BaseMoved {
                expected: origin.tip.clone(),
                actual,
            }),
        }
    };
    let limit = pace.deadline();
    let deadline = pace
        .now_ms()
        .saturating_add(i64::try_from(limit.as_millis()).unwrap_or(i64::MAX));
    loop {
        let poll = match github.pull_request_state(cwd, &repo, pr) {
            Ok(poll) => poll,
            Err(error) => return fail_off(format!("cannot poll pull request #{pr}: {error}")),
        };
        if poll.merged {
            return merged(poll.merge_commit);
        }
        // Running checks are the CI's time, not the land queue's: leave auto-merge on and let go.
        if poll.checks_pending {
            return Land::WaitingCi { pr };
        }
        if pace.now_ms() >= deadline {
            let end = turned_off();
            // GitHub may have merged between the last poll and now: that is a land, not a failure.
            if let Ok(last) = github.pull_request_state(cwd, &repo, pr) {
                if last.merged {
                    return merged(last.merge_commit);
                }
            }
            let minutes = (limit.as_secs_f64() / 60.0 + 0.5).floor();
            return failed(format!(
                "pull request #{pr} did not merge within {minutes} min of auto-merge, {end}"
            ));
        }
        pace.sleep(pace.poll());
    }
}

/// The land with GitHub's merge queue on `main`: publish the exact commit on the card's branch,
/// open or reuse its pull request, put it in the queue. Main is never pushed from here.
pub fn land_through_queue(input: LandInput<'_>, ports: LandPorts<'_>, repo: &str) -> Land {
    let LandPorts {
        github,
        queue,
        main,
        ..
    } = ports;
    let LandInput {
        cwd,
        branch,
        expected_head: expected,
        ..
    } = input;
    let last = match queue.queue_state(cwd, repo, branch) {
        Ok(last) => last,
        // allow-italian: reason shown on the card
        Err(error) => return Land::QueueUnknown { reason: format!("stato della PR di {branch} illeggibile su GitHub ({}): il land riprova al giro successivo", head(&error, 200)) },
    };
    let is_card = last
        .as_ref()
        .is_some_and(|l| l.head_ref_oid.as_deref() == Some(expected));
    // Another base is not the board's merge: "conflicting" would mean with that base, and MERGED would not be on main.
    if let Some(other) = last
        .as_ref()
        .filter(|l| l.into_default == Some(false) && l.state != PullState::Closed)
    {
        return failed(other_base_reason(
            i64::try_from(other.number).ok(),
            other.base.as_deref(),
            other.state == PullState::Merged,
        ));
    }

    if let Some(last) = last.as_ref().filter(|l| l.state == PullState::Merged) {
        let pr = last.number;
        let mut contained = is_card;
        if !contained {
            // The queue's squash commit and the pull request's head may never have reached this checkout.
            if let Err(reason) = main.fetch_merged(cwd, pr) {
                // allow-italian: reason shown on the card
                return Land::QueueUnknown { reason: format!("PR #{pr} unita ma il fetch da origin non riesce ({}): il land riprova al giro successivo", head(&reason, 160)) };
            }
            // A squash commit does not have the card's commits as ancestors: the pull request's head does.
            for tip in [&last.head_ref_oid, &last.merge_commit]
                .into_iter()
                .flatten()
                .filter(|t| !t.is_empty())
            {
                if contained {
                    break;
                }
                contained = match github.contains(cwd, expected, tip) {
                    Ok(answer) => answer,
                    // allow-italian: reason shown on the card
                    Err(_) => return Land::QueueUnknown { reason: format!("non riesco a dire se la PR #{pr} unita contiene {}: il land riprova al giro successivo", head(expected, 9)) },
                };
            }
        }
        // Not contained: commits made after the merge, new work for a new pull request.
        if contained {
            if last.into_default != Some(true) {
                return unknown_base(pr);
            }
            return last
                .merge_commit
                .as_deref()
                .filter(|c| !c.is_empty())
                .map_or_else(|| no_merge_commit(pr), |c| fast_forward(main, cwd, c));
        }
    }
    if let Some(last) = last
        .as_ref()
        .filter(|l| l.state == PullState::Closed && is_card)
    {
        return failed(format!(
            "la PR #{} è stata chiusa senza unione mentre era in coda: niente land",
            last.number
        )); // allow-italian: reason shown on the card
    }
    let open = last.filter(|l| l.state == PullState::Open);
    if let Some(open) = &open {
        if open.armed {
            return conflicting(cwd, queue, repo, open.number)
                .unwrap_or_else(|| queued(open.number));
        }
        if open.dequeued && is_card {
            return requeue_dequeued(cwd, expected, queue, repo, open);
        }
    }

    // Publish exactly the commit the land means before GitHub sees the branch.
    let remote = open.as_ref().and_then(|o| o.head_ref_oid.clone());
    if remote.as_deref() != Some(expected) {
        let lease = remote
            .clone()
            .or_else(|| github.remote_head(cwd, branch).ok().flatten());
        match github.push(cwd, expected, branch, lease.as_deref()) {
            Ok(Pushed::Pushed) => {}
            Ok(Pushed::NonFastForward) => {
                return failed(format!(
                    "{branch} on origin moved under the land: not published, not enqueued"
                ))
            }
            Err(error) => {
                return failed(format!(
                    "cannot publish {branch} for the merge queue: {error}"
                ))
            }
        }
    }
    // A pull request the land opens targets the default branch; a found one must have said so.
    let base_known = open.as_ref().is_none_or(|o| o.into_default == Some(true));
    let pr = match open.map(|o| o.number) {
        Some(pr) => pr,
        // allow-italian: the body of the pull request
        None => match github.draft_pull_request(
            cwd,
            repo,
            branch,
            input.merge_message,
            "Land del board Topics attraverso la merge queue.",
        ) {
            Ok(pr) => pr,
            Err(error) => {
                return failed(format!("cannot open the pull request of {branch}: {error}"))
            }
        },
    };
    let state = match github.pull_request_state(cwd, repo, pr) {
        Ok(state) => state,
        Err(error) => return failed(format!("cannot read pull request #{pr}: {error}")),
    };
    if state.merged {
        if !base_known {
            return unknown_base(pr);
        }
        return state
            .merge_commit
            .filter(|c| !c.is_empty())
            .map_or_else(|| no_merge_commit(pr), |c| fast_forward(main, cwd, &c));
    }
    // Never arm a pull request whose own CI concluded red.
    if !state.checks_pending && !state.checks_green && remote.as_deref() == Some(expected) {
        return Land::CiNotGreen { pr };
    }
    if state.is_draft {
        if let Err(error) = github.mark_ready(cwd, repo, pr) {
            return failed(format!(
                "cannot take pull request #{pr} out of draft: {error}"
            ));
        }
    }
    // GitHub accepts auto-merge on a conflicting pull request and then never queues it: say it now.
    if let Some(conflict) = conflicting(cwd, queue, repo, pr) {
        return conflict;
    }
    match github.enable_auto_merge(cwd, repo, pr, input.merge_message, true) {
        Ok(()) => queued(pr),
        Err(error) => failed(format!(
            "cannot put pull request #{pr} in the merge queue: {error}"
        )),
    }
}

/// Merged, but the answer did not say into which base: no proof the work is on main.
fn unknown_base(pr: u64) -> Land {
    // allow-italian: reason shown on the card
    Land::QueueUnknown { reason: format!("PR #{pr} unita, ma GitHub non ha detto se la base è il ramo principale: il land riprova al giro successivo") }
}

/// A pull request GitHub reports CONFLICTING is a failed land for its agent, never a wait.
/// Unreadable or UNKNOWN: no verdict here.
fn conflicting(cwd: &str, queue: &dyn QueuePort, repo: &str, pr: u64) -> Option<Land> {
    let state = queue.requeue_state(cwd, repo, pr).ok()?;
    (state.mergeable == "CONFLICTING").then(|| Land::Failed {
        reason: format!(
            "la PR #{pr} è in conflitto con main (GitHub: CONFLICTING): non entra in coda"
        ), // allow-italian: reason shown on the card
        no_local_merge: true,
        own_red: false,
        conflict: true,
    })
}

/// Re-enqueues allowed for the same head: past this the queue's red is the verdict.
pub const MAX_REQUEUES_PER_HEAD: usize = 1;

/// The card's note when the land put its pull request back in the merge queue.
pub fn requeue_note(pr: u64, why: Option<&str>) -> String {
    let runners = why
        .filter(|w| !w.is_empty())
        .map(|w| format!(", e il gruppo era rosso solo per i runner ({w})"))
        .unwrap_or_default(); // allow-italian: note on the card
    format!("La PR #{pr} è uscita dalla merge queue senza essere unita, ma è unibile, nessun controllo obbligatorio è rosso sulla sua testa{runners}: rimessa in coda (una sola volta per questa testa: se esce di nuovo il land fallisce).")
    // allow-italian: note on the card
}

/// The queue threw the card's pull request out. It goes back once per head, only when it is
/// MERGEABLE, no required check is red on its head and the group's red is the runners'. A job red
/// on a gate or a test is the card's. The count is GitHub's timeline, so a restart keeps it.
fn requeue_dequeued(
    cwd: &str,
    expected: &str,
    queue: &dyn QueuePort,
    repo: &str,
    open: &QueuedPullRequest,
) -> Land {
    let pr = open.number;
    let fail = |why: String| {
        failed(format!(
            "la PR #{pr} è uscita dalla merge queue senza essere unita ({why}): niente land"
        ))
    }; // allow-italian: reason shown on the card
    let attempt = open.dequeues.max(1);
    if attempt > MAX_REQUEUES_PER_HEAD {
        return fail(format!(
            "{attempt} uscite per la stessa testa, già rimessa in coda una volta"
        )); // allow-italian: reason shown on the card
    }
    let state = match queue.requeue_state(cwd, repo, pr) {
        Ok(state) => state,
        // allow-italian: reason shown on the card
        Err(error) => return Land::QueueUnknown { reason: format!("PR #{pr} uscita dalla merge queue, stato illeggibile su GitHub ({}): il land riprova al giro successivo", head(&error, 160)) },
    };
    if state.head_ref_oid.as_deref() != Some(expected) {
        return fail(format!(
            "la testa è ora {}, non {}",
            head(state.head_ref_oid.as_deref().unwrap_or("null"), 9),
            head(expected, 9)
        )); // allow-italian: reason shown on the card
    }
    if !state.required_red.is_empty() {
        let red: Vec<&str> = state
            .required_red
            .iter()
            .take(5)
            .map(String::as_str)
            .collect();
        return fail(format!(
            "controlli obbligatori rossi sulla testa: {}",
            red.join(", ")
        )); // allow-italian: reason shown on the card
    }
    // GitHub computes mergeability lazily: UNKNOWN is not an answer yet.
    if state.mergeable == "UNKNOWN" {
        // allow-italian: reason shown on the card
        return Land::QueueUnknown { reason: format!("PR #{pr} uscita dalla merge queue, GitHub sta ancora calcolando se è unibile: il land riprova al giro successivo") };
    }
    if state.mergeable != "MERGEABLE" {
        return fail(format!("non unibile: {}", state.mergeable)); // allow-italian: reason shown on the card
    }
    let group = match queue.merge_group_run(cwd, repo, pr) {
        Ok(group) => group,
        // allow-italian: reason shown on the card
        Err(error) => return Land::QueueUnknown { reason: format!("PR #{pr} uscita dalla merge queue, job del gruppo illeggibili su GitHub ({}): il land riprova al giro successivo", head(&error, 160)) },
    };
    let why = match &group {
        // Out of the runs window, or taken out by hand: the head is mergeable and green.
        None => "nessun gruppo merge_group leggibile".to_string(), // allow-italian: reason shown on the card
        Some(run) => match classify_merge_group(&run.jobs) {
            GroupVerdict::Unknown { why } => return fail(why),
            GroupVerdict::Infra { why } => why,
            GroupVerdict::Own { failed } => {
                let log = failed
                    .first()
                    .and_then(|f| queue.job_log_tail(cwd, repo, f.job.id).ok());
                return Land::Failed {
                    reason: group_red_report(pr, run, &failed, log.as_deref()),
                    no_local_merge: false,
                    own_red: true,
                    conflict: false,
                };
            }
        },
    };
    match queue.enqueue(cwd, &state.id, expected) {
        Ok(()) => Land::Queued {
            pr,
            requeued: Some(Requeued {
                attempt,
                max: MAX_REQUEUES_PER_HEAD,
                why,
            }),
        },
        Err(error) => fail(format!(
            "rimessa in coda rifiutata da GitHub: {}",
            head(&error, 200)
        )), // allow-italian: reason shown on the card
    }
}

#[cfg(test)]
#[path = "land_via_pull_request_tests.rs"]
mod tests;
