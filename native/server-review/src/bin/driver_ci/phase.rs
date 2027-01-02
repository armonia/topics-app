//! The second half of the `ci` group, driven from `parity/ci-phase.test.ts`: the
//! phase, the watch of main, the pictures of a card, the waits for a pull
//! request and the rerun of an empty CI.
//!
//! A phase lives across many calls, so one `world` call stays open: it asks its
//! host for the `next` step and hands back the outcome of the one before. Every
//! service behind the ports is the real TypeScript one, asked over the wire.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::task::{Context, Poll, Waker};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::runtime::Handle;
use topics_server_core::Db;
use topics_server_review::api::ci::*;
use topics_server_review::ports::ci::{
    Board, BoardSettings, BounceVerdict, Card, Chats, CheckRun, Claims, Culprits, Git, GitOutput, Got, Integration, IntegrationQueue, LandOptions, LandStatus, LandingPath, Lands, Measure, Models,
    NewComment, NewTask, Offers, Pictures, QueueHooks, ReviewCheck, Rounds, SpecPick, StallAsk, StalledCard, Task, TaskUpdate, Wake, WorkflowRules,
};

use super::{got, int, parsed, s, strings, to, Board as BoardContract, Host, Identity};

// ── the remote side of the ports ────────────────────────────────────────────

/// Every port of the phase, asked to the test.
#[derive(Clone)]
struct Remote {
    host: Arc<Host>,
    offers: Offers,
}

impl Remote {
    fn new(host: Arc<Host>, a: &Value) -> Arc<Self> {
        Arc::new(Self { host, offers: serde_json::from_value(a["offers"].clone()).unwrap_or_default() })
    }

    /// The same question from a port method that is not async. The answer comes from
    /// the thread that reads stdin's messages, never from this one: see [`handle`].
    fn now(&self, method: &str, args: Value) -> Value {
        let mut asked = Box::pin(tokio::task::unconstrained(self.host.ask(method, args)));
        let mut context = Context::from_waker(Waker::noop());
        loop {
            if let Poll::Ready(answer) = asked.as_mut().poll(&mut context) {
                return answer.unwrap_or_else(|e| panic!("driver: {method}: {e}"));
            }
            std::thread::sleep(Duration::from_micros(20));
        }
    }

    fn typed_now<T: serde::de::DeserializeOwned>(&self, method: &str, args: Value) -> T {
        serde_json::from_value(self.now(method, args)).unwrap_or_else(|e| panic!("driver: bad answer of {method}: {e}"))
    }
}

#[async_trait]
impl Board for Remote {
    async fn get(&self, task_id: &str, project_id: Option<&str>) -> Got<Option<Card>> {
        self.host.typed("get", json!([task_id, project_id])).await
    }
    async fn add_comment(&self, comment: NewComment) -> Got<()> {
        self.host.unit("addComment", json!([comment])).await
    }
    async fn update(&self, update: TaskUpdate) -> Got<Task> {
        self.host.typed("update", json!([update])).await
    }
    async fn set_land_intent(&self, task_id: &str, who: Option<&str>, in_ci: bool) -> Got<Task> {
        self.host.typed("setLandIntent", json!([task_id, who, in_ci])).await
    }
    async fn review_decision(&self, task_id: &str, decision: &str, comment: Option<&str>, project_id: &str) -> Got<Task> {
        self.host.typed("reviewDecision", json!([task_id, decision, comment, project_id])).await
    }
    async fn settings(&self, project_id: &str) -> Got<BoardSettings> {
        self.host.typed("settings", json!([project_id])).await
    }
    async fn rules(&self, project_id: &str) -> Got<WorkflowRules> {
        self.host.typed("rules", json!([project_id])).await
    }
    async fn create(&self, task: NewTask) -> Got<Task> {
        self.host.typed("create", json!([task])).await
    }
    async fn close_by_system(&self, project_id: &str, task_id: &str, proof: &str) -> Got<Task> {
        self.host.typed("closeBySystem", json!([project_id, task_id, proof])).await
    }
    async fn merged_into_twin(&self, project_id: &str, text: &str, description: &str, created_by: &str, fingerprint: &str) -> Got<bool> {
        self.host.typed("mergedIntoTwin", json!([project_id, text, description, created_by, fingerprint])).await
    }
    async fn set_wait(&self, task_id: &str, reason: &str, since: &str) -> Got<()> {
        self.host.unit("setWait", json!([task_id, reason, since])).await
    }
    async fn clear_wait_and_checks(&self, task_id: &str) -> Got<()> {
        self.host.unit("clearWaitAndChecks", json!([task_id])).await
    }
    async fn write_ci_after(&self, task_id: &str, mark: Option<&str>) -> Got<()> {
        self.host.unit("writeCiAfter", json!([task_id, mark])).await
    }
    async fn leave_ci_stage(&self, task_id: &str) -> Got<()> {
        self.host.unit("leaveCiStage", json!([task_id])).await
    }
}

