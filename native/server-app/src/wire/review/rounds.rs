//! `ports::ci`: how a red and a thread are read, and what a delivery claims about main.

use topics_server_landing::auto_merge::{person_place, scheduled_review_cmd};
use topics_server_landing::github::same_red_redelivery::{fail_lines_of, CheckRow};
use topics_server_metering::review::api::{self as sense, HostSystem, ReplayComment};
use topics_server_metering::review::ports::ReviewPolicy;
use topics_server_shared::shared::workflow;
use topics_server_tasks::pure::{board_base, task_comment_service};

use super::*;
use crate::wire::shared::SharedPorts;

fn wide(n: usize) -> i64 {
    i64::try_from(n).unwrap_or(i64::MAX)
}

fn narrow(n: i64) -> usize {
    usize::try_from(n).unwrap_or(0)
}

fn text(from: &Value, field: &str) -> Option<String> {
    from[field].as_str().map(str::to_string)
}

/// Read by field: one odd field does not drop the comment from the count.
fn bounce_comment(comment: &Value) -> red_bounce::RedBounceComment {
    red_bounce::RedBounceComment {
        author: text(comment, "author"),
        kind: text(comment, "kind"),
        origin: text(comment, "origin"),
        content: text(comment, "content").unwrap_or_default(),
    }
}

fn bounce_comments(comments: &[Value]) -> Vec<red_bounce::RedBounceComment> {
    comments.iter().map(bounce_comment).collect()
}

fn replay_comment(comment: &Value) -> ReplayComment {
    ReplayComment {
        author: text(comment, "author"),
        content: text(comment, "content").unwrap_or_default(),
        kind: text(comment, "kind"),
        created_at: text(comment, "createdAt"),
        quiet: comment["quiet"] == true,
    }
}

/// A row of the `ci` group as the `checks` group reads it. What only local
/// checks have is in `extra`.
fn check_row(run: &ci::CheckRun) -> cp::CheckRun {
    let extra = |field: &str| run.extra.get(field);
    let words = |field: &str| extra(field).and_then(Value::as_str).map(str::to_string);
    cp::CheckRun {
        name: run.name.clone(),
        cmd: run.cmd.clone(),
        ok: run.ok,
        code: run.code,
        ms: run.ms,
        timed_out: run.timed_out,
        not_measured: run.not_measured,
        queued_ms: extra("queuedMs").and_then(Value::as_i64),
        slowdown: extra("slowdown").and_then(Value::as_f64),
        tail: run.tail.clone(),
        spawn_error: words("spawnError"),
        ran_on: words("ranOn"),
        skipped: run.skipped,
        deferred_to_queue: run.deferred_to_queue,
        ci_run_red: run.ci_run_red.clone(),
        ci_commit: run.ci_commit.clone(),
        transient: run.transient,
    }
}

/// `personPlace(file, extra) !== null`. A rule of the board that cannot be read
/// makes the file a person's: it never lets it land alone.
fn place_of(file: &str, extra: &[Value]) -> Option<String> {
    let mut paths = Vec::with_capacity(extra.len());
    for rule in extra {
        let Some(pattern) = text(rule, "pattern") else { return Some("unreadable rule of the board".into()) };
        paths.push(landing::PersonPath { pattern, why: text(rule, "why").unwrap_or_default() });
    }
    person_place(file, &paths)
}

