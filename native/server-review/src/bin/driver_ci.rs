//! Drives the `ci` group from `parity/ci.test.ts`: one JSON message per line on
//! stdin and stdout. It is not a server and it listens on nothing.
//!
//! Test to driver: `{"id":n,"call":"name","args":{..}}`, answered by
//! `{"id":n,"ok":..}` or `{"id":n,"error":".."}`. The ports are remote: a port
//! method writes `{"ask":m,"host":k,"method":"..","args":[..]}` and waits for
//! `{"answer":m,"ok":..}` or `{"answer":m,"error":".."}`; an answer may also
//! carry `stop` (the server starts stopping) and `advance` (milliseconds on the
//! fake clock). Callbacks write `{"event":"..","host":k,"args":[..]}`.

use std::collections::HashMap;
use std::future::Future;
use std::io::{BufRead, Write};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, LazyLock, Mutex};
use std::task::{Context, Poll, Wake, Waker};

use async_trait::async_trait;
use regex::Regex;
use serde_json::{json, Value};
use tokio::sync::oneshot;
use topics_server_review::api::ci::*;
use topics_server_review::ports::ci::{CheckRun, Contract, Priority, RerunRecord, RerunStore, ReviewCheck};

/// The phase, the watch of main, the pictures and the waits (`parity/ci-phase.test.ts`).
#[path = "driver_ci/phase.rs"]
mod phase;

/// The start of the fake clock, as `fakeClock` of the Bun testkit.
const EPOCH: i64 = 1_000_000;

// ── wire ────────────────────────────────────────────────────────────────────

struct Wire {
    out: mpsc::Sender<String>,
    next: AtomicU64,
    asked: Mutex<HashMap<u64, oneshot::Sender<Value>>>,
}

impl Wire {
    fn send(&self, message: Value) {
        let _ = self.out.send(message.to_string());
    }
}

/// The object the test registered for one call: the remote side of every port.
struct Host {
    id: Value,
    wire: Arc<Wire>,
    now: AtomicI64,
    stopping: AtomicBool,
    stop_at: Option<i64>,
}

impl Host {
    fn new(args: &Value, wire: Arc<Wire>) -> Arc<Self> {
        Arc::new(Self { id: args["host"].clone(), wire, now: AtomicI64::new(EPOCH), stopping: AtomicBool::new(false), stop_at: args["stopAt"].as_i64() })
    }

    async fn ask(&self, method: &str, args: Value) -> Result<Value, String> {
        let m = self.wire.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.wire.asked.lock().unwrap().insert(m, tx);
        self.wire.send(json!({"ask": m, "host": self.id, "method": method, "args": args}));
        let mut answer = rx.await.map_err(|_| "no answer".to_string())?;
        if answer["stop"] == true {
            self.stopping.store(true, Ordering::Relaxed);
        }
        if let Some(ms) = answer["advance"].as_i64() {
            self.now.fetch_add(ms, Ordering::Relaxed);
        }
        match answer["error"].as_str() {
            Some(e) => Err(e.to_string()),
            None => Ok(answer["ok"].take()),
        }
    }

    fn event(&self, name: &str, args: Value) {
        self.wire.send(json!({"event": name, "host": self.id, "args": args}));
    }

    async fn unit(&self, method: &str, args: Value) -> Result<(), String> {
        self.ask(method, args).await.map(drop)
    }

    async fn typed<T: serde::de::DeserializeOwned>(&self, method: &str, args: Value) -> Result<T, String> {
        serde_json::from_value(self.ask(method, args).await?).map_err(|e| format!("driver: bad answer of {method}: {e}"))
    }

    async fn listed<T: for<'a> From<&'a Value>>(&self, method: &str, args: Value) -> Result<Vec<T>, String> {
        Ok(self.ask(method, args).await?.as_array().map(|a| a.iter().map(T::from).collect()).unwrap_or_default())
    }
}

#[async_trait]
impl Clock for Host {
    fn now(&self) -> i64 {
        self.now.load(Ordering::Relaxed)
    }
    async fn sleep(&self, ms: i64) {
        self.now.fetch_add(ms, Ordering::Relaxed);
    }
}