#[async_trait]
impl Rounds for Remote {
    fn max_auto_bounces(&self) -> i64 {
        self.typed_now("maxAutoBounces", json!([]))
    }
    fn is_person_word(&self, comment: &Value) -> bool {
        self.typed_now("isPersonWord", json!([comment]))
    }
    fn bounces_since_human(&self, comments: &[Value]) -> i64 {
        self.typed_now("bouncesSinceHuman", json!([comments]))
    }
    fn verdict(&self, card: &Value, comments: &[Value], turn_live: bool) -> BounceVerdict {
        self.typed_now("verdict", json!([card, comments, turn_live]))
    }
    fn bounce_message(&self, round: i64, why: &str, fail_lines: &[String]) -> String {
        self.typed_now("bounceMessage", json!([round, why, fail_lines]))
    }
    fn exhausted_message(&self, round: i64, why: &str) -> String {
        self.typed_now("exhaustedMessage", json!([round, why]))
    }
    fn scheduled_message(&self, round: i64, why: &str) -> String {
        self.typed_now("scheduledMessage", json!([round, why]))
    }
    fn main_red_note(&self) -> String {
        self.typed_now("mainRedNote", json!([]))
    }
    fn fresh_session_note(&self) -> String {
        self.typed_now("freshSessionNote", json!([]))
    }
    fn inherited_wait(&self) -> String {
        self.typed_now("inheritedWait", json!([]))
    }
    fn inherited_window_ms(&self) -> i64 {
        self.typed_now("inheritedWindowMs", json!([]))
    }
    fn inherited_check(&self, wait_reason: Option<&str>) -> Option<String> {
        self.typed_now("inheritedCheck", json!([wait_reason]))
    }
    fn main_shows_red(&self, check: &str, main_failed: &[String]) -> bool {
        self.typed_now("mainShowsRed", json!([check, main_failed]))
    }
    fn inherited_red(&self, failed: &[String], main_failed: &[String], others: &HashMap<String, i64>) -> Option<String> {
        self.typed_now("inheritedRed", json!([failed, main_failed, others]))
    }
    fn checks_comment(&self, checks: &[CheckRun], commit: Option<&str>) -> String {
        self.typed_now("checksComment", json!([checks, commit]))
    }
    fn fail_lines(&self, checks: &[CheckRun]) -> Vec<String> {
        self.typed_now("failLines", json!([checks]))
    }
    fn is_person_place(&self, file: &str, extra: &[Value]) -> bool {
        self.typed_now("isPersonPlace", json!([file, extra]))
    }
    fn scheduled_review_cmd(&self, commit: &str) -> String {
        self.typed_now("scheduledReviewCmd", json!([commit]))
    }
    async fn note_stale_checks(&self, task_id: &str, checks_commit: Option<&str>, delivery_commit: &str) {
        let _ = self.host.unit("noteStaleChecks", json!([task_id, checks_commit, delivery_commit])).await;
    }
}

