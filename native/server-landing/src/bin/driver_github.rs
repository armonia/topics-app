//! Runs the GitHub modules on inputs read from standard input, one JSON per
//! line, for `parity/github.test.ts`. Not a server: every port is a script.

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use topics_server_landing::api::{LandingPhase, LandingTicket};
use topics_server_landing::github::approval_merge_group::{failed_tests_of, read_approval_ci};
use topics_server_landing::github::approval_merge_group_gate::{ApprovalCiGate, ApprovalCiVerdict};
use topics_server_landing::github::approve_delivery_guard::{
    approve_delivery_guard, earlier_branches_of, gh_pulls_of_branch, BranchPull, DeliveryFacts,
    DeliveryProbes, GitProbes, PriorWorkQuery,
};
use topics_server_landing::github::land_gate::{
    gate_then_load_before_land, pass_queue_gate, QueueGate, Refusal,
};
use topics_server_landing::github::land_merge_queue::{fresh_queue_mode, github_merge_queue_mode};
use topics_server_landing::github::land_stall::{
    bar_not_queued_why, clock, land_hand_to_person, LandStall,
};
use topics_server_landing::github::land_via_pull_request::{
    land_via_pull_request, requeue_note, GitMain, LandInput, LandPorts, MainCheckout, OriginMain,
    Pace,
};
use topics_server_landing::github::landing_last_look::last_look;
use topics_server_landing::github::merge_group_verdict::{
    classify_merge_group, group_red_report, log_tail, GroupVerdict, MERGE_GROUP_RED_INSTRUCTION,
};
use topics_server_landing::github::merge_queue::{
    gh_merge_queue_query, MergeQueue, QUEUE_UNKNOWN_REASON,
};
use topics_server_landing::github::merge_queue_ejection::{
    classify_ejection, decide_ejection, failed_test_files, is_setup_step, EjectionRetry,
    EnqueueRefusal, GhEjection,
};
use topics_server_landing::github::merge_queue_graphql::{GithubQueue, QueuePort};
use topics_server_landing::github::node_delivery_meter::{
    BeforeReview, CheckoutAt, MeterLimits, MeterPorts, MeteredCard, NodeDeliveryCheckout,
    NodeDeliveryMeter,
};
use topics_server_landing::github::node_delivery_proof::{
    Abort, NodeProver, ProofLimits, ProofPorts, ProofRequest, WorktreeLending,
};
use topics_server_landing::github::person_ok_land::PersonOkLand;
use topics_server_landing::github::same_red_redelivery::{
    cited_files, fail_lines_of, same_red_gate, same_red_refusal, CheckRow, CommitFiles,
};
use topics_server_landing::github::wait_after_failed_land::{
    is_merge_wait_after_failed_land, MERGE_WAIT_REFUSED,
};
use topics_server_landing::ports::*;
use topics_server_landing::testing::LocalRunner;

fn read<T: DeserializeOwned>(from: &Value, field: &str) -> T {
    serde_json::from_value(from.get(field).cloned().unwrap_or(Value::Null))
        .unwrap_or_else(|e| panic!("{field}: {e}"))
}

fn write<T: serde::Serialize>(value: T) -> Value {
    serde_json::to_value(value).expect("a value of this crate")
}

