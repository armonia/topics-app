//! `services/review-ci-gate.ts`: the pull request CI of a delivered commit, read
//! before anything is spent on reviewing it.

use serde_json::Value;
use topics_server_review::api::ci::{judge_rollup, Rollup};
use topics_server_shared::services::red_bounce::SCHEDULED_BOUNCE_NOTE;
use topics_server_tasks::reconciler::{same_commit, ReviewCi};

/// The job that runs a pull request's unit tests, and the one that succeeds only when
/// every blocking job did.
const UNIT_EVIDENCE_CHECKS: [&str; 2] = ["pr-unit", "verdict"];
/// A workflow that has not reported a single check by now did not start.
pub(crate) const NEVER_STARTED_MS: i64 = 15 * 60_000;
/// A run still going after this long is stuck.
pub(crate) const DEADLINE_MS: i64 = 60 * 60_000;
/// Head of the one note a card carries about this gate: each new one replaces it.
pub(crate) const NOTE_PREFIX: &str = "CI della PR:"; // allow-italian: note on the card

pub(crate) const UNREAD_NOTE: &str = "CI della PR: non letta (nessuna PR aperta o GitHub non risponde). La revisione parte senza."; // allow-italian: note on the card

pub(crate) fn expired_note(why: &str) -> String {
    format!("{NOTE_PREFIX} attesa scaduta, il revisore non parte ({why}). Guarda la CI: se diventa verde la revisione parte da sola, altrimenti decide una persona.") // allow-italian: note on the card
}

/// A read-only git or gh command: exit code and stdout.
pub(crate) type Read<'a> = &'a dyn Fn(&[&str], &str) -> (i32, String);

/// What the author reads when the pull request CI is red and no reviewer was started.
pub(crate) fn ci_red_message(commit: &str, check: &str) -> String {
    let short = commit.get(..8).unwrap_or(commit);
    format!("{SCHEDULED_BOUNCE_NOTE}. The pull request CI is red on `{short}`: check `{check}`.\n\nFix it on your branch, commit, push and put the card back in review.")
}

pub(crate) struct Asked<'a> {
    pub repo: &'a str,
    pub branch: &'a str,
    pub commit: &'a str,
    /// Epoch ms the wait is counted from; `None` cannot prove it ends.
    pub since: Option<i64>,
    pub now: i64,
}

pub(crate) fn read_review_ci(asked: &Asked<'_>, run: Read<'_>) -> ReviewCi {
    let (code, out) = run(&["gh", "pr", "view", asked.branch, "--json", "state,mergeable,headRefOid,statusCheckRollup"], asked.repo);
    let Some(pr) = (code == 0).then(|| serde_json::from_str::<Value>(&out).ok()).flatten() else { return ReviewCi::Unread };
    let text = |key: &str| pr[key].as_str().unwrap_or("");
    if text("state") == "MERGED" {
        return ReviewCi::Go { conflict: false, unit_ran: false };
    }
    if text("mergeable") == "CONFLICTING" {
        return ReviewCi::Go { conflict: true, unit_ran: false };
    }
    if text("state") != "OPEN" {
        return ReviewCi::Unread;
    }
    let wait = |why: &str, limit: i64| {
        let why = why.to_string();
        if asked.since.is_some_and(|since| asked.now - since < limit) { ReviewCi::Waiting { why } } else { ReviewCi::Expired { why } }
    };
    // Checks of another head say nothing about what was delivered.
    if !same_commit(pr["headRefOid"].as_str(), Some(asked.commit)) {
        return wait("the pull request head is not the delivered commit", DEADLINE_MS);
    }
    let rollup = pr["statusCheckRollup"].as_array().map(Vec::as_slice).unwrap_or_default();
    if rollup.is_empty() {
        let (code, flows) = run(&["git", "ls-tree", "--name-only", asked.commit, ".github/workflows/"], asked.repo);
        if code == 0 && flows.trim().is_empty() {
            return ReviewCi::Go { conflict: false, unit_ran: false };
        }
        return wait("no check has started", NEVER_STARTED_MS);
    }
    match judge_rollup(rollup) {
        Rollup::Red { name } => ReviewCi::Red { name },
        // A green rollup alone proves no test ran: another repository may only lint, and
        // a skipped job counts as green.
        Rollup::Green => {
            let ran = |name: &str| rollup.iter().any(|c| c["name"] == name && c["conclusion"].as_str().is_some_and(|said| said.eq_ignore_ascii_case("success")));
            ReviewCi::Go { conflict: false, unit_ran: UNIT_EVIDENCE_CHECKS.into_iter().all(ran) }
        }
        Rollup::Unknown => wait("the checks have not concluded", DEADLINE_MS),
    }
}