#[async_trait]
impl Claims for Remote {
    fn words(&self, comments: &[Value]) -> String {
        self.typed_now("claimWords", json!([comments]))
    }
    fn claimed_shas(&self, words: &str) -> Vec<String> {
        self.typed_now("claimedShas", json!([words]))
    }
    fn denies_the_land(&self, words: &str) -> bool {
        self.typed_now("deniesTheLand", json!([words]))
    }
    async fn false_claims(&self, repo: &str, words: &str) -> Option<Vec<String>> {
        self.host.typed("falseClaims", json!([repo, words])).await.ok().flatten()
    }
    async fn since_main(&self, repo: &str, commit: &str) -> Option<(i64, i64)> {
        self.host.typed("sinceMain", json!([repo, commit])).await.ok().flatten()
    }
    fn note(&self, claims: &[String], commits: i64, files: i64) -> String {
        self.typed_now("claimNote", json!([claims, commits, files]))
    }
}

#[async_trait]
impl LandingPath for Remote {
    fn stall_minutes(&self) -> i64 {
        self.typed_now("stallMinutes", json!([]))
    }
    async fn record(&self, task_id: &str, event: &str) {
        let _ = self.host.unit("recordPath", json!([task_id, event])).await;
    }
    async fn stalled(&self, now_ms: i64, queued: &[(String, String)]) -> Got<Vec<StalledCard>> {
        self.host.typed("stalled", json!([now_ms, queued])).await
    }
    async fn queued_stall_asks(&self) -> Got<Vec<StallAsk>> {
        self.host.typed("queuedStallAsks", json!([])).await
    }
    async fn swap_ask(&self, project_id: &str, task_id: &str, from: Option<&str>, to: &str) -> Got<Option<Task>> {
        self.host.typed("swapAsk", json!([project_id, task_id, from, to])).await
    }
}

#[async_trait]
impl Integration for Remote {
    async fn measure(&self, repo: &str, cards: &[(String, String)], checks: &[ReviewCheck]) -> Measure {
        self.host.typed("measureIntegration", json!([repo, cards, checks])).await.unwrap_or_else(|e| panic!("driver: {e}"))
    }
}

#[async_trait]
impl Lands for Remote {
    fn offers(&self) -> Offers {
        self.offers
    }
    async fn turn_is_live(&self, task: &Task) -> bool {
        self.host.typed("turnIsLive", json!([task])).await.unwrap_or(false)
    }
    async fn land_direct(&self, project_id: &str, task_id: &str, options: &LandOptions) -> Value {
        self.host.ask("landDirect", json!([project_id, task_id, options])).await.unwrap_or_default()
    }
    async fn mark_land_pending(&self, task_id: &str) {
        let _ = self.host.unit("markLandPending", json!([task_id])).await;
    }
    async fn when_landed(&self, task_id: &str) -> Option<Got<Value>> {
        match self.host.ask("whenLanded", json!([task_id])).await {
            Ok(Value::Null) => None,
            Ok(mut settled) => Some(Ok(settled["settled"].take())),
            Err(e) => Some(Err(e)),
        }
    }
    async fn land_status(&self, task_id: &str) -> Option<LandStatus> {
        self.host.typed("landStatus", json!([task_id])).await.ok().flatten()
    }
    async fn try_auto_land(&self, project_id: &str, task_id: &str) -> Got<()> {
        self.host.unit("tryAutoLand", json!([project_id, task_id])).await
    }
    async fn integration_repo(&self, task_id: &str) -> Option<String> {
        self.host.typed("integrationRepo", json!([task_id])).await.ok().flatten()
    }
    async fn merge_queue_mode(&self, task_id: &str) -> Got<String> {
        self.host.typed("mergeQueueMode", json!([task_id])).await
    }
    async fn landed_by_pull_request(&self, task_id: &str, commit: &str) -> Got<bool> {
        self.host.typed("landedByPullRequest", json!([task_id, commit])).await
    }
    async fn files_between(&self, task_id: &str, from: &str, to: &str) -> Option<Vec<String>> {
        self.host.typed("filesBetween", json!([task_id, from, to])).await.ok().flatten()
    }
    async fn resume(&self, task_id: &str, message: &str) -> Got<()> {
        self.host.unit("resume", json!([task_id, message])).await
    }
    async fn enter_todo(&self, project_id: &str, task_id: &str) {
        let _ = self.host.unit("enterTodo", json!([project_id, task_id])).await;
    }
}