fn got<T: serde::Serialize>(answer: Got<T>) -> Value {
    match answer {
        Ok(value) => json!({ "ok": true, "value": value }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

/// Answers by name, each list used in order and its last one for ever; every call is written down.
struct Script {
    answers: Value,
    used: Mutex<HashMap<String, usize>>,
    calls: Mutex<Vec<Value>>,
}

impl Script {
    fn new(answers: Value) -> Arc<Self> {
        Arc::new(Self {
            answers,
            used: Mutex::default(),
            calls: Mutex::default(),
        })
    }
    fn say(&self, call: Value) {
        self.calls.lock().unwrap().push(call);
    }
    fn calls(&self) -> Value {
        Value::Array(self.calls.lock().unwrap().clone())
    }
    fn next(&self, name: &str) -> Value {
        let list = self
            .answers
            .get(name)
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut used = self.used.lock().unwrap();
        let at = used.entry(name.into()).or_insert(0);
        let answer = list
            .get((*at).min(list.len().saturating_sub(1)))
            .cloned()
            .unwrap_or(Value::Null);
        *at += 1;
        answer
    }
    fn got<T: DeserializeOwned>(&self, name: &str, call: Value) -> Got<T> {
        self.say(call);
        let answer = self.next(name);
        match answer.get("error").and_then(Value::as_str) {
            Some(error) => Err(error.into()),
            None => Ok(read(&answer, "value")),
        }
    }
    fn done(&self, name: &str, call: Value) -> Got<()> {
        self.got::<Value>(name, call).map(|_| ())
    }
}

/// `argv` joined by a space, to what it prints.
impl Runner for Script {
    fn run(&self, command: &Command<'_>) -> Output {
        let line = command.argv.join(" ");
        self.say(json!(line));
        match self.answers.get(&line) {
            Some(a) => Output {
                code: read(a, "code"),
                stdout: read(a, "out"),
                stderr: read(a, "err"),
            },
            None => Output {
                code: 1,
                stdout: String::new(),
                stderr: "HTTP 404".into(),
            },
        }
    }
}

impl GithubPulls for Script {
    fn repo(&self, _: &str) -> Got<String> {
        self.got("repo", json!(["repo"]))
    }
    fn push(&self, _: &str, sha: &str, branch: &str, lease: Option<&str>) -> Got<Pushed> {
        self.got::<String>("push", json!(["push", sha, branch, lease]))
            .map(|p| {
                if p == "pushed" {
                    Pushed::Pushed
                } else {
                    Pushed::NonFastForward
                }
            })
    }
    fn remote_head(&self, _: &str, branch: &str) -> Got<Option<String>> {
        self.got("remoteHead", json!(["remoteHead", branch]))
    }
    fn contains(&self, _: &str, sha: &str, of: &str) -> Got<bool> {
        self.got("contains", json!(["contains", sha, of]))
    }
    fn open_pull_request(&self, _: &str, _: &str, branch: &str) -> Got<Option<OpenPull>> {
        self.got("openPullRequest", json!(["openPullRequest", branch]))
    }
    fn draft_pull_request(
        &self,
        _: &str,
        _: &str,
        branch: &str,
        title: &str,
        body: &str,
    ) -> Got<u64> {
        self.got(
            "draftPullRequest",
            json!(["draftPullRequest", branch, title, body]),
        )
    }
    fn mark_ready(&self, _: &str, _: &str, pr: u64) -> Got<()> {
        self.done("markReady", json!(["markReady", pr]))
    }
    fn enable_auto_merge(&self, _: &str, _: &str, pr: u64, subject: &str, queue: bool) -> Got<()> {
        self.done(
            "enableAutoMerge",
            json!(["enableAutoMerge", pr, subject, queue]),
        )
    }
    fn disable_auto_merge(&self, _: &str, _: &str, pr: u64) -> Got<()> {
        self.done("disableAutoMerge", json!(["disableAutoMerge", pr]))
    }
    fn pull_request_state(&self, _: &str, _: &str, pr: u64) -> Got<PullStatus> {
        self.got("pullRequestState", json!(["pullRequestState", pr]))
    }
}

impl QueuePort for Script {
    fn mode(&self, _: &str, _: &str) -> QueueMode {
        read(&self.answers, "mode")
    }
    fn queue_state(&self, _: &str, _: &str, branch: &str) -> Got<Option<QueuedPullRequest>> {
        self.got("queueState", json!(["queueState", branch]))
    }
    fn requeue_state(&self, _: &str, _: &str, pr: u64) -> Got<RequeueFacts> {
        self.got("requeueState", json!(["requeueState", pr]))
    }
    fn enqueue(&self, _: &str, id: &str, head: &str) -> Got<()> {
        self.done(
            "enqueuePullRequest",
            json!(["enqueuePullRequest", id, head]),
        )
    }
    fn merge_group_run(&self, _: &str, _: &str, pr: u64) -> Got<Option<MergeGroupRun>> {
        self.got("mergeGroupRun", json!(["mergeGroupRun", pr]))
    }
    fn job_log_tail(&self, _: &str, _: &str, job: u64) -> Got<String> {
        self.got("jobLogTail", json!(["jobLogTail", job]))
    }
}

impl MainCheckout for Script {
    fn origin_main(&self, _: &str) -> Got<OriginMain> {
        let answer: Value = self.got("mainIsBehindOrigin", json!(["mainIsBehindOrigin"]))?;
        Ok(OriginMain {
            behind: read(&answer, "behind"),
            tip: read(&answer, "originMain"),
        })
    }
    fn fetch_merged(&self, _: &str, pr: u64) -> Got<()> {
        self.done("fetchMerged", json!(["fetchMerged", pr]))
    }
    fn fast_forward(&self, _: &str, commit: &str) -> Got<()> {
        self.done("fastForwardMain", json!(["fastForwardMain", commit]))
    }
    fn first_parent(&self, _: &str, commit: &str) -> Option<String> {
        self.say(json!(["firstParent", commit]));
        read(&json!({ "v": self.next("firstParent") }), "v")
    }
}

struct FakePace(Mutex<i64>);

impl Pace for FakePace {
    fn now_ms(&self) -> i64 {
        *self.0.lock().unwrap()
    }
    fn sleep(&self, time: Duration) {
        *self.0.lock().unwrap() += time.as_millis() as i64;
    }
}

struct Names;

impl GitNames for Names {
    fn is_plain_branch_name(&self, name: &str) -> bool {
        let first = name
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_alphanumeric() || b"._".contains(&b));
        let plain = name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b));
        first
            && plain
            && name.len() <= 200
            && !name.contains("..")
            && !name.ends_with('/')
            && !name.ends_with(".lock")
    }
    fn repo_from_remote(&self, url: &str) -> Option<String> {
        Some(
            url.trim()
                .strip_prefix("https://github.com/")?
                .trim_end_matches(".git")
                .to_string(),
        )
    }
}