#[async_trait]
impl GithubPort for Host {
    async fn own_commits(&self, cwd: &str, sha: &str, base: &str) -> Result<i64, String> {
        self.typed("ownCommits", json!([cwd, sha, base])).await
    }
    async fn branch(&self, cwd: &str) -> Result<String, String> {
        self.typed("branch", json!([cwd])).await
    }
    async fn repo(&self, cwd: &str) -> Result<String, String> {
        self.typed("repo", json!([cwd])).await
    }
    async fn push(&self, cwd: &str, sha: &str, branch: &str, lease: Option<&str>) -> Result<Pushed, String> {
        let got = self.ask("push", json!([cwd, sha, branch, lease])).await?;
        Ok(if got == "non-fast-forward" { Pushed::NonFastForward } else { Pushed::Done })
    }
    async fn remote_head(&self, cwd: &str, branch: &str) -> Result<Option<String>, String> {
        self.typed("remoteHead", json!([cwd, branch])).await
    }
    async fn in_reflog(&self, cwd: &str, branch: &str, sha: &str) -> Result<bool, String> {
        self.typed("inReflog", json!([cwd, branch, sha])).await
    }
    async fn contains(&self, cwd: &str, sha: &str, of: &str) -> Result<bool, String> {
        self.typed("contains", json!([cwd, sha, of])).await
    }
    async fn open_pull_request(&self, cwd: &str, repo: &str, branch: &str) -> Result<Option<PullRequestRef>, String> {
        self.typed("openPullRequest", json!([cwd, repo, branch])).await
    }
    async fn draft_pull_request(&self, cwd: &str, repo: &str, branch: &str, title: &str, body: &str) -> Result<PullRequestRef, String> {
        self.typed("draftPullRequest", json!([cwd, repo, branch, title, body])).await
    }
    async fn close_pull_request(&self, cwd: &str, repo: &str, pr: i64, comment: &str) -> Result<(), String> {
        self.unit("closePullRequest", json!([cwd, repo, pr, comment])).await
    }
    async fn carry_screenshot_label(&self, cwd: &str, repo: &str, tag: &str, pr: i64) -> Result<bool, String> {
        Ok(self.ask("carryScreenshotLabel", json!([cwd, repo, tag, pr])).await? == "carried")
    }
    async fn set_pull_request_title(&self, cwd: &str, repo: &str, pr: i64, title: &str) -> Result<(), String> {
        self.unit("setPullRequestTitle", json!([cwd, repo, pr, title])).await
    }
    async fn mark_ready(&self, cwd: &str, repo: &str, pr: i64) -> Result<(), String> {
        self.unit("markReady", json!([cwd, repo, pr])).await
    }
    async fn enable_auto_merge(&self, cwd: &str, repo: &str, pr: i64, subject: &str, queue: bool) -> Result<(), String> {
        self.unit("enableAutoMerge", json!([cwd, repo, pr, subject, {"queue": queue}])).await
    }
    async fn disable_auto_merge(&self, cwd: &str, repo: &str, pr: i64) -> Result<(), String> {
        self.unit("disableAutoMerge", json!([cwd, repo, pr])).await
    }
    async fn pull_request_state(&self, cwd: &str, repo: &str, pr: i64) -> Result<PullRequestState, String> {
        let got = self.ask("pullRequestState", json!([cwd, repo, pr])).await?;
        Ok(PullRequestState {
            is_draft: got["isDraft"] == true,
            merged: got["merged"] == true,
            merge_commit: got["mergeCommit"].as_str().map(str::to_string),
            checks_pending: got["checksPending"] == true,
            checks_green: got["checksGreen"] == true,
        })
    }
    async fn delete_remote_branch(&self, cwd: &str, branch: &str) -> Result<bool, String> {
        Ok(self.ask("deleteRemoteBranch", json!([cwd, branch])).await? == "deleted")
    }
    async fn runs(&self, repo: &str, sha: &str) -> Result<Vec<GithubRun>, String> {
        self.listed("runs", json!([repo, sha])).await
    }
    async fn jobs(&self, repo: &str, run_id: i64) -> Result<Vec<GithubJob>, String> {
        self.listed("jobs", json!([repo, run_id])).await
    }
    async fn merge_state(&self, repo: &str, pr: i64) -> Result<String, String> {
        self.typed("mergeState", json!([repo, pr])).await
    }
    async fn rerun(&self, repo: &str, run_id: i64) -> Result<(), String> {
        self.unit("rerun", json!([repo, run_id])).await
    }
    async fn open_pull_requests(&self, cwd: &str, repo: &str) -> Result<Vec<OpenPullRequest>, String> {
        self.typed("openPullRequests", json!([cwd, repo])).await
    }
    async fn branch_runs(&self, repo: &str, branch: &str) -> Result<Vec<GithubRun>, String> {
        self.listed("branchRuns", json!([repo, branch])).await
    }
    async fn cancel_runs(&self, repo: &str, run_ids: &[i64]) -> Vec<Result<(), String>> {
        match self.ask("cancelRuns", json!([repo, run_ids])).await {
            Ok(got) => got
                .as_array()
                .map(|a| a.iter().map(|g| if g["ok"] == true { Ok(()) } else { Err(g["error"].as_str().unwrap_or_default().to_string()) }).collect())
                .unwrap_or_default(),
            Err(e) => vec![Err(e)],
        }
    }
    async fn failed_log(&self, repo: &str, job_id: i64) -> Result<String, String> {
        self.typed("failedLog", json!([repo, job_id])).await
    }
}

