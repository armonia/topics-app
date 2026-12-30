//! How a red and a thread are read, and the words written about them
//! (`ci::Rounds` and `ci::Claims`): the pure rules of `server-shared`
//! (`red_bounce`), `server-landing` (places, failing rows), `server-metering`
//! (claims about main) and the check comment of `server-review` itself.

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;

use serde_json::{json, Value};
use topics_server_landing::auto_merge::{person_place, scheduled_review_cmd};
use topics_server_landing::flow::words::FRESH_SESSION_NOTE;
use topics_server_landing::github::same_red_redelivery::{fail_lines_of, CheckRow};
use topics_server_landing::ports::PersonPath;
use topics_server_metering::review::api as sense;
use topics_server_review::api::checks as checks_api;
use topics_server_review::ports::checks as cp;
use topics_server_review::ports::ci;
use topics_server_shared::services::red_bounce;
use topics_server_tasks::pure::{board_contract, comment_author};

use super::super::shared::SharedPorts;
use super::ReviewHost;

/// `NOT_A_WRITER` of `scheduled-review-sense.ts`.
const NOT_A_WRITER: [&str; 5] = ["user", "guest", "system", "dispatcher", "verifier"];

fn thread_comment(comment: &Value) -> red_bounce::RedBounceComment {
    let text = |key: &str| comment[key].as_str().map(str::to_string);
    red_bounce::RedBounceComment { author: text("author"), kind: text("kind"), origin: text("origin"), content: text("content").unwrap_or_default() }
}

/// `bouncesSinceHuman` over the rows of a card.
pub(crate) fn bounces_of(comments: &[Value]) -> i64 {
    red_bounce::bounces_since_human(&SharedPorts, &thread(comments)) as i64
}

fn thread(comments: &[Value]) -> Vec<red_bounce::RedBounceComment> {
    comments.iter().map(thread_comment).collect()
}

fn rows(checks: &[ci::CheckRun]) -> Vec<cp::CheckRun> {
    checks.iter().filter_map(|row| reshape!(row).map_err(|e| eprintln!("[review] check row {} unreadable: {e}", row.name)).ok()).collect()
}

impl ReviewHost {
    /// `formatChecksComment`.
    pub(super) fn comment_of(&self, checks: &[ci::CheckRun], commit: Option<&str>) -> String {
        checks_api::format_checks_comment(self, &rows(checks), commit)
    }
}

fn round(n: i64) -> usize {
    usize::try_from(n).unwrap_or(0)
}

impl ci::Rounds for ReviewHost {
    fn max_auto_bounces(&self) -> i64 {
        red_bounce::MAX_AUTO_BOUNCES as i64
    }
    fn is_person_word(&self, comment: &Value) -> bool {
        red_bounce::is_person_word(&SharedPorts, &thread_comment(comment))
    }
    fn bounces_since_human(&self, comments: &[Value]) -> i64 {
        red_bounce::bounces_since_human(&SharedPorts, &thread(comments)) as i64
    }
    /// A card that cannot be read is not bounced.
    fn verdict(&self, card: &Value, comments: &[Value], turn_live: bool) -> ci::BounceVerdict {
        let stay = ci::BounceVerdict { bounce: false, round: 0, exhausted: false };
        let Ok(card) = serde_json::from_value::<red_bounce::RedBounceCard>(card.clone()) else { return stay };
        match red_bounce::red_bounce_verdict(&SharedPorts, &card, &thread(comments), turn_live, false) {
            red_bounce::RedBounceVerdict::Bounce { round, .. } => ci::BounceVerdict { bounce: true, round: round as i64, exhausted: false },
            red_bounce::RedBounceVerdict::Stay { exhausted, .. } => ci::BounceVerdict { exhausted, ..stay },
        }
    }
    fn bounce_message(&self, n: i64, why: &str, fail_lines: &[String]) -> String {
        red_bounce::red_bounce_message(round(n), why, fail_lines)
    }
    fn exhausted_message(&self, n: i64, why: &str) -> String {
        red_bounce::red_exhausted_message(round(n), why)
    }
    fn scheduled_message(&self, n: i64, why: &str) -> String {
        red_bounce::scheduled_bounce_message(round(n), why)
    }
    fn main_red_note(&self) -> String {
        red_bounce::MAIN_RED_NOTE.to_string()
    }
    fn fresh_session_note(&self) -> String {
        FRESH_SESSION_NOTE.to_string()
    }
    fn inherited_wait(&self) -> String {
        red_bounce::INHERITED_RED_WAIT.to_string()
    }
    fn inherited_window_ms(&self) -> i64 {
        red_bounce::INHERITED_RED_WINDOW_MS
    }
    fn inherited_check(&self, wait_reason: Option<&str>) -> Option<String> {
        red_bounce::inherited_red_check(wait_reason)
    }
    fn main_shows_red(&self, check: &str, main_failed: &[String]) -> bool {
        red_bounce::main_shows_check_red(check, main_failed)
    }
    fn inherited_red(&self, failed: &[String], main_failed: &[String], others: &HashMap<String, i64>) -> Option<String> {
        red_bounce::inherited_red(failed, main_failed, |check| others.get(check).map_or(0, |n| round(*n)))
    }
    fn checks_comment(&self, checks: &[ci::CheckRun], commit: Option<&str>) -> String {
        self.comment_of(checks, commit)
    }
    fn fail_lines(&self, checks: &[ci::CheckRun]) -> Vec<String> {
        let rows: Vec<CheckRow> =
            checks.iter().map(|r| CheckRow { ok: r.ok, ci_evidence: board_contract::is_ci_evidence_check(&r.cmd), tail: Some(r.tail.clone()) }).collect();
        fail_lines_of(&rows)
    }
    /// A board rule that cannot be read makes every file a person's.
    fn is_person_place(&self, file: &str, extra: &[Value]) -> bool {
        let rules: Result<Vec<PersonPath>, _> = extra.iter().map(|v| serde_json::from_value(v.clone())).collect();
        rules.map_or(true, |rules| person_place(file, &rules).is_some())
    }
    fn scheduled_review_cmd(&self, commit: &str) -> String {
        scheduled_review_cmd(commit)
    }
    asynk!(fn note_stale_checks<'a, 'b, 'c>(&'z self, task_id: &'a str, checks_commit: Option<&'b str>, delivery_commit: &'c str) -> () {
        self.0.stale_checks.note(self, task_id, checks_commit, delivery_commit, |content| {
            let added = cp::BounceDesk::add_service_comment(self, task_id, content);
            if let Err(error) = &added {
                eprintln!("[review] stale checks note for {task_id}: {error}");
            }
            added
        });
    });
}