impl Models for Remote {
    fn newest(&self, family: &str) -> String {
        self.typed_now("newestModel", json!([family]))
    }
}

#[async_trait]
impl MainCi for Remote {
    async fn port(&self, project_id: &str) -> Option<Arc<dyn MainCiPort>> {
        let there: bool = self.host.typed("mainPort", json!([project_id])).await.ok()?;
        there.then(|| Arc::new(self.clone()) as Arc<dyn MainCiPort>)
    }
}

#[async_trait]
impl MainCiPort for Remote {
    async fn recent(&self) -> Got<Vec<MainCiCommit>> {
        self.host.typed("main.recent", json!([])).await
    }
    async fn verdict(&self, sha: &str) -> Got<MainCiVerdict> {
        self.host.typed("main.verdict", json!([sha])).await
    }
    async fn enters_at(&self, commit: &str, sha: &str) -> Got<bool> {
        self.host.typed("main.entersAt", json!([commit, sha])).await
    }
    async fn quarantine(&self) -> Got<Option<String>> {
        self.host.typed("main.quarantine", json!([])).await
    }
}

#[async_trait]
impl RedKeeper for Remote {
    async fn owned(&self, sha: &str, _port: &dyn MainCiPort) -> bool {
        self.host.typed("owned", json!([sha])).await.unwrap_or(false)
    }
    async fn open(&self, commit: &MainCiCommit, verdict: &MainCiVerdict) -> Got<bool> {
        self.host.typed("open", json!([commit, verdict])).await
    }
}

#[async_trait]
impl Pictures for Remote {
    fn preview_view(&self, files: &[String]) -> Option<String> {
        self.typed_now("previewView", json!([files]))
    }
    fn is_durable_preview(&self, current: Option<&str>) -> bool {
        self.typed_now("isDurablePreview", json!([current]))
    }
    async fn related_specs(&self, cwd: &str, touched: &[String]) -> Vec<SpecPick> {
        self.host.typed("relatedSpecs", json!([cwd, touched])).await.unwrap_or_default()
    }
}

#[async_trait]
impl Spawn for Remote {
    async fn run(&self, argv: &[String], cwd: &str, _cap_ms: u64) -> Spawned {
        self.host.typed("spawn", json!([argv, cwd])).await.unwrap_or_else(|e| Spawned { code: 1, out: String::new(), err: e })
    }
}

#[async_trait]
impl PrReader for Remote {
    async fn read(&self, repo: &str, number: i64) -> Got<Option<PrSnapshot>> {
        self.host.typed("readPr", json!([repo, number])).await
    }
}

#[async_trait]
impl Chats for Remote {
    async fn is_open(&self, session_key: &str) -> bool {
        self.host.typed("chatOpen", json!([session_key])).await.unwrap_or(false)
    }
    async fn wake(&self, wait_id: &str, session_key: &str, text: Option<&str>) -> Got<Wake> {
        self.host.typed("wake", json!([wait_id, session_key, text])).await
    }
}

// ── the fake queue ──────────────────────────────────────────────────────────

fn rule_of(landed: bool) -> &'static str {
    if landed {
        "after"
    } else {
        "before"
    }
}

/// Only what it is asked: the steps of the test call its hooks by hand.
struct FakeQueue {
    remote: Arc<Remote>,
    rule: &'static str,
}

#[async_trait]
impl IntegrationQueue for FakeQueue {
    fn request(&self, project_id: &str, task_id: &str) {
        self.remote.now("request", json!([self.rule, project_id, task_id]));
    }
    fn pending(&self, project_id: &str) -> Vec<String> {
        self.remote.typed_now("pending", json!([self.rule, project_id]))
    }
    async fn idle(&self, project_id: &str) {
        let _ = self.remote.host.unit("idle", json!([self.rule, project_id])).await;
    }
}