#[async_trait]
impl RerunStore for Host {
    async fn get(&self, task_id: &str) -> Option<RerunRecord> {
        serde_json::from_value(self.ask("storeGet", json!([task_id])).await.ok()?).ok()
    }
    async fn set(&self, task_id: &str, record: RerunRecord) {
        let _ = self.ask("storeSet", json!([task_id, record])).await;
    }
}

// ── the contract and the priority ───────────────────────────────────────────

/// `shared/board-contract.ts`, the three functions of the CI evidence checks.
struct Board;

static WORKFLOW_JOB: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([^/\s]+\.ya?ml)/(.+)$").expect("static pattern"));

fn after_prefix(cmd: &str) -> Option<&str> {
    cmd.trim().strip_prefix("github-ci:")
}

impl Contract for Board {
    fn is_ci_check(&self, cmd: &str) -> bool {
        after_prefix(cmd).is_some()
    }
    fn job_name(&self, cmd: &str) -> Option<String> {
        let rest = after_prefix(cmd)?;
        Some(WORKFLOW_JOB.captures(rest).map_or(rest, |m| m.get(2).map_or(rest, |g| g.as_str())).to_string())
    }
    fn workflow(&self, cmd: &str) -> Option<String> {
        WORKFLOW_JOB.captures(after_prefix(cmd)?).map(|m| m[1].to_string())
    }
}

/// The fake scripts see the same arguments with or without `nice`.
struct Identity;

impl Priority for Identity {
    fn low(&self, argv: &[String]) -> Vec<String> {
        argv.to_vec()
    }
}

// ── arguments ───────────────────────────────────────────────────────────────

fn s<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_default()
}

fn int(v: &Value, key: &str) -> i64 {
    v[key].as_f64().unwrap_or_default() as i64
}

fn list<T: for<'a> From<&'a Value>>(v: &Value) -> Vec<T> {
    v.as_array().map(|a| a.iter().map(T::from).collect()).unwrap_or_default()
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().map(|a| a.iter().map(|x| x.as_str().unwrap_or_default().to_string()).collect()).unwrap_or_default()
}

fn parsed<T: serde::de::DeserializeOwned>(v: &Value) -> Result<T, String> {
    serde_json::from_value(v.clone()).map_err(|e| format!("driver: {e}"))
}

