//! `services/reconciler-topics-review.ts` and `-review-runs.ts` (KANBAN-RECON-05):
//! the reviews the card reconciler asks for, one per delivered commit, all of them
//! in the database (`card_reviews`), and their verdict back on the card. In the
//! registry as [`TopicsReviews`].
//!
//! The primary key is the claim: two requests on the same head start one reviewer.
//! A run a restart cut is found by its owner and queued again. A clearing verdict is
//! the row of the bar the automatic land already reads, so the land keeps all of its
//! gates.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::runtime::Handle;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};
use topics_server_core::{js, reconciler_mode, step_owners};
use topics_server_fleet::primary::role::PrimaryRole;
use topics_server_landing::auto_merge::{scheduled_review_cmd, SCHEDULED_REVIEW_PREFIX};
use topics_server_landing::history::carried::carried_by_main;
use topics_server_landing::history::delivery_branch_ref::DeliveryBranchDeps;
use topics_server_landing::ports::{self as landing, Runner as _};
use topics_server_landing::records::card_work_dirs;
use topics_server_metering::review::api::{
    new_sense_nonce, review_delivery, sense_model_for, At, ReviewOutcome, ReviewRequest, ReviewState as Verdict, ScreensReading, SenseModels,
};
use topics_server_metering::review::ports::ReviewPolicy;
use topics_server_review::api::checks::Brakes;
use topics_server_review::api::ci as ci_api;
use topics_server_shared::server::provider_hold::ProviderHolds;
use topics_server_shared::server::quiet_mode::is_quiet_mode;
use topics_server_tasks::reconciler::{ReviewFact, ReviewState};
use topics_server_tasks::side::cards::workflow::read_workflow_rules;
use topics_server_tasks::{step_log, AddCommentArgs, TaskService};

use super::reconciler_doors::{is_sha, quota_spent, read_e2e_screens, RealDoors};
use super::reviewer_tools::{staged, thread_of, Machine, Policy};
use super::{lock, ReviewHost, RunnerSpawn};
use crate::wire::capacity::ResourceBlock;
use crate::wire::landing::LandingDesk;
use crate::wire::tasks::Board;
use crate::App;

const MAX_RUNNING_REVIEWS: usize = 2;
/// Reviews of the last 24 hours, counted with the scheduled review's judgments and capped like them.
const MAX_REVIEWS_PER_DAY: i64 = 60;
const DAY_MS: i64 = 86_400_000;
const COMMAND_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Clone)]
pub(crate) struct TopicsReviews(Arc<Inner>);

struct Inner {
    app: Weak<App>,
    runtime: Handle,
    /// This process: a row that runs under another one was cut by a restart.
    owner: String,
    running: Mutex<usize>,
    freed: Condvar,
}

/// A place among the running reviews, given back however the run ends.
struct Place(TopicsReviews);

impl Drop for Place {
    fn drop(&mut self) {
        *lock(&self.0 .0.running) -= 1;
        self.0 .0.freed.notify_all();
    }
}

fn stamp() -> String {
    js::iso_time(js::now_ms())
}

fn short(id: &str) -> &str {
    id.get(..8).unwrap_or(id)
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}

/// `authorModel`: the card's own model, else its session's, else the board's.
fn author_model(db: &Connection, card_id: &str) -> Option<String> {
    [
        "SELECT model FROM tasks WHERE id = ?",
        "SELECT topics.model FROM tasks JOIN topics ON topics.id = tasks.assigned_topic_id WHERE tasks.id = ?",
        "SELECT b.dispatch_model FROM tasks JOIN board_settings b ON b.project_id = tasks.project_id WHERE tasks.id = ?",
    ]
    .iter()
    .find_map(|sql| db.query_row(sql, [card_id], |r| r.get::<_, Option<String>>(0)).ok().flatten().filter(|m| !m.is_empty() && m != "auto"))
}