type Hooks = Arc<std::sync::Mutex<HashMap<&'static str, Arc<dyn QueueHooks>>>>;

// The unit hooks go through `none`, so every arm reads the same way.
#[allow(clippy::unit_arg)]
async fn hook(q: &dyn QueueHooks, step: &Value) -> Result<Value, String> {
    let (project, task, why) = (s(step, "project"), s(step, "task"), s(step, "why"));
    let tasks = strings(&step["tasks"]);
    let none = |()| Value::Null;
    Ok(match s(step, "hook") {
        "landed" => json!(q.landed()),
        "collectMs" => json!(q.collect_ms()),
        "measure" => to(q.measure(project, &tasks).await?),
        "land" => none(q.land(project, task).await?),
        "bounce" => none(q.bounce(project, task, why).await?),
        "giveUp" => none(q.give_up(project, task, why).await),
        "stillWanted" => json!(q.still_wanted(project, task).await),
        "note" => none(q.note(task, why).await),
        "solo" => json!(q.solo(project, task).await),
        "dropped" => none(q.dropped(project, task).await),
        "onGreen" => none(q.on_green(task).await),
        "alreadyMerged" => json!(q.already_merged(project, task).await),
        "viaMergeQueue" => json!(q.via_merge_queue(project, task).await),
        "abandon" => match q.abandon(project, task, why).await {
            Some(closed) => {
                closed?;
                json!(true)
            }
            None => json!(false),
        },
        "bisect" => json!(q.bisect(project, &tasks).await.map(|c: Culprits| json!({"guilty": c.guilty, "why": c.why}))),
        other => return Err(format!("driver: unknown hook {other}")),
    })
}

// ── the world of one phase ──────────────────────────────────────────────────

fn mode_name(mode: CiMode) -> &'static str {
    match mode {
        CiMode::Off => "off",
        CiMode::Before => "before",
        CiMode::After => "after",
    }
}

async fn held(remote: &Remote, id: &str) -> Result<Task, String> {
    Ok(Board::get(remote, id, None).await?.ok_or("driver: no such card")?.task)
}

#[allow(clippy::unit_arg)]
async fn step_of(phase: &CiPhase, hooks: &Hooks, remote: &Remote, step: &Value) -> Result<Value, String> {
    let (project, task) = (s(step, "project"), s(step, "task"));
    let options = LandOptions { recheck: step["recheck"] == true, force: step["force"] == true };
    let none = |()| Value::Null;
    Ok(match s(step, "op") {
        "enter" => json!(phase.enter_ci_phase(project, task, &options).await),
        "return" => json!(match phase.return_to_ci_phase(project, task).await {
            Returned::Ci => "ci",
            Returned::Auto => "auto",
            Returned::Person => "person",
            Returned::No => "no",
        }),
        "afterDelivery" => none(phase.after_delivery(project, task).await?),
        "bounceRed" => json!(phase.bounce_red(project, task).await?),
        "bounceWithReason" => {
            let how = match s(step, "as") {
                "scheduled" => BounceAs::Scheduled,
                "answer" => BounceAs::Answer,
                "no-outcome" => BounceAs::NoOutcome,
                _ => BounceAs::Red,
            };
            json!(phase.bounce_with_reason(project, task, s(step, "why"), how).await)
        }
        "redCommentOf" => json!(phase.red_comment_of(task).await),
        "inheritedRedOf" => json!(phase.inherited_red_of(project, &held(remote, task).await?).await),
        "landThenMeasure" => json!(phase.land_then_measure(project, task, &options).await),
        "resumeCiQueue" => json!(phase.resume_ci_queue().await?),
        "resumeAfterMeasures" => json!(phase.resume_after_measures().await),
        "watchMain" => phase.watch_main(project).await?.map_or(json!("off"), to),
        "watchMainAll" => json!(phase.watch_main_all().await),
        "sweep" => none(phase.sweep_after_land().await),
        "raise" => json!(phase.raise_stalled_path(int(step, "now")).await?),
        "mode" => json!(mode_name(phase.board_ci_mode(project).await)),
        "hasPhase" => json!(phase.board_has_ci_phase(project).await),
        "landedOnMain" => json!(phase.landed_on_main(&held(remote, task).await?).await),
        "pending" => json!([phase.pending(project), phase.pending_after(project)]),
        "idleAfter" => none(phase.idle_after(project).await),
        "hook" => {
            let q = hooks.lock().unwrap().get(rule_of(step["rule"] == "after")).cloned().ok_or("driver: no queue")?;
            hook(&*q, step).await?
        }
        other => return Err(format!("driver: unknown step {other}")),
    })
}