fn jobs_of_run(v: &Value) -> JobsOfRun {
    v.as_array().into_iter().flatten().map(|pair| (pair[0].as_i64().unwrap_or_default(), list(&pair[1]))).collect()
}

fn run_of(v: &Value) -> Option<GithubRun> {
    (!v.is_null()).then(|| GithubRun::from(v))
}

fn evidence(v: &Value) -> Result<CiEvidence, String> {
    let run = run_of(&v["run"]);
    let need = || run.clone().ok_or_else(|| "driver: outcome without run".to_string());
    let reason = s(v, "reason").to_string();
    Ok(match s(v, "kind") {
        "pending" => CiEvidence::Pending { run },
        "notMeasured" => CiEvidence::NotMeasured { run, reason },
        "deferred" => CiEvidence::Deferred { run: need()?, reason },
        "pass" => CiEvidence::Pass { run: need()?, jobs: list(&v["jobs"]) },
        "fail" => CiEvidence::Fail { run: need()?, jobs: list(&v["jobs"]), failed: list(&v["failed"]), red_elsewhere: v["redElsewhere"].as_str().map(str::to_string) },
        other => return Err(format!("driver: unknown outcome {other}")),
    })
}

fn got<T>(result: Result<T, String>, value: impl FnOnce(T) -> Value) -> Value {
    match result {
        Ok(v) => json!({"ok": true, "value": value(v)}),
        Err(e) => json!({"ok": false, "error": e}),
    }
}

fn to<T: serde::Serialize>(value: T) -> Value {
    serde_json::to_value(value).unwrap_or(Value::Null)
}

// ── pure functions ──────────────────────────────────────────────────────────