/// `world.card`, or `world.cards[id]`; notes and frames go in the calls.
impl Cards for Script {
    fn card(&self, task_id: &str, _: Option<&str>) -> Option<Card> {
        self.answers
            .get("cards")?
            .get(task_id)
            .filter(|c| !c.is_null())
            .cloned()
            .map(Card)
    }
    fn add_comment(&self, comment: &CardNote<'_>) -> Result<(), String> {
        self.say(json!(["comment", comment]));
        match self.answers.get("commentFails") {
            Some(Value::Bool(true)) => Err("db is locked".into()),
            _ => Ok(()),
        }
    }
    fn publish(&self, project_id: &str, card: &Card) {
        self.say(json!(["publish", project_id, card.0]));
    }
}

impl ApprovalBoard for Script {
    fn landed_on_main(&self, card: &Card) -> bool {
        card.text("landingState") == Some("landed") && card.truthy("witnessed")
    }
    fn repo_path(&self, _: &str) -> Option<String> {
        read(&self.answers, "repoPath")
    }
    fn mark_approved_over_red(&self, task_id: &str) {
        self.say(json!(["mark", task_id, "approved_over_red"]));
    }
}

impl ChatBoards for Script {
    fn full_id(&self, reference: &str, _: Option<&str>) -> String {
        let cards = self.answers.get("cards").and_then(Value::as_object);
        let mut hits = cards
            .into_iter()
            .flatten()
            .map(|(id, _)| id)
            .filter(|id| reference.len() >= 8 && id.starts_with(reference));
        hits.next().cloned().unwrap_or_else(|| reference.into())
    }
    fn board_of_session(&self, _: &str) -> Option<String> {
        read(&self.answers, "board")
    }
}