/// The work the phase left behind (`tokio::spawn`) ends before the next step.
async fn settled(alive: usize) {
    while Handle::current().metrics().num_alive_tasks() > alive {
        tokio::time::sleep(Duration::from_micros(300)).await;
    }
}

async fn world(a: Value, host: Arc<Host>) -> Result<Value, String> {
    let alive = Handle::current().metrics().num_alive_tasks();
    let remote = Remote::new(host.clone(), &a);
    let hooks: Hooks = Arc::default();
    let pictures = a["media"].as_str().map(|media| {
        Arc::new(CardPictures { board: remote.clone(), pictures: remote.clone(), spawn: remote.clone(), media: PathBuf::from(media) })
    });
    let (publisher, queues, kept) = (remote.clone(), remote.clone(), hooks.clone());
    let phase = CiPhase::new(CiPhaseDeps {
        db: Db::new(a["db"].as_str().map(PathBuf::from), []),
        board: remote.clone(),
        rounds: remote.clone(),
        claims: remote.clone(),
        path: remote.clone(),
        lands: remote.clone(),
        integration: remote.clone(),
        contract: Arc::new(BoardContract),
        models: remote.clone(),
        main_ci: remote.clone(),
        pictures,
        publish: Arc::new(move |frame| drop(publisher.now("publish", json!([frame])))),
        queue: Arc::new(move |hooks| {
            let rule = rule_of(hooks.landed());
            kept.lock().unwrap().insert(rule, hooks);
            Arc::new(FakeQueue { remote: queues.clone(), rule })
        }),
        collect_ms: a["collectMs"].as_u64(),
    });
    let mut last = Value::Null;
    loop {
        let step = host.ask("next", json!([last])).await?;
        if step.is_null() {
            return Ok(Value::Null);
        }
        last = got(step_of(&phase, &hooks, &remote, &step).await, |v| v);
        settled(alive).await;
    }
}

// ── the real port of main ───────────────────────────────────────────────────

/// `runGit`: `git -C cwd`, with its own deadline.
struct RealGit;

#[async_trait]
impl Git for RealGit {
    async fn run(&self, cwd: &str, args: &[&str], timeout_ms: u64, env: &[(&str, &str)]) -> GitOutput {
        let call = tokio::process::Command::new("git").arg("-C").arg(cwd).args(args).envs(env.iter().copied()).stdin(std::process::Stdio::null()).output();
        match tokio::time::timeout(Duration::from_millis(timeout_ms), call).await {
            Err(_) => GitOutput { code: 124, stdout: String::new(), stderr: "timeout".into() },
            Ok(Err(e)) => GitOutput { code: 1, stdout: String::new(), stderr: e.to_string() },
            Ok(Ok(o)) => GitOutput {
                code: o.status.code().map_or(124, i64::from),
                stdout: String::from_utf8_lossy(&o.stdout).into_owned(),
                stderr: String::from_utf8_lossy(&o.stderr).into_owned(),
            },
        }
    }
}