fn pure(call: &str, a: &Value) -> Option<Result<Value, String>> {
    let sha = s(a, "sha");
    let runs = || list::<GithubRun>(&a["runs"]);
    let jobs = || list::<GithubJob>(&a["jobs"]);
    Some(Ok(match call {
        "latestCiRun" => to(latest_ci_run(sha, &runs(), a["workflow"].as_str())),
        "runAttempt" => json!(run_attempt(&GithubRun::from(&a["run"]))),
        "readE2e" => to(read_e2e_evidence(sha, &runs(), &jobs())),
        "readUnit" => to(read_unit_evidence(sha, &runs(), &jobs())),
        "readGates" => to(read_gates_evidence(sha, &runs(), &jobs())),
        "readGenericJob" => to(read_job_evidence(s(a, "jobName"), sha, &runs(), &jobs(), a["workflow"].as_str(), &jobs_of_run(&a["jobsOfRun"]))),
        "readVisual" => to(read_visual_evidence(sha, &runs(), &jobs_of_run(&a["jobsOfRun"]))),
        "readCiEvidence" => match parsed::<ReviewCheck>(&a["check"]) {
            Ok(check) => to(read_ci_evidence(&Board, &check, sha, &runs(), &jobs(), &jobs_of_run(&a["jobsOfRun"]))),
            Err(e) => return Some(Err(e)),
        },
        "runRedElsewhere" => to(run_red_elsewhere(run_of(&a["run"]).as_ref(), &jobs())),
        "ciCheckRun" => {
            let (check, outcome) = match (parsed::<ReviewCheck>(&a["check"]), evidence(&a["outcome"])) {
                (Ok(c), Ok(o)) => (c, o),
                (Err(e), _) | (_, Err(e)) => return Some(Err(e)),
            };
            let ctx = RowContext { repo: a["repo"].as_str(), pr_url: a["prUrl"].as_str(), ms: int(a, "ms") };
            to(ci_check_run(&Board, &check, &outcome, &ctx, &strings(&a["failRows"])))
        }
        "ciNotMeasured" | "ciSkipped" => {
            let check = match parsed::<ReviewCheck>(&a["check"]) {
                Ok(c) => c,
                Err(e) => return Some(Err(e)),
            };
            if call == "ciSkipped" {
                to(ci_skipped(&check, s(a, "reason")))
            } else {
                let ctx = RowContext { repo: a["repo"].as_str(), pr_url: a["prUrl"].as_str(), ms: int(a, "ms") };
                to(ci_not_measured(&check, s(a, "reason"), &ctx, run_of(&a["run"]).as_ref(), a["transient"] == true))
            }
        }
        "ciRemeasurable" => match parsed::<Vec<CheckRun>>(&a["rows"]) {
            Ok(rows) => json!(ci_remeasurable(&rows)),
            Err(e) => return Some(Err(e)),
        },
        "ciRowOfThisHead" => match (parsed::<CheckRun>(&a["row"]), parsed::<ReviewCheck>(&a["check"])) {
            (Ok(row), Ok(check)) => to(ci_row_of_this_head(row, &check, a["commit"].as_str())),
            (Err(e), _) | (_, Err(e)) => return Some(Err(e)),
        },
        "failLogExcerpt" => json!(fail_log_excerpt(s(a, "log"))),
        "isBoardFault" => json!(is_board_fault(s(a, "error"))),
        "pushRejected" => json!(pushed_non_fast_forward(s(a, "out"))),
        "splitIncluded" => to(split_included(s(a, "out"))),
        "slimBody" => json!(slim_body(s(a, "body"))),
        "judgeRollup" => to(judge_rollup(a["rollup"].as_array().map(Vec::as_slice).unwrap_or_default())),
        "repoFromRemote" => json!(repo_from_remote(s(a, "url"))),
        "otherHoldsLabel" => json!(other_holds_screenshot_label(a["prs"].as_array().map(Vec::as_slice).unwrap_or_default(), int(a, "pr"))),
        "isGithubCall" => json!(is_github_call(&strings(&a["argv"]))),
        "githubLane" => json!(if github_lane(&strings(&a["argv"])) == Lane::Bulk { "bulk" } else { "high" }),
        "githubGateConfig" => {
            let c = GateConfig::from_env(|name| a["env"][name].as_str().map(str::to_string));
            json!({"rate": c.rate, "burst": c.burst, "maxQueue": c.max_queue, "bulkRemote": c.bulk_remote, "bulkMin": c.bulk_min})
        }
        "parsePrefix" => json!(parse_prefix(a["raw"].as_str())),
        "bulkScript" => {
            let calls: Vec<Vec<String>> = a["calls"].as_array().into_iter().flatten().map(strings).collect();
            json!(bulk_script(&calls, a["rate"].as_f64().unwrap_or(1.0)))
        }
        "parseBulkOutput" => json!(parse_bulk_output(s(a, "out"), int(a, "count") as usize)),
        "shellQuote" => json!(shell_quote(s(a, "text"))),
        _ => return None,
    }))
}

// ── the rate gate ───────────────────────────────────────────────────────────

type Timer = (i64, Box<dyn FnOnce() + Send>);

#[derive(Default)]
struct FakeTime {
    now: AtomicI64,
    timers: Mutex<Vec<Timer>>,
    asked: Mutex<Vec<u64>>,
}

impl GateClock for FakeTime {
    fn now(&self) -> i64 {
        self.now.load(Ordering::Relaxed)
    }
    fn later(&self, call: Box<dyn FnOnce() + Send>, ms: u64) {
        self.asked.lock().unwrap().push(ms);
        self.timers.lock().unwrap().push((self.now() + ms as i64, call));
    }
}

/// Records the order the gate wakes the callers in.
struct Turn {
    index: usize,
    order: Arc<Mutex<Vec<usize>>>,
}

impl Wake for Turn {
    fn wake(self: Arc<Self>) {
        self.order.lock().unwrap().push(self.index);
    }
}

type Waiting<'a> = Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>>;