impl LandIntent for Script {
    fn clear_land_intent(&self, task_id: &str) -> Result<(), String> {
        self.say(json!(["clear", task_id]));
        Ok(())
    }
    fn ask_person(&self, project_id: &str, task_id: &str, human_ask: &str) -> Result<Card, String> {
        self.say(json!(["ask", project_id, task_id, human_ask]));
        Ok(Card(json!({ "id": task_id })))
    }
}

impl DeliveryProbes for Script {
    fn delivery(&self, _: &str, _: &str, _: &str) -> Result<DeliveryFacts, String> {
        self.got("delivery", json!(["delivery"]))
    }
    fn prior_work(&self, _: &str, _: &PriorWorkQuery) -> Result<Option<String>, String> {
        self.got("priorWork", json!(["priorWork"]))
    }
}

#[derive(Default)]
struct MemoryFile(Mutex<Option<Value>>);

impl QueueStateFile for MemoryFile {
    fn read(&self) -> Result<Option<Value>, String> {
        Ok(self.0.lock().unwrap().clone())
    }
    fn write(&self, json: &str) -> Result<(), String> {
        *self.0.lock().unwrap() = serde_json::from_str(json).ok();
        Ok(())
    }
}

struct MeterWorld(Arc<Script>);
struct Tree(Arc<Script>, String);

impl NodeDeliveryCheckout for Tree {
    fn cwd(&self) -> String {
        self.1.clone()
    }
    fn head(&self) -> Option<String> {
        Some("c1".into())
    }
    fn reattach(&self, commit: &str) -> Option<bool> {
        self.0.say(json!(["reattach", commit]));
        Some(self.0.next("reattach") == json!(true))
    }
    fn release(&self) {
        self.0.say(json!(["release"]));
    }
}

impl MeterPorts for MeterWorld {
    fn card(&self, _: &str) -> Option<MeteredCard> {
        let card = self.0.next("card");
        let text = |f: &str| card.get(f).and_then(Value::as_str).map(str::to_string);
        card.is_object().then(|| MeteredCard {
            status: text("status").unwrap_or_default(),
            project_id: "p".into(),
            delivery_branch: text("deliveryBranch"),
            delivery_commit: text("deliveryCommit"),
            ..Default::default()
        })
    }
    fn has_declared_checks(&self, _: &str) -> bool {
        read(&self.0.answers, "declared")
    }
    fn checkout(&self, _: &str) -> Result<Option<Arc<dyn NodeDeliveryCheckout>>, String> {
        let path: Option<String> = self.0.got("checkout", json!(["checkout"]))?;
        Ok(path.map(|p| Arc::new(Tree(self.0.clone(), p)) as Arc<dyn NodeDeliveryCheckout>))
    }
    fn run_gate(&self, _: &str, _: &str, _: Duration, at: CheckoutAt) -> Result<bool, String> {
        let target = self.0.next("target");
        let place = at(target.as_str());
        self.0.got("leg", json!(["leg", place.cwd, place.commit]))
    }
    fn cancel_gate(&self, _: &str) -> Result<(), String> {
        self.0.done("cancel", json!(["cancel"]))
    }
    fn recapture(&self, _: &str) -> Result<(), String> {
        self.0.done("recapture", json!(["recapture"]))
    }
    fn try_land(&self, project_id: &str, _: &str) -> Result<(), String> {
        self.0.done("tryLand", json!(["tryLand", project_id]))
    }
    fn note(&self, _: &str, text: &str) {
        self.0.say(json!(["note", text]));
    }
    fn red_comment(&self, _: &str) -> Result<Option<String>, String> {
        self.0.got("redComment", json!(["redComment"]))
    }
    fn log(&self, line: &str) {
        self.0.say(json!(["log", line]));
    }
    fn exists(&self, _: &str) -> bool {
        self.0.next("exists") != json!(false)
    }
}

/// The preview manager as a list of git commands to run in the lent worktree.
struct ProofWorld {
    script: Arc<Script>,
    lending: WorktreeLending,
}