async fn real_main(a: &Value) -> Result<Value, String> {
    let spawn: Arc<dyn Spawn> = Arc::new(Capped { priority: Arc::new(Identity) });
    let gh = Arc::new(Gh { spawn: spawn.clone(), home: s(a, "home").to_string() });
    let port = RealMainCi::new(s(a, "cwd"), Arc::new(RealGit), gh, spawn);
    let mut out = Vec::new();
    for call in a["calls"].as_array().into_iter().flatten() {
        let text = |i: usize| call[i].as_str().unwrap_or_default();
        out.push(match text(0) {
            "recent" => to(port.recent().await?),
            "verdict" => to(port.verdict(text(1)).await?),
            "entersAt" => json!(port.enters_at(text(1), text(2)).await?),
            "quarantine" => json!(port.quarantine().await?),
            other => return Err(format!("driver: unknown call {other}")),
        });
    }
    Ok(Value::Array(out))
}

// ── the waits for a pull request ────────────────────────────────────────────

fn list_of(v: &Value) -> Vec<Value> {
    v.as_array().cloned().unwrap_or_default()
}

/// The pull requests the chats of the case name; an end is an event.
struct Named(Arc<Host>, Vec<(String, i64)>);

impl NamedPulls for Named {
    fn watched(&self) -> Vec<(String, i64)> {
        self.1.clone()
    }
    fn ended(&self, repo: &str, number: i64, state: &str) {
        self.0.event("ended", json!([repo, number, state]));
    }
}

async fn pr_waits(a: &Value, host: Arc<Host>) -> Result<Value, String> {
    let remote = Remote::new(host.clone(), a);
    let db = Db::new(Some(PathBuf::from(s(a, "db"))), [PR_WAITS_TABLE.to_string()]);
    let (clock, changed) = (host.clone(), host.clone());
    let reader: Arc<dyn PrReader> = if a["gh"] == true { Arc::new(GhPrReader { spawn: remote.clone(), cwd: "/".into() }) } else { remote.clone() };
    let waits = PrWaits::at(db, reader, remote, Arc::new(move |id| changed.event("changed", json!([id]))), Arc::new(move || clock.now.load(Ordering::Relaxed)));
    let named = a["named"].as_array().into_iter().flatten().map(|n| (s(n, "repo").to_string(), n["prNumber"].as_i64().unwrap_or(0))).collect();
    waits.name_pulls(Arc::new(Named(host.clone(), named)));
    let (mut ids, mut out): (Vec<String>, Vec<Value>) = (Vec::new(), Vec::new());
    for (i, step) in a["steps"].as_array().into_iter().flatten().enumerate() {
        host.unit("step", json!([i])).await?;
        host.now.store(int(step, "now"), Ordering::Relaxed);
        let id = step["wait"].as_u64().and_then(|n| ids.get(n as usize)).cloned().unwrap_or_else(|| "nobody".into());
        out.push(match s(step, "op") {
            "create" => {
                let input = NewPrWait {
                    session_key: s(step, "sessionKey").into(),
                    repo: s(step, "repo").into(),
                    pr_number: step["prNumber"].as_f64().unwrap_or(f64::NAN),
                    until: s(step, "until").into(),
                    expires_at: s(step, "expiresAt").into(),
                };
                match waits.create(input).await {
                    Ok(wait) => {
                        ids.push(wait.id.clone());
                        to(wait)
                    }
                    Err(e) => json!({"refused": e.to_string()}),
                }
            }
            "cancel" => json!(waits.cancel(&id).await.map_err(|e| e.to_string())?),
            "sweep" => to(waits.sweep().await.map_err(|e| e.to_string())?),
            "get" => to(waits.get(&id).await.map_err(|e| e.to_string())?),
            other => return Err(format!("driver: unknown step {other}")),
        });
    }
    Ok(Value::Array(out))
}

// ── the calls ───────────────────────────────────────────────────────────────

/// Each call has a thread and a runtime of its own: a port that is not async may
/// then wait without stopping the messages, and the tasks counted by [`settled`]
/// are the call's only.
pub(super) async fn handle(call: &str, a: &Value, host: Arc<Host>) -> Result<Value, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let (call, a) = (call.to_string(), a.clone());
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("runtime");
        let done = runtime.block_on(async move { tokio::spawn(async move { answer(&call, &a, host).await }).await });
        let _ = tx.send(done.unwrap_or_else(|e| Err(format!("panic: {e}"))));
        runtime.shutdown_background();
    });
    rx.await.map_err(|_| "driver: the call is gone".to_string())?
}