/// `ops`: `{acquire: lane, name}` or `{advance: ms}`. Every caller is polled by
/// hand, so the order is the gate's and not the scheduler's.
fn gate(a: &Value) -> Value {
    let time = Arc::new(FakeTime::default());
    time.now.store(EPOCH, Ordering::Relaxed);
    let num = |k: &str| a[k].as_f64().unwrap_or(f64::NAN);
    let gate = RateGate::with_clock(num("rate"), num("burst"), a["maxQueue"].as_u64().map(|n| n as usize), time.clone());
    let order = Arc::new(Mutex::new(Vec::new()));
    let mut waiting: Vec<(Value, Option<Waiting>)> = Vec::new();
    let mut log = Vec::new();
    let mut queued = Vec::new();
    let settle = |waiting: &mut Vec<(Value, Option<Waiting>)>, log: &mut Vec<Value>| {
        let woken: Vec<usize> = std::mem::take(&mut *order.lock().unwrap());
        for i in woken {
            if let Some(mut future) = waiting[i].1.take() {
                let waker = Waker::from(Arc::new(Turn { index: i, order: order.clone() }));
                match future.as_mut().poll(&mut Context::from_waker(&waker)) {
                    Poll::Ready(_) => log.push(json!({"name": waiting[i].0, "at": time.now()})),
                    Poll::Pending => waiting[i].1 = Some(future),
                }
            }
        }
    };
    for op in a["ops"].as_array().into_iter().flatten() {
        if let Some(lane) = op["acquire"].as_str() {
            let lane = if lane == "bulk" { Lane::Bulk } else { Lane::High };
            let index = waiting.len();
            let waker = Waker::from(Arc::new(Turn { index, order: order.clone() }));
            let gate = gate.clone();
            let mut future: Waiting = Box::pin(async move { gate.acquire(lane).await });
            let first = future.as_mut().poll(&mut Context::from_waker(&waker));
            waiting.push((op["name"].clone(), None));
            // Whoever this arrival let through left before it.
            settle(&mut waiting, &mut log);
            match first {
                Poll::Ready(Ok(())) => log.push(json!({"name": op["name"], "at": time.now()})),
                Poll::Ready(Err(e)) => log.push(json!({"name": op["name"], "at": time.now(), "error": e})),
                Poll::Pending => waiting[index].1 = Some(future),
            }
        } else {
            let end = time.now() + op["advance"].as_i64().unwrap_or_default();
            loop {
                let next = {
                    let mut timers = time.timers.lock().unwrap();
                    let due = timers.iter().enumerate().filter(|(_, t)| t.0 <= end).min_by_key(|(_, t)| t.0).map(|(i, _)| i);
                    due.map(|i| timers.remove(i))
                };
                let Some((at, call)) = next else { break };
                time.now.store(at, Ordering::Relaxed);
                call();
                settle(&mut waiting, &mut log);
            }
            time.now.store(end, Ordering::Relaxed);
        }
        queued.push(gate.queued());
    }
    let asked = time.asked.lock().unwrap().clone();
    json!({"log": log, "queued": queued, "timers": asked, "rate": gate.rate(), "burst": gate.burst()})
}

// ── the real port ───────────────────────────────────────────────────────────