/// The review's git door: no model is ever run from here, so no scratch folder
/// and no CLI.
fn git_door() -> sense::HostSystem {
    sense::HostSystem { scratch: PathBuf::new(), claude: None }
}

impl ci::Claims for ReviewHost {
    /// `deliveryClaimWords`: the last three comments somebody other than a person
    /// or the server wrote.
    fn words(&self, comments: &[Value]) -> String {
        let own: Vec<&str> = comments
            .iter()
            .filter(|c| !NOT_A_WRITER.contains(&comment_author::comment_author_label(c["author"].as_str()).kind.as_str()))
            .map(|c| c["content"].as_str().unwrap_or_default())
            .collect();
        own[own.len().saturating_sub(3)..].join("\n")
    }
    fn claimed_shas(&self, words: &str) -> Vec<String> {
        sense::claimed_main_shas(words)
    }
    fn denies_the_land(&self, words: &str) -> bool {
        sense::land_is_denied_in_words(words)
    }
    asynk!(fn false_claims<'a, 'b>(&'z self, repo: &'a str, words: &'b str) -> Option<Vec<String>> {
        let (repo, words) = (PathBuf::from(repo), words.to_string());
        tokio::task::spawn_blocking(move || sense::false_main_claims(&repo, &words, &git_door())).await.ok().flatten()
    });
    asynk!(fn since_main<'a, 'b>(&'z self, repo: &'a str, commit: &'b str) -> Option<(i64, i64)> {
        let (repo, commit) = (PathBuf::from(repo), commit.to_string());
        // The commit is an argument of git: one that reads as an option is not asked.
        if commit.starts_with('-') {
            return None;
        }
        let since = tokio::task::spawn_blocking(move || sense::commits_since_main(&repo, &commit, &git_door())).await.ok().flatten()?;
        Some((since.commits as i64, since.files as i64))
    });
    fn note(&self, claims: &[String], commits: i64, files: i64) -> String {
        sense::main_claim_review_note(claims, round(commits), round(files))
    }
}

/// The names of the checks of the CI gates job.
pub(super) fn gates_steps() -> Vec<String> {
    topics_server_review::api::ci::GATES_STEPS.map(String::from).to_vec()
}

/// A `github-ci:` row as the integration measure hands it around.
pub(super) fn run_values(runs: &[ci::CheckRun]) -> Vec<Value> {
    runs.iter().map(|r| serde_json::to_value(r).unwrap_or_else(|e| json!({ "name": r.name, "ok": false, "notMeasured": true, "tail": e.to_string() }))).collect()
}