async fn answer(call: &str, a: &Value, host: Arc<Host>) -> Result<Value, String> {
    let remote = Remote::new(host.clone(), a);
    let now = int(a, "now");
    Ok(match call {
        "world" => world(a.clone(), host).await?,
        "failingTestNames" => json!(failing_test_names(s(a, "xml"))),
        "watchMainCi" => to(watch_main_ci(&*remote, &*remote, now).await?),
        "mainRedStop" => json!(main_red_stop(&*remote, now).await?),
        "describeMainRed" => {
            let (commit, verdict): (MainCiCommit, MainCiVerdict) = (parsed(&a["commit"])?, parsed(&a["verdict"])?);
            json!([describe_main_red(&commit, &verdict), main_red_title(&commit.sha), main_red_key(s(a, "project"), &commit.sha)])
        }
        "quarantineCards" => got(quarantine_cards(s(a, "project"), a["state"].as_str(), now), to),
        "quarantineAlarms" => json!(quarantine_alarms(&quarantine_entries(a["state"].as_str()), now)),
        "realMain" => real_main(a).await?,
        "collectEvidence" => json!(collect_evidence_files(Path::new(s(a, "dir")), a["limit"].as_u64().map_or(CARD_EVIDENCE_MAX_FILES, |n| n as usize)).map_err(|e| e.to_string())?),
        "relatedSpecs" => json!(related_specs(Path::new(s(a, "cwd")), &strings(&a["touched"]))),
        "pickEvidence" => {
            let specs: Vec<SpecPick> = parsed(&a["specs"])?;
            json!(pick_evidence_preview(&*remote, Path::new(""), &strings(&a["paths"]), &strings(&a["touched"]), &specs))
        }
        "fetchEvidence" | "attachEvidence" => {
            let pictures = CardPictures { board: remote.clone(), pictures: remote.clone(), spawn: remote.clone(), media: PathBuf::from(s(a, "media")) };
            if call == "fetchEvidence" {
                to(pictures.fetch(s(a, "cwd"), s(a, "sha"), Path::new(s(a, "outDir")), &strings(&a["touched"])).await.map_err(|e| e.to_string())?)
            } else {
                let at = a["at"]["sha"].as_str().zip(a["at"]["cwd"].as_str());
                pictures.attach(s(a, "taskId"), at, a["repo"].as_str()).await;
                Value::Null
            }
        }
        "judgeChecks" => {
            let h = &a["head"];
            let head = HeadChecks { check_runs: list_of(&h["checkRuns"]), statuses: list_of(&h["statuses"]), workflow_runs: list_of(&h["workflowRuns"]), required: strings(&h["required"]) };
            to(judge_checks(s(a, "rollup"), &head, |name| format!("<{name}>")))
        }
        "readHeadChecks" => got(read_head_checks(s(a, "repo"), int(a, "number"), &*remote, "/").await, |h| {
            json!({"checkRuns": h.check_runs, "statuses": h.statuses, "workflowRuns": h.workflow_runs, "required": h.required})
        }),
        "readPullRequest" => got(GhPrReader { spawn: remote, cwd: "/".into() }.read(s(a, "repo"), int(a, "number")).await, to),
        "prWaits" => pr_waits(a, host).await?,
        "outcomeOf" => json!(outcome_of(s(a, "until"), &parsed::<PrSnapshot>(&a["snapshot"])?)),
        "rerunAsk" => {
            let publisher = remote.clone();
            let publish: Publish = Arc::new(move |frame| drop(publisher.now("publish", json!([frame]))));
            let ask = CiRerunAsk { board: remote.clone(), lands: remote, github: host.clone(), store: host, publish };
            ask.ask(&parsed::<Task>(&a["task"])?).await;
            Value::Null
        }
        other => return Err(format!("driver: unknown call {other}")),
    })
}