async fn real(a: &Value) -> Result<Value, String> {
    let gh = Gh { spawn: Arc::new(Capped { priority: Arc::new(Identity) }), home: s(a, "home").to_string() };
    let p = &a["args"];
    let text = |i: usize| p[i].as_str().unwrap_or_default();
    let num = |i: usize| p[i].as_i64().unwrap_or_default();
    let done = |word: &'static str| move |()| json!(word);
    Ok(match s(a, "method") {
        "ownCommits" => got(gh.own_commits(text(0), text(1), text(2)).await, |v| json!(v)),
        "branch" => got(gh.branch(text(0)).await, |v| json!(v)),
        "repo" => got(gh.repo(text(0)).await, |v| json!(v)),
        "push" => got(gh.push(text(0), text(1), text(2), p[3].as_str()).await, to),
        "remoteHead" => got(gh.remote_head(text(0), text(1)).await, to),
        "inReflog" => got(gh.in_reflog(text(0), text(1), text(2)).await, |v| json!(v)),
        "contains" => got(gh.contains(text(0), text(1), text(2)).await, |v| json!(v)),
        "openPullRequest" => got(gh.open_pull_request(text(0), text(1), text(2)).await, to),
        "draftPullRequest" => got(gh.draft_pull_request(text(0), text(1), text(2), text(3), text(4)).await, to),
        "closePullRequest" => got(gh.close_pull_request(text(0), text(1), num(2), text(3)).await, done("closed")),
        "carryScreenshotLabel" => got(gh.carry_screenshot_label(text(0), text(1), text(2), num(3)).await, |v| json!(if v { "carried" } else { "none" })),
        "setPullRequestTitle" => got(gh.set_pull_request_title(text(0), text(1), num(2), text(3)).await, done("titled")),
        "markReady" => got(gh.mark_ready(text(0), text(1), num(2)).await, done("ready")),
        "enableAutoMerge" => got(gh.enable_auto_merge(text(0), text(1), num(2), text(3), p[4]["queue"] == true).await, done("enabled")),
        "disableAutoMerge" => got(gh.disable_auto_merge(text(0), text(1), num(2)).await, done("disabled")),
        "pullRequestState" => got(gh.pull_request_state(text(0), text(1), num(2)).await, to),
        "deleteRemoteBranch" => got(gh.delete_remote_branch(text(0), text(1)).await, |v| json!(if v { "deleted" } else { "absent" })),
        "runs" => got(gh.runs(text(0), text(1)).await, to),
        "jobs" => got(gh.jobs(text(0), num(1)).await, to),
        "mergeState" => got(gh.merge_state(text(0), num(1)).await, |v| json!(v)),
        "rerun" => got(gh.rerun(text(0), num(1)).await, |()| Value::Null),
        "openPullRequests" => got(gh.open_pull_requests(text(0), text(1)).await, to),
        "branchRuns" => got(gh.branch_runs(text(0), text(1)).await, to),
        "cancelRuns" => {
            let ids: Vec<i64> = p[1].as_array().into_iter().flatten().filter_map(Value::as_i64).collect();
            Value::Array(gh.cancel_runs(text(0), &ids).await.into_iter().map(|r| got(r, |()| Value::Null)).collect())
        }
        "failedLog" => got(gh.failed_log(text(0), num(1)).await, |v| json!(v)),
        "readPrChecksNow" => to(read_pr_checks_now(text(0), text(1), &*gh.spawn).await),
        "commitCiGreen" => json!(commit_ci_green(&*gh.spawn, text(0), text(1)).await),
        other => return Err(format!("driver: unknown method {other}")),
    })
}

// ── calls that go through the ports ─────────────────────────────────────────

fn draft_json(d: DraftCleanup) -> Value {
    to(d)
}