impl ProofPorts for ProofWorld {
    fn repo_path(&self, _: &str) -> Option<String> {
        read(&self.script.answers, "repo")
    }
    fn floor_block(&self) -> Option<String> {
        self.script.say(json!(["floor"]));
        self.script.next("floor").as_str().map(str::to_string)
    }
    fn touches_ui(&self, _: &str, _: &str, _: &str) -> bool {
        read(&self.script.answers, "touches")
    }
    fn prepare(&self, task_id: &str, _: &Abort) -> Result<(), String> {
        self.script.say(json!(["prepare"]));
        let place = self
            .lending
            .resolve(task_id, None)
            .ok_or("no worktree")?
            .abs_path;
        let steps: Vec<Vec<String>> = read(&self.script.answers, "steps");
        for step in &steps {
            let argv: Vec<&str> = step.iter().map(String::as_str).collect();
            let out = LocalRunner.run(&Command {
                argv: &argv,
                cwd: place.to_str(),
                ..Command::default()
            });
            if out.code != 0 {
                return Err(out.stderr);
            }
        }
        self.script
            .answers
            .get("fails")
            .and_then(Value::as_str)
            .map_or(Ok(()), |why| Err(why.into()))
    }
    fn abort_settled(&self, _: &Abort) -> Result<(), String> {
        Ok(())
    }
    fn stop_preview(&self, _: &str) -> Result<(), String> {
        self.script.say(json!(["stop"]));
        Ok(())
    }
    fn close_card(&self, _: &str) -> Result<(), String> {
        self.script.say(json!(["close"]));
        Ok(())
    }
    fn note(&self, _: &str, text: &str) {
        self.script.say(json!(["note", text]));
    }
    fn log(&self, _: &str, _: &str) {}
    fn discard(&self, repo: &str, path: &Path) -> Result<(), String> {
        LocalRunner.git(
            repo,
            &["worktree", "remove", "--force", &path.to_string_lossy()],
            Duration::from_secs(30),
        );
        self.script.say(json!(["gone", !path.exists()]));
        Ok(())
    }
}

fn refusal(r: Option<Refusal>) -> Value {
    write(r)
}

fn ticket(task_id: &str) -> LandingTicket {
    LandingTicket {
        task_id: task_id.into(),
        phase: LandingPhase::Queued,
        ahead: 0,
        queued_at: "now".into(),
        settled_at: None,
        error: None,
        outcome: None,
        reason: None,
    }
}