/// Why a verdict on this commit is not wanted any more. Asked before every model
/// call and in the same write as every effect: a verdict that comes late must not go
/// over a person. What cannot be read is outdated.
fn outdated(svc: &TaskService, card_id: &str, commit: &str) -> Option<String> {
    let unread = |error: String| Some(format!("the card could not be read: {error}"));
    let found = match svc.get(card_id, None) {
        Ok(Some(found)) => found,
        Ok(None) => return Some("the card is gone".into()),
        Err(error) => return unread(error.message),
    };
    let (card, comments) = match (serde_json::to_value(&found.task), serde_json::to_value(&found.comments)) {
        (Ok(card), Ok(comments)) => (card, comments),
        (Err(error), _) | (_, Err(error)) => return unread(error.to_string()),
    };
    if !reconciler_mode::is_reconciler_on(svc.db, text(&card, "projectId")) {
        return Some("the board's reconciler is off".into());
    }
    if text(&card, "status") != "review" || text(&card, "deliveryCommit") != commit || svc.is_archived(card_id).unwrap_or(true) {
        return Some("the card moved on".into());
    }
    if step_owners::is_held(svc.db, card_id).unwrap_or(true) {
        return Some("a person took the card".into());
    }
    if text(&card, "landIntent") == "human" {
        return Some("a person asked for the merge".into());
    }
    let thread = thread_of(comments.as_array().map_or(&[], Vec::as_slice));
    Policy.person_spoke_since_review(card["reviewAt"].as_str(), &thread).then(|| "a person wrote on the card".into())
}

fn verdict_note(commit: &str, outcome: &ReviewOutcome, model: Option<&str>) -> String {
    let word = match outcome.state {
        Verdict::Pass => "clear",
        Verdict::Reject => "rejected",
        Verdict::Person => "left to a person",
        Verdict::Unmeasured => "not measured",
    };
    let by = model.map_or_else(String::new, |m| format!(" by {m}"));
    let mut lines = vec![format!("Review of `{}`{by}: {word}. {}", short(commit), outcome.reason)];
    if !outcome.proofs.is_empty() {
        lines.push("Run:".into());
    }
    lines.extend(outcome.proofs.iter().map(|p| {
        let at = if p.at == At::Base { " (base, without the change)" } else { "" };
        format!("- `{}` -> exit {}{at}", p.command, p.exit)
    }));
    lines.join("\n")
}

/// The verdict on the card, only while it is still wanted: one write, so nobody
/// speaks between the look and the effect. `false`: nothing was written.
fn write_verdict(svc: &TaskService, card_id: &str, commit: &str, outcome: &ReviewOutcome, model: Option<&str>) -> topics_server_tasks::Result<bool> {
    if let Some(why) = outdated(svc, card_id, commit) {
        eprintln!("[review] {}: verdict kept off the card: {why}", short(card_id));
        return Ok(false);
    }
    let Some(found) = svc.get(card_id, None)? else { return Ok(false) };
    if outcome.state == Verdict::Person {
        step_log::mark_person_look(svc.db, card_id, Some(commit), &stamp())?;
    } else {
        let card = serde_json::to_value(&found.task).unwrap_or_default();
        let mut runs: Vec<Value> = card["checks"].as_array().cloned().unwrap_or_default();
        runs.retain(|r| !text(r, "cmd").starts_with(SCHEDULED_REVIEW_PREFIX));
        let ok = outcome.state == Verdict::Pass;
        let tail = topics_server_landing::records::text::utf16_prefix(&outcome.reason, 400);
        runs.push(json!({ "name": "Review", "cmd": scheduled_review_cmd(commit), "ok": ok, "code": i32::from(!ok), "ms": 0, "timedOut": false, "tail": tail }));
        svc.record_checks(&json!({ "taskId": card_id, "state": card["checksState"], "commit": card["checksCommit"], "runs": runs }))?;
    }
    svc.add_comment(&AddCommentArgs {
        task_id: card_id.into(),
        author: "system".into(),
        kind: Some("service".into()),
        content: verdict_note(commit, outcome, model),
        ..Default::default()
    })?;
    Ok(true)
}