async fn answer(call: &str, a: Value, wire: Arc<Wire>) -> Result<Value, String> {
    if let Some(answered) = pure(call, &a) {
        return answered;
    }
    let host = Host::new(&a, wire);
    let port: &Host = &host;
    let round = || Round { cwd: s(&a, "cwd"), repo: s(&a, "repo"), task_id: s(&a, "taskId"), branch: s(&a, "branch"), base_branch: s(&a, "baseBranch") };
    Ok(match call {
        "gate" => gate(&a),
        "port" => real(&a).await?,
        "spawn" => {
            let capped = Capped { priority: Arc::new(Identity) };
            to(capped.run(&strings(&a["argv"]), s(&a, "cwd"), a["capMs"].as_u64().unwrap_or(CALL_TIMEOUT_MS)).await)
        }
        "awaitCiEvidence" => {
            let h = host.clone();
            let mut deps = AwaitCi::new(host.clone(), Arc::new(Board), Arc::new(move || h.stopping.load(Ordering::Relaxed) || h.stop_at.is_some_and(|at| h.now.load(Ordering::Relaxed) >= at)));
            deps.clock = host.clone();
            let o = &a["opts"];
            deps.poll_ms = o["pollMs"].as_i64().unwrap_or(deps.poll_ms);
            deps.deadline_ms = o["deadlineMs"].as_i64().unwrap_or(deps.deadline_ms);
            deps.no_run_grace_ms = o["noRunGraceMs"].as_i64().unwrap_or(deps.no_run_grace_ms);
            deps.api_errors_max = o["apiErrorsMax"].as_u64().map_or(deps.api_errors_max, |n| n as u32);
            let h = host.clone();
            deps.on_wait = Some(Arc::new(move |links| h.event("onCiWait", json!([links]))));
            let h = host.clone();
            let i = &a["input"];
            let input = CiInput {
                cwd: s(i, "cwd").into(),
                sha: s(i, "sha").into(),
                task_id: s(i, "taskId").into(),
                checks: parsed(&i["checks"])?,
                branch: i["branch"].as_str().map(str::to_string),
                on_fault: Some(Arc::new(move |step, error| h.event("onFault", json!([step.name(), error])))),
            };
            match await_ci_evidence(&input, &deps).await {
                Ok(rows) => json!({"rows": rows, "now": host.now.load(Ordering::Relaxed)}),
                Err(_) => json!({"interrupted": true, "now": host.now.load(Ordering::Relaxed)}),
            }
        }
        "closeCiDraft" => draft_json(close_ci_draft(port, s(&a, "cwd"), s(&a, "branch"), s(&a, "reason"), a["closePr"] == true).await),
        "supersedePreviousDelivery" => to(supersede_previous_delivery(port, round(), s(&a, "sha"), &parsed::<PullRequestRef>(&a["pr"])?).await),
        "closeOtherRounds" => to(close_other_rounds(port, round(), a["keep"].as_i64(), s(&a, "comment")).await),
        "supersedeEarlierRounds" => to(supersede_earlier_rounds(port, s(&a, "cwd"), s(&a, "taskId"), s(&a, "baseBranch")).await),
        "reusablePullRequest" => got(reusable_pull_request(port, s(&a, "cwd"), s(&a, "repo"), s(&a, "taskId"), s(&a, "sha")).await, to),
        "rerunZeroJobRuns" => to(rerun_zero_job_runs(port, port, s(&a, "taskId"), s(&a, "repo"), s(&a, "commit"), a["anyWorkflow"] == true, int(&a, "now")).await),
        other => phase::handle(other, &a, host).await?,
    })
}

fn main() {
    let (out, lines) = mpsc::channel::<String>();
    let writer = std::thread::spawn(move || {
        let mut stdout = std::io::stdout().lock();
        for line in lines {
            if writeln!(stdout, "{line}").and_then(|()| stdout.flush()).is_err() {
                break;
            }
        }
    });
    let wire = Arc::new(Wire { out, next: AtomicU64::new(1), asked: Mutex::new(HashMap::new()) });
    // The crate does not enable `rt-multi-thread` outside its tests: one worker
    // thread, every call still in its own task. A current-thread runtime only
    // runs tasks inside `block_on`, so stdin is read on a thread of its own.
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("runtime");
    let (input, mut incoming) = tokio::sync::mpsc::unbounded_channel::<String>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if input.send(line).is_err() {
                break;
            }
        }
    });
    runtime.block_on(async move {
    while let Some(line) = incoming.recv().await {
        let message: Value = match serde_json::from_str(&line) {
            Ok(m) => m,
            Err(e) => {
                eprintln!("driver: {e}");
                continue;
            }
        };
        if let Some(m) = message["answer"].as_u64() {
            if let Some(waiting) = wire.asked.lock().unwrap().remove(&m) {
                let _ = waiting.send(message);
            }
            continue;
        }
        let wire = wire.clone();
        tokio::spawn(async move {
            let id = message["id"].clone();
            let call = s(&message, "call").to_string();
            let inner = tokio::spawn({
                let wire = wire.clone();
                let args = message["args"].clone();
                async move { answer(&call, args, wire).await }
            });
            wire.send(match inner.await {
                Ok(Ok(value)) => json!({"id": id, "ok": value}),
                Ok(Err(error)) => json!({"id": id, "error": error}),
                Err(e) => json!({"id": id, "error": format!("panic: {e}")}),
            });
        });
    }
    });
    runtime.shutdown_background();
    drop(writer);
}