fn answer(input: &Value) -> Value {
    let op: String = read(input, "op");
    let text = |field: &str| -> String { read(input, field) };
    let maybe = |field: &str| -> Option<String> { read(input, field) };
    let script = Script::new(input.get("script").cloned().unwrap_or(Value::Null));
    match op.as_str() {
        "words" => json!([
            MERGE_GROUP_RED_INSTRUCTION,
            QUEUE_UNKNOWN_REASON,
            MERGE_WAIT_REFUSED,
            requeue_note(7, None),
            requeue_note(7, Some("why"))
        ]),
        "group" => {
            let jobs: Vec<GithubJob> = read(input, "jobs");
            let verdict = classify_merge_group(&jobs);
            let report = match &verdict {
                GroupVerdict::Own { failed } => Some(group_red_report(
                    7,
                    &MergeGroupRun {
                        url: "u".into(),
                        sha: "0123456789abcdef".into(),
                        jobs,
                    },
                    failed,
                    maybe("log").as_deref(),
                )),
                _ => None,
            };
            json!({ "verdict": verdict, "report": report })
        }
        "logTail" => json!(log_tail(&text("log"))),
        "ejected" => {
            let flake: Option<Value> = read(input, "flake");
            let flake = flake.map(|f| serde_json::from_value(f).expect("flake facts"));
            json!(classify_ejection(
                &read::<Vec<GithubJob>>(input, "jobs"),
                flake.as_ref()
            ))
        }
        "logs" => json!([
            failed_test_files(&text("log")),
            failed_tests_of(&text("log"))
        ]),
        "setup" => json!(is_setup_step(&text("name"))),
        "queuePort" => {
            let modes = Arc::new(MergeQueue::new(
                script.clone(),
                Arc::<MemoryFile>::default(),
            ));
            let queue = GithubQueue {
                runner: script.clone(),
                modes,
            };
            let answers = json!([
                gh_merge_queue_query(&*script, "/r", "o/r"),
                got(queue.queue_state("/r", "o/r", "topics/a")),
                got(queue.requeue_state("/r", "o/r", 7)),
                got(queue.enqueue("/r", "PR_7", "abc").map(|()| "enqueued")),
                got(queue.merge_group_run("/r", "o/r", 7)),
                got(queue.job_log_tail("/r", "o/r", 5)),
            ]);
            json!({ "answers": answers, "calls": script.calls() })
        }
        "queueModes" => {
            let file = Arc::new(MemoryFile(Mutex::new(read(input, "file"))));
            let now = Arc::new(Mutex::new(0i64));
            let (steps, clock) = (script.clone(), now.clone());
            let queue = MergeQueue::with(
                file.clone(),
                Box::new(move |_, _| steps.next("answers").as_bool()),
                Box::new(move || *clock.lock().unwrap()),
            );
            let mut modes = Vec::new();
            for step in read::<Vec<(i64, bool)>>(input, "steps") {
                *now.lock().unwrap() = step.0;
                modes.push(if step.1 {
                    queue.fresh_mode("/r", "o/r")
                } else {
                    queue.mode("/r", "o/r")
                });
            }
            let left = file.0.lock().unwrap().clone();
            json!({ "modes": modes, "file": left })
        }
        "ejection" => {
            let head = text("head");
            let reads = GhEjection {
                runner: &*script,
                cwd: "/r",
                repo: "o/r",
                pr: 7,
            };
            let evidence = reads.evidence(maybe("ejectedAt").as_deref());
            let enqueue = |_: u64, _: &str| {
                script
                    .done("enqueue", json!("enqueue"))
                    .map_err(|error| EnqueueRefusal {
                        error,
                        later: read(input, "later"),
                    })
            };
            let earlier: Option<bool> = read(input, "earlierRed");
            let retry = earlier.map(|earlier_red| EjectionRetry {
                earlier_red,
                enqueue: &enqueue,
            });
            let decision = decide_ejection(&evidence, &reads, 7, &head, "o/r", retry.as_ref());
            json!({ "decision": decision, "calls": script.calls() })
        }
        "approval" => {
            let facts = read_approval_ci(
                &*script,
                &|_| Ok("o/r".into()),
                "/r",
                "topics/a",
                maybe("commit").as_deref(),
            );
            json!({ "facts": facts, "calls": script.calls() })
        }
        "approvalGate" => {
            let github = Script::new(json!({ "repo": [{ "ok": true, "value": "o/r" }] }));
            let board = Script::new(read(input, "world"));
            let gate = ApprovalCiGate {
                cards: board.clone(),
                board: board.clone(),
                runner: script.clone(),
                github,
            };
            let force = read(input, "force");
            let v = gate.check("p", "t", force);
            let checks = |_: &str, _: &str, _: bool| {
                read::<bool>(input, "checksRed").then(|| Refusal {
                    status: 409,
                    body: json!({ "error": "checks" }),
                })
            };
            let passed = pass_queue_gate(&checks, Some(&|_, _, _| v.clone()), "p", "t", force);
            json!({ "refusal": refusal(v.refusal.clone()), "warning": v.warning, "forced": v.queue_red_forced, "passed": match passed { Ok(p) => write(p), Err(r) => refusal(Some(r)) }, "calls": board.calls() })
        }
        "land" => {
            let (cwd, head) = (text("cwd"), text("head"));
            let real = GitMain(&LocalRunner);
            let main: &dyn MainCheckout = if read(input, "realGit") {
                &real
            } else {
                &*script
            };
            let pace = FakePace(Mutex::new(1_000_000));
            let land = land_via_pull_request(
                LandInput {
                    cwd: &cwd,
                    branch: "topics/card",
                    merge_message: "merge task abc: title",
                    expected_head: &head,
                },
                LandPorts {
                    github: &*script,
                    queue: &*script,
                    main,
                    pace: &pace,
                },
            );
            json!({ "result": land, "calls": script.calls() })
        }
        "guard" => {
            let card = |v: Value| if v.is_null() { None } else { Some(Card(v)) };
            let captured = card(read(input, "captured"));
            let (after, refused) =
                approve_delivery_guard(Card(read(input, "card")), || Ok(captured), &*script);
            json!({ "task": after.0, "refusal": refused, "earlier": earlier_branches_of(&after), "calls": script.calls() })
        }
        "probes" => {
            let repo = text("repo");
            let pulls: HashMap<String, Option<Vec<BranchPull>>> = read(input, "pulls");
            let asked = |_: &str, slug: &str, branch: &str| {
                script.say(json!([slug, branch]));
                pulls.get(branch).cloned().unwrap_or(Some(Vec::new()))
            };
            let probes = GitProbes {
                runner: &LocalRunner,
                names: &Names,
                repo_path: &|_| Some(repo.clone()),
                pulls: &asked,
            };
            let facts = probes.delivery("p", &text("branch"), &text("commit"));
            let place = probes.prior_work("p", &read(input, "query"));
            json!({ "facts": facts.ok(), "place": place.ok().flatten(), "calls": script.calls() })
        }
        "sameRed" => {
            let rows: Vec<CheckRow> = read(input, "rows");
            let commits: Option<Vec<CommitFiles>> = read(input, "commits");
            let gated = same_red_gate(
                &*script,
                "t",
                "p",
                maybe("commit").as_deref(),
                |_| rows.clone(),
                |_| commits.clone(),
            );
            let lines = fail_lines_of(&rows);
            let cited = cited_files(
                rows.iter()
                    .flat_map(|r| r.tail.as_deref().unwrap_or("").split('\n')),
            );
            json!({ "refusal": same_red_refusal(&rows, commits.as_deref()), "lines": lines, "cited": cited, "gated": gated, "calls": script.calls() })
        }
        "wait" => json!(is_merge_wait_after_failed_land(
            &read::<Vec<_>>(input, "comments"),
            &text("reason")
        )),
        "stall" => {
            let stall = LandStall::new(read(input, "maxRounds"), read(input, "maxMs"));
            let rounds: Vec<(String, bool, i64)> = read(input, "rounds");
            write(
                rounds
                    .iter()
                    .map(|(id, stalled, now)| stall.round(id, *stalled, *now))
                    .collect::<Vec<_>>(),
            )
        }
        "clock" => json!(clock(read(input, "ms"))),
        "bar" => json!(bar_not_queued_why(&Card(read(input, "card")))),
        "hand" => {
            land_hand_to_person(&*script, &*script, "p", "t", &text("why"));
            script.calls()
        }
        "lastLook" => {
            let wanted: Value = read(input, "wanted");
            let ask = |_: &str| match wanted.get("error").and_then(Value::as_str) {
                Some(error) => Err(error.to_string()),
                None => Ok(read(&wanted, "value")),
            };
            write(last_look(
                &LocalRunner,
                &text("repo"),
                &text("branch"),
                &text("pinned"),
                if wanted.is_null() { None } else { Some(&ask) },
            ))
        }
        "personOk" => {
            let (board, red) = (script.clone(), maybe("red"));
            let land = PersonOkLand {
                cards: board.clone(),
                chats: board.clone(),
                gate: Box::new(move |_, _, _| {
                    red.clone().map(|e| Refusal {
                        status: 409,
                        body: if e.is_empty() {
                            json!({})
                        } else {
                            json!({ "error": e })
                        },
                    })
                }),
                enqueue_land: Box::new(|_, id| ticket(id)),
            };
            let reference = text("reference");
            let approvable = land.approvable_cards("s", std::slice::from_ref(&reference));
            let approved = land.approve_card_as_person(&reference, "ok", "s");
            json!({ "approvable": approvable, "approved": approved.ok(), "calls": board.calls() })
        }
        "meter" => {
            let limits = MeterLimits {
                leg: Duration::from_millis(1),
                max_legs: read(input, "maxLegs"),
                max_parallel: 1,
            };
            let meter = NodeDeliveryMeter::new(Arc::new(MeterWorld(script.clone())), limits);
            let answer = if read(input, "beforeReview") {
                match meter.measure_before_review("0123456789", None, None) {
                    BeforeReview::Pass => json!("pass"),
                    BeforeReview::Red(why) => json!({ "red": why }),
                    BeforeReview::NotMeasured => json!("not measured"),
                }
            } else {
                meter.measure("0123456789");
                Value::Null
            };
            json!({ "answer": answer, "calls": script.calls() })
        }
        "proof" => {
            let lending = WorktreeLending::default();
            let ports = Arc::new(ProofWorld {
                script: script.clone(),
                lending: lending.clone(),
            });
            let limits = ProofLimits {
                floor_wait: Duration::from_millis(1),
                floor_poll: Duration::from_millis(1),
                ..ProofLimits::default()
            };
            let prover = NodeProver::new(
                ports,
                Arc::new(LocalRunner),
                lending,
                PathBuf::from(text("root")),
                limits,
            );
            let tip = prover.prove(ProofRequest {
                task_id: "0123456789",
                project_id: "p",
                branch: "topics/card",
            });
            json!({ "tip": tip, "calls": script.calls() })
        }
        "gateLoad" => {
            let (red, queued): (bool, Value) = (read(input, "checksRed"), read(input, "queue"));
            let checks = |_: &str, _: &str, force: bool| {
                script.say(json!(["checks", force]));
                (red && !force).then(|| Refusal {
                    status: 409,
                    body: json!({ "error": "checks" }),
                })
            };
            let queue = |_: &str, _: &str, force: bool| {
                script.say(json!(["queue", force]));
                ApprovalCiVerdict {
                    refusal: read::<bool>(&queued, "refused").then(|| Refusal {
                        status: 409,
                        body: json!({ "error": "queue" }),
                    }),
                    warning: read(&queued, "warning"),
                    queue_red_forced: read(&queued, "forced"),
                }
            };
            let queue: QueueGate<'_> = if queued.is_null() { None } else { Some(&queue) };
            let answer = match gate_then_load_before_land(
                &*script,
                &checks,
                queue,
                "p",
                "t",
                read(input, "force"),
            ) {
                Ok((card, passed)) => {
                    json!({ "task": card.0, "force": passed.force, "warning": passed.warning })
                }
                Err(r) => json!({ "response": r }),
            };
            let calls: Vec<Value> = script.calls.lock().unwrap().clone();
            json!({ "answer": answer, "calls": calls })
        }
        "cardQueueMode" => {
            let github = Script::new(json!({ "repo": [read::<Value>(input, "repo")] }));
            let file = Arc::new(MemoryFile(Mutex::new(read(input, "file"))));
            let queue = MergeQueue::new(script.clone(), file);
            let path = maybe("path");
            let mode = if read(input, "fresh") {
                fresh_queue_mode(path.as_deref(), &*github, &queue)
            } else {
                github_merge_queue_mode(path.as_deref(), &*github, |cwd, repo| {
                    queue.mode(cwd, repo)
                })
            };
            json!(mode)
        }
        "branchPulls" => {
            let pulls = gh_pulls_of_branch(&*script, "/r", "o/r", &text("branch"));
            json!({ "pulls": pulls, "calls": script.calls() })
        }
        other => panic!("no such operation: {other}"),
    }
}

fn main() {
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let line = line.expect("a line");
        let input: Value = serde_json::from_str(&line).expect("a request");
        writeln!(out, "{}", answer(&input)).expect("an answer");
        out.flush().expect("an answer");
    }
}