impl TopicsReviews {
    pub(crate) fn new(app: &Arc<App>) -> Self {
        let owner = new_sense_nonce().unwrap_or_else(|| format!("{}-{}", std::process::id(), js::now_ms()));
        Self(Arc::new(Inner { app: Arc::downgrade(app), runtime: Handle::current(), owner, running: Mutex::new(0), freed: Condvar::new() }))
    }

    fn app(&self) -> Option<Arc<App>> {
        self.0.app.upgrade()
    }

    fn write<T>(&self, change: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, String> {
        // The board's writer is this one: a thread that holds it would wait for itself.
        if Board::writing() {
            return Err("the board's writer is already held by this thread".into());
        }
        self.app().ok_or("the server is closing")?.ctx.db.write_blocking(change).map_err(|e| e.to_string())
    }

    fn stored(&self, card_id: &str, commit: &str) -> Option<(String, Option<String>)> {
        let read = |db: &Connection| {
            db.query_row("SELECT state, reason FROM card_reviews WHERE card_id = ? AND commit_sha = ?", [card_id, commit], |r| Ok((r.get(0)?, r.get(1)?))).optional()
        };
        self.app()?.ctx.db.read_blocking(read).map_err(|e| eprintln!("[review] {}: {e}", short(card_id))).ok().flatten()
    }

    /// Starts what is queued, as far as there is room; takes up what a restart cut.
    pub(crate) fn pump(&self) {
        if let Err(error) = self.start_queued() {
            eprintln!("[review] queue: {error}");
        }
    }

    fn start_queued(&self) -> Result<(), String> {
        let Some(app) = self.app() else { return Ok(()) };
        // Another server's runs are its own.
        if !self.is_active(&app) {
            return Ok(());
        }
        let me = self.0.owner.as_str();
        self.write(|db| db.execute("UPDATE card_reviews SET state = 'queued', owner = NULL WHERE state = 'running' AND owner IS NOT ?", [me]))?;
        let mut running = lock(&self.0.running);
        while *running < MAX_RUNNING_REVIEWS {
            let next = |db: &Connection| {
                db.query_row("SELECT card_id, commit_sha FROM card_reviews WHERE state = 'queued' ORDER BY created_at LIMIT 1", [], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).optional()
            };
            let Some((card, commit)) = app.ctx.db.read_blocking(next).map_err(|e| e.to_string())? else { break };
            if !self.has_room(&app)? {
                break;
            }
            let claimed = self.write(|db| {
                db.execute(
                    "UPDATE card_reviews SET state = 'running', owner = ?, updated_at = ? WHERE card_id = ? AND commit_sha = ? AND state = 'queued'",
                    [me, &stamp(), &card, &commit],
                )
            })?;
            if claimed == 0 {
                break;
            }
            *running += 1;
            let place = Place(self.clone());
            self.0.runtime.spawn_blocking(move || {
                let reviews = place.0.clone();
                if let Err(error) = reviews.run(&card, &commit) {
                    eprintln!("[review] {}: {error}", short(&card));
                }
                drop(place);
                reviews.pump();
            });
        }
        Ok(())
    }

    /// The primary server, not a quiet copy, not one that is closing.
    fn is_active(&self, app: &App) -> bool {
        !is_quiet_mode(&topics_server_shared::api::process_env())
            && app.services.find::<PrimaryRole>().is_none_or(|role| role.is_primary())
            && !self.is_closing(app)
    }

    fn is_closing(&self, app: &App) -> bool {
        app.services.find::<Brakes>().is_some_and(|brakes| brakes.stopping())
    }

    /// The machine, the plan and the daily cap.
    fn has_room(&self, app: &App) -> Result<bool, String> {
        if quota_spent(app.services.find::<ProviderHolds>().as_deref()) {
            return Ok(false);
        }
        let since = js::now_ms() - DAY_MS;
        let today: i64 = app
            .ctx
            .db
            .read_blocking(|db| db.query_row("SELECT COUNT(*) FROM scheduled_review_judgments WHERE at >= ?", [since], |r| r.get(0)))
            .map_err(|e| e.to_string())?;
        if today >= MAX_REVIEWS_PER_DAY {
            return Ok(false);
        }
        // Without the gauge nothing says the machine has room: held.
        let free = || app.services.find::<ResourceBlock>().is_some_and(|gauge| gauge.verdict(&ResourceBlock::preview_hold()).reason.is_none());
        Ok(staged(app).has_room || free())
    }

    fn run(&self, card_id: &str, commit: &str) -> Result<(), String> {
        let reviewed = catch_unwind(AssertUnwindSafe(|| self.review(card_id, commit)));
        let (outcome, model) = reviewed.unwrap_or_else(|_| (ReviewOutcome::unmeasured("the review stopped on an error"), None));
        let Some(app) = self.app() else { return Ok(()) };
        // Cut by the shutdown: the row stays this process's, and the next one takes it up.
        if self.is_closing(&app) && outcome.state == Verdict::Unmeasured {
            return Ok(());
        }
        let me = self.0.owner.as_str();
        // A run that failed on a spent plan is not an attempt: it waits in the queue.
        if outcome.state == Verdict::Unmeasured && quota_spent(app.services.find::<ProviderHolds>().as_deref()) {
            let back = "UPDATE card_reviews SET state = 'queued', owner = NULL, updated_at = ? WHERE card_id = ? AND commit_sha = ? AND owner = ?";
            return self.write(|db| db.execute(back, [&stamp(), card_id, commit, me])).map(drop);
        }
        let proofs = serde_json::to_string(&outcome.proofs).map_err(|e| e.to_string())?;
        let stored = self.write(|db| {
            db.execute(
                "UPDATE card_reviews SET state = ?, reason = ?, object = ?, proofs = ?, model = ?, updated_at = ? WHERE card_id = ? AND commit_sha = ? AND owner = ? AND state = 'running'",
                params![outcome.state.as_str(), outcome.reason, outcome.object, proofs, model, stamp(), card_id, commit, me],
            )
        })?;
        if stored == 0 {
            return Err("this run is no longer the owner of its review: its verdict is dropped".into());
        }
        self.settle(&app, card_id, commit, outcome, model).map_err(|error| format!("verdict not written on the card: {error}"))
    }

    fn repo_of(&self, app: &App, card_id: &str, project_id: &str) -> Option<String> {
        let desk = app.services.find::<LandingDesk>()?;
        desk.delivery_ref(card_id).map(|found| found.repo_path).or_else(|| desk.host.board_repo_path(project_id))
    }

    fn review(&self, card_id: &str, commit: &str) -> (ReviewOutcome, Option<String>) {
        let mut model = None;
        let outcome = self.review_with(card_id, commit, &mut model).unwrap_or_else(|why| ReviewOutcome::unmeasured(&why));
        (outcome, model)
    }

    fn review_with(&self, card_id: &str, commit: &str, used: &mut Option<String>) -> Result<ReviewOutcome, String> {
        let app = self.app().ok_or("the server is closing")?;
        let board = app.services.find::<Board>().ok_or("no board")?;
        let old = || board.read(|svc| Ok(outdated(svc, card_id, commit))).unwrap_or_else(|e| Some(e.message));
        if let Some(why) = old() {
            return Err(why);
        }
        if !is_sha(commit) {
            return Err("the delivered commit is not a commit id".into());
        }
        let found = board.read(|svc| svc.get(card_id, None)).map_err(|e| e.message)?.ok_or("the card is gone")?;
        let project = found.task.project_id.clone();
        let (rules, author) = app
            .ctx
            .db
            .read_blocking(|db| Ok((read_workflow_rules(db, &project), author_model(db, card_id))))
            .map_err(|e| e.to_string())?;
        let rules = rules.map_err(|e| e.message)?;
        let chosen = |key: &str, family: &str| {
            let named = rules.reviewer_models.get(key).and_then(Value::as_str).filter(|m| !m.is_empty());
            Some(named.map_or_else(|| Policy.newest_claude_id(family), str::to_string))
        };
        let models = SenseModels { primary: chosen("primary", "sonnet"), fallback: chosen("fallback", "opus") };
        let model = sense_model_for(author.as_deref(), &models, &Policy);
        *used = Some(model.clone());
        let repo = self.repo_of(&app, card_id, &project).ok_or("the card's repository was not found")?;

        let card = serde_json::to_value(&found.task).map_err(|e| e.to_string())?;
        let thread = found.comments.iter().map(|c| format!("{}: {}", Policy.comment_author_kind(&c.author), c.content));
        let desk = app.services.find::<LandingDesk>().ok_or("no landing desk")?;
        let request = ReviewRequest {
            title: text(&card, "text").into(),
            description: text(&card, "description").into(),
            thread: thread.collect::<Vec<_>>().join("\n\n"),
            person_paths: rules.person_paths.iter().map(serde_json::to_value).collect::<Result<_, _>>().map_err(|e| e.to_string())?,
            sight_delegated: desk.sight_delegated(card_id, &project),
            work_dirs: card_work_dirs(text(&card, "description"), &app.ctx.home),
        };
        let screens = || self.screens(&app, &desk, &repo, commit);
        let mut counted = false;
        let mut may_ask = || {
            if old().is_some() || self.is_closing(&app) {
                return false;
            }
            // A call that cannot be counted against the day's cap is not made.
            let count = |db: &Connection| db.execute("INSERT INTO scheduled_review_judgments (at) VALUES (?)", [js::now_ms()]);
            counted = counted || self.write(count).map_err(|e| eprintln!("[review] judgment not counted: {e}")).is_ok();
            counted
        };
        let mut doors = RealDoors {
            machine: Arc::new(Machine::of(&app, self.0.runtime.clone())),
            repo: PathBuf::from(&repo),
            card_id,
            commit,
            model: &model,
            holds: app.services.find::<ProviderHolds>(),
            screens: &screens,
            may_ask: &mut may_ask,
        };
        let outcome = review_delivery(&request, &mut doors, &Policy);
        Ok(match old() {
            Some(why) => ReviewOutcome { proofs: outcome.proofs, ..ReviewOutcome::unmeasured(&why) },
            None => outcome,
        })
    }

    fn screens(&self, app: &App, desk: &LandingDesk, repo_path: &str, commit: &str) -> ScreensReading {
        let run = |argv: &[&str]| desk.runner().run(&landing::Command { argv, cwd: Some(repo_path), timeout: COMMAND_TIMEOUT, ..Default::default() });
        let origin = run(&["git", "remote", "get-url", "origin"]);
        if origin.code != 0 || !origin.stdout.to_lowercase().contains("github.com") {
            return ScreensReading::None;
        }
        let Some(repo) = ci_api::repo_from_remote(origin.stdout.trim()) else { return ScreensReading::Unreadable("origin names no repository".into()) };
        let log_of = |job: i64| {
            let out = run(&["gh", "api", &format!("repos/{repo}/actions/jobs/{job}/logs")]);
            (out.code == 0).then_some(out.stdout)
        };
        let github = ci_api::Gh { spawn: Arc::new(RunnerSpawn(desk.runner().clone())), home: app.root.to_string_lossy().into_owned() };
        self.0.runtime.block_on(read_e2e_screens(&github, &repo, commit, &log_of))
    }

    /// Already in main through another pull request: the next pass closes it, nothing sends it back.
    fn already_in_main(&self, app: &App, card_id: &str, commit: &str) -> bool {
        let Some(desk) = app.services.find::<LandingDesk>() else { return false };
        let read = |db: &Connection| db.query_row("SELECT project_id, delivery_branch FROM tasks WHERE id = ?", [card_id], |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?)));
        let Ok((Some(project), Some(branch))) = app.ctx.db.read_blocking(read) else { return false };
        let Some(repo) = self.repo_of(app, card_id, &project).filter(|_| !branch.is_empty()) else { return false };
        let run = |argv: &[&str], cwd: &str| desk.runner().run(&landing::Command { argv, cwd: Some(cwd), timeout: COMMAND_TIMEOUT, ..Default::default() });
        let main = topics_server_worktrees::api::published_main_ref(std::path::Path::new(&repo));
        carried_by_main(&run, &repo, commit, &branch, &main)
    }

    /// The verdict onto the card; the row is already stored.
    fn settle(&self, app: &Arc<App>, card_id: &str, commit: &str, outcome: ReviewOutcome, model: Option<String>) -> Result<(), String> {
        let state = outcome.state;
        if state == Verdict::Unmeasured || (state == Verdict::Reject && self.already_in_main(app, card_id, commit)) {
            return Ok(());
        }
        let board = app.services.find::<Board>().ok_or("no board")?;
        let (id, sha, reason) = (card_id.to_string(), commit.to_string(), outcome.reason.clone());
        if !board.write(move |svc| write_verdict(svc, &id, &sha, &outcome, model.as_deref())).map_err(|e| e.message)? {
            return Ok(());
        }
        if let Some(host) = app.services.find::<ReviewHost>() {
            host.tell(card_id);
        }
        let project = board.read(|svc| svc.get(card_id, None)).map_err(|e| e.message)?.map(|found| found.task.project_id).ok_or("the card is gone")?;
        let desk = app.services.find::<LandingDesk>().ok_or("no landing desk")?;
        match state {
            Verdict::Reject => {
                let why = rejection_message(commit, &reason);
                let sent = match staged(app).bounces {
                    Some(bounce) => bounce(card_id, &why),
                    None => desk.review_bounce(&project, card_id, &why),
                };
                if !sent {
                    eprintln!("[review] {}: rejected, and the send-back was not taken", short(card_id));
                }
            }
            Verdict::Pass => desk.try_auto_land(&project, card_id).map_err(|why| format!("cleared, not offered to the land: {why}"))?,
            _ => {}
        }
        Ok(())
    }

    /// Asks for the review of a commit. One already reviewed or waiting is left as it is.
    pub(crate) fn request(&self, card_id: &str, commit: &str) -> Result<(), String> {
        let at = stamp();
        self.write(|db| {
            db.execute(
                "INSERT INTO card_reviews (card_id, commit_sha, state, created_at, updated_at) VALUES (?1, ?2, 'queued', ?3, ?3) \
                 ON CONFLICT(card_id, commit_sha) DO UPDATE SET state = 'queued', owner = NULL, updated_at = excluded.updated_at WHERE card_reviews.state = 'unmeasured'",
                [card_id, commit, &at],
            )
        })?;
        self.pump();
        Ok(())
    }

    /// What the reconciler reads; `None` = no reviewer has spoken or is speaking.
    pub(crate) fn fact(&self, card_id: &str, commit: &str) -> Option<ReviewFact> {
        let state = match self.stored(card_id, commit)?.0.as_str() {
            "queued" | "running" => ReviewState::Running,
            "pass" => ReviewState::Pass,
            "reject" => ReviewState::Reject,
            _ => return None,
        };
        Some(ReviewFact { state, commit: Some(commit.to_string()) })
    }

    /// Why the reviewer left this commit to a person.
    pub(crate) fn hold(&self, card_id: &str, commit: &str) -> Option<String> {
        self.stored(card_id, commit).filter(|(state, _)| state == "person").and_then(|(_, reason)| reason)
    }

    /// The reason stored with the verdict on this commit.
    pub(crate) fn reason(&self, card_id: &str, commit: &str) -> Option<String> {
        self.stored(card_id, commit)?.1
    }

    /// Waits for the runs in flight.
    #[cfg(test)]
    pub(crate) fn idle(&self) {
        let running = lock(&self.0.running);
        drop(self.0.freed.wait_while(running, |n| *n > 0).unwrap());
    }
}

/// `rejectionMessage`: what the author reads when the reviewer rejects.
pub(crate) fn rejection_message(commit: &str, reason: &str) -> String {
    let short = commit.get(..8).unwrap_or(commit);
    format!(
        "{}. The reviewer rejected `{short}`: {reason}\n\nFix it on your branch, commit and put the card back in review.",
        topics_server_shared::services::red_bounce::SCHEDULED_BOUNCE_NOTE
    )
}