impl ci::Rounds for ReviewHost {
    fn max_auto_bounces(&self) -> i64 {
        wide(red_bounce::MAX_AUTO_BOUNCES)
    }
    fn is_person_word(&self, comment: &Value) -> bool {
        red_bounce::is_person_word(&SharedPorts, &bounce_comment(comment))
    }
    fn bounces_since_human(&self, comments: &[Value]) -> i64 {
        wide(red_bounce::bounces_since_human(&SharedPorts, &bounce_comments(comments)))
    }
    fn verdict(&self, card: &Value, comments: &[Value], turn_live: bool) -> ci::BounceVerdict {
        let card = red_bounce::RedBounceCard {
            status: text(card, "status").unwrap_or_default(),
            archived: card["archived"] == true,
            checks_state: text(card, "checksState"),
            checks_commit: text(card, "checksCommit"),
            delivery_commit: text(card, "deliveryCommit"),
            human_ask: text(card, "humanAsk"),
            failed_check: text(card, "failedCheck"),
        };
        match red_bounce::red_bounce_verdict(&SharedPorts, &card, &bounce_comments(comments), turn_live) {
            red_bounce::RedBounceVerdict::Bounce { bounce, round } => ci::BounceVerdict { bounce, round: wide(round), exhausted: false },
            red_bounce::RedBounceVerdict::Stay { bounce, exhausted, .. } => ci::BounceVerdict { bounce, round: 0, exhausted },
        }
    }
    fn bounce_message(&self, round: i64, why: &str, fail_lines: &[String]) -> String {
        red_bounce::red_bounce_message(narrow(round), why, fail_lines)
    }
    fn exhausted_message(&self, round: i64, why: &str) -> String {
        red_bounce::red_exhausted_message(narrow(round), why)
    }
    fn scheduled_message(&self, round: i64, why: &str) -> String {
        red_bounce::scheduled_bounce_message(narrow(round), why)
    }
    fn main_red_note(&self) -> String {
        red_bounce::MAIN_RED_NOTE.to_string()
    }
    fn fresh_session_note(&self) -> String {
        task_comment_service::FRESH_SESSION_NOTE.to_string()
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
        red_bounce::inherited_red(failed, main_failed, |check| others.get(check).map_or(0, |n| narrow(*n)))
    }
    fn checks_comment(&self, checks: &[ci::CheckRun], commit: Option<&str>) -> String {
        let rows: Vec<cp::CheckRun> = checks.iter().map(check_row).collect();
        checks_api::format_checks_comment(self, &rows, commit)
    }
    fn fail_lines(&self, checks: &[ci::CheckRun]) -> Vec<String> {
        let rows: Vec<CheckRow> = checks
            .iter()
            .map(|run| CheckRow { ok: run.ok, ci_evidence: board_contract::is_ci_evidence_check(&run.cmd), tail: Some(run.tail.clone()) })
            .collect();
        fail_lines_of(&rows)
    }
    fn is_person_place(&self, file: &str, extra: &[Value]) -> bool {
        place_of(file, extra).is_some()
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

/// The rules `server-metering` reads a thread with, from the crates that own them.
struct Policy;

impl ReviewPolicy for Policy {
    fn person_place(&self, path: &str, extra: &[Value]) -> Option<String> {
        place_of(path, extra)
    }
    fn same_commit(&self, a: Option<&str>, b: Option<&str>) -> bool {
        topics_server_landing::api::same_commit(a, b)
    }
    /// `personSpokeSinceReview`: the port in `server-landing` wants a whole
    /// `ThreadRules`, which no crate offers for these comments.
    fn person_spoke_since_review(&self, review_at: Option<&str>, thread: &[ReplayComment]) -> bool {
        if let Some(since) = review_at.filter(|at| !at.is_empty()) {
            return thread.iter().any(|c| self.is_person_speech(c) && c.created_at.as_deref().is_some_and(|at| !at.is_empty() && at >= since));
        }
        let machine = |c: &ReplayComment| matches!(comment_author::comment_author_label(c.author.as_deref()).kind, "system" | "dispatcher" | "verifier");
        thread.iter().rev().find(|c| self.is_thread_speech(c) && !machine(c)).is_some_and(|c| self.is_person_speech(c))
    }
    fn asks_only_approval(&self, text: &str) -> bool {
        workflow::asks_only_approval(&SharedPorts, text)
    }
    fn effective_reviewer_covers(&self, covers: &[String]) -> Vec<String> {
        workflow::effective_reviewer_covers(covers)
    }
    fn person_ask_classes(&self) -> Vec<String> {
        ask_class::PERSON_ASK_CLASSES.map(str::to_string).to_vec()
    }
    fn is_thread_speech(&self, comment: &ReplayComment) -> bool {
        board_questions::is_thread_speech(comment.kind.as_deref())
    }
    fn is_person_speech(&self, comment: &ReplayComment) -> bool {
        board_questions::is_person_speech(comment.kind.as_deref(), comment.author.as_deref(), Some(comment.quiet))
    }
    fn comment_author_kind(&self, author: &str) -> String {
        comment_author::comment_author_label(Some(author)).kind.to_string()
    }
    fn real_data_rule(&self) -> String {
        board_base::REAL_DATA_RULE.to_string()
    }
    fn newest_claude_id(&self, family: &str) -> String {
        topics_server_native_agent::access::newest_claude_id(family)
    }
}

impl ReviewHost {
    /// Asks git about main on a blocking thread. `None`: it could not tell.
    async fn ask_main<T: Send + 'static>(&self, ask: impl FnOnce(&HostSystem) -> Option<T> + Send + 'static) -> Option<T> {
        let Some(system) = self.find::<HostSystem>() else {
            eprintln!("[review] claims about main: {}", not_wired("server-metering::review::api::HostSystem"));
            return None;
        };
        match tokio::task::spawn_blocking(move || ask(&system)).await {
            Ok(answer) => answer,
            Err(error) => {
                eprintln!("[review] claims about main: {error}");
                None
            }
        }
    }
}

impl ci::Claims for ReviewHost {
    fn words(&self, comments: &[Value]) -> String {
        let thread: Vec<ReplayComment> = comments.iter().map(replay_comment).collect();
        sense::delivery_claim_words(&thread, &Policy)
    }
    fn claimed_shas(&self, words: &str) -> Vec<String> {
        sense::claimed_main_shas(words)
    }
    fn denies_the_land(&self, words: &str) -> bool {
        sense::land_is_denied_in_words(words)
    }
    asynk!(fn false_claims<'a, 'b>(&'z self, repo: &'a str, words: &'b str) -> Option<Vec<String>> {
        let (repo, words) = (PathBuf::from(repo), words.to_string());
        self.ask_main(move |system| sense::false_main_claims(&repo, &words, system)).await
    });
    asynk!(fn since_main<'a, 'b>(&'z self, repo: &'a str, commit: &'b str) -> Option<(i64, i64)> {
        let (repo, commit) = (PathBuf::from(repo), commit.to_string());
        let since = self.ask_main(move |system| sense::commits_since_main(&repo, &commit, system)).await?;
        Some((wide(since.commits), wide(since.files)))
    });
    fn note(&self, claims: &[String], commits: i64, files: i64) -> String {
        sense::main_claim_review_note(claims, narrow(commits), narrow(files))
    }
}

#[cfg(test)]
#[path = "rounds_tests.rs"]
mod rounds_tests;
