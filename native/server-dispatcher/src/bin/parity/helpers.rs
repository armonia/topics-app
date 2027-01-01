//! The self-contained helpers, with scripted hosts: the test passes what every
//! port answers, the host records what was asked of it.

use std::cell::RefCell;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::{json, Value};
use topics_server_core::js;
use topics_server_dispatcher::carryover::{self as co, ResumeFacts};
use topics_server_dispatcher::ports_helpers::*;
use topics_server_dispatcher::{delegated as dg, free, remote_node_empty as re, spend_cap as sc, support as su};

use crate::Answer;

fn s<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}
fn t<'a>(v: &'a Value, key: &str) -> &'a str {
    s(v, key).unwrap_or_default()
}
fn n(v: &Value, key: &str) -> Option<f64> {
    v.get(key).and_then(Value::as_f64)
}
fn i(v: &Value, key: &str) -> Option<i64> {
    v.get(key).and_then(Value::as_i64)
}
fn b(v: &Value, key: &str) -> bool {
    v.get(key).and_then(Value::as_bool).unwrap_or(false)
}
fn list(v: &Value, key: &str) -> Vec<Value> {
    v.get(key).and_then(Value::as_array).cloned().unwrap_or_default()
}
fn strings(v: &Value, key: &str) -> Vec<String> {
    list(v, key).iter().filter_map(Value::as_str).map(str::to_owned).collect()
}
fn to_value<T: Serialize>(value: T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

/// A scripted answer: `{"throw": message}` is an error.
fn scripted(v: &Value) -> Result<&Value, String> {
    match v.get("throw").and_then(Value::as_str) {
        Some(message) => Err(message.to_owned()),
        None => Ok(v),
    }
}

#[derive(Default)]
struct World {
    script: Value,
    calls: Mutex<Vec<Value>>,
}

impl World {
    fn new(script: &Value) -> Self {
        World { script: script.clone(), calls: Mutex::default() }
    }
    fn record(&self, call: Value) {
        if let Ok(mut calls) = self.calls.lock() {
            calls.push(call);
        }
    }
    fn calls(&self) -> Vec<Value> {
        self.calls.lock().map(|c| c.clone()).unwrap_or_default()
    }
    fn get(&self, key: &str) -> &Value {
        &self.script[key]
    }
}

impl SupportHost for World {
    fn user_clock(&self, _: i64) -> (String, String, String) {
        (t(&self.script, "zone").into(), t(&self.script, "day").into(), t(&self.script, "clock").into())
    }
    fn output_language(&self) -> String {
        t(&self.script, "outputLanguage").into()
    }
    fn language_directive(&self, lang: Option<&str>) -> String {
        t(self.get("directives"), lang.unwrap_or("global")).into()
    }
}

impl FreeRules for World {
    fn is_free_auto_selection(&self, value: Option<&str>) -> bool {
        value.is_some_and(|v| strings(&self.script, "autoValues").iter().any(|a| a == v))
    }
    fn is_free_task_model(&self, value: Option<&str>) -> bool {
        value.is_some_and(|v| strings(&self.script, "freeValues").iter().any(|a| a == v))
    }
    fn count_free_gate_rejections(&self, _: &[Value]) -> u32 {
        0
    }
    fn free_route_verdict(&self, _: &str, _: Option<&str>, _: &str, _: Option<&str>, _: u32) -> (bool, String) {
        (b(self.get("verdict"), "free"), t(self.get("verdict"), "reason").into())
    }
    fn task_model_value(&self, provider: &str, model: &str) -> String {
        format!("{provider}:{}", if model.is_empty() { "auto" } else { model })
    }
    fn resolve_provider(&self, value: &str) -> Result<(), String> {
        self.record(json!(["resolveProvider", value]));
        if b(&self.script, "providerThrows") { Err("not ready".into()) } else { Ok(()) }
    }
}

impl SpendStore for World {
    fn get_spend_caps(&self) -> Result<(f64, f64), String> {
        let caps = scripted(self.get("caps"))?;
        Ok((n(caps, "perTaskCents").unwrap_or(0.0), n(caps, "perDayCents").unwrap_or(0.0)))
    }
    fn spent_24h_cents(&self) -> Result<f64, String> {
        Ok(scripted(self.get("spent"))?.as_f64().unwrap_or(0.0))
    }
    fn clears_at_ms(&self, _: f64) -> Result<Option<i64>, String> {
        Ok(scripted(self.get("clearsAt"))?.as_i64())
    }
    fn tokens_24h(&self) -> Option<f64> {
        n(&self.script, "tokens24h")
    }
    fn points_per_usd(&self) -> Option<f64> {
        n(&self.script, "pointsPerUsd")
    }
    fn log(&self, message: &str) {
        self.record(json!(["log", message]));
    }
}

impl Pricing for World {
    fn has_price(&self, _: &str) -> bool {
        b(&self.script, "hasPrice")
    }
    fn cost_with_cache(&self, parts: &CostParts) -> f64 {
        self.record(serde_json::to_value(parts).unwrap_or_default());
        n(&self.script, "dollars").unwrap_or(0.0)
    }
    fn cost_tokens(&self, billable: f64, cache_read: f64) -> f64 {
        self.record(json!({ "billable": billable, "cacheRead": cache_read }));
        n(&self.script, "tokens").unwrap_or(0.0)
    }
}

/// Real git, as the Bun probe runs it.
struct RealGit;

impl ResumeGit for RealGit {
    fn git<'a>(&'a self, cwd: &'a str, args: &'a [&'a str], _: Option<u64>) -> BoxFut<'a, GitOutput> {
        Box::pin(async move {
            match std::process::Command::new("git").args(args).current_dir(cwd).env("GIT_TERMINAL_PROMPT", "0").output() {
                Ok(o) => GitOutput { code: o.status.code().unwrap_or(-1), out: String::from_utf8_lossy(&o.stdout).into_owned() },
                Err(e) => GitOutput { code: -1, out: e.to_string() },
            }
        })
    }
}

impl CarryHost for World {
    fn attempts(&self, _: &str) -> Result<Vec<Attempt>, String> {
        let attempts = scripted(self.get("attempts"))?;
        if attempts.is_null() {
            return Ok(Vec::new());
        }
        serde_json::from_value(attempts.clone()).map_err(|e| e.to_string())
    }
    fn create_worktree<'a>(&'a self, project_store_id: &'a str, base_branch: Option<&'a str>, published_only: bool) -> BoxFut<'a, Result<String, String>> {
        self.record(json!(["createWorktree", project_store_id, base_branch, published_only]));
        Box::pin(async move { Ok(scripted(self.get("created"))?.as_str().unwrap_or("new").to_owned()) })
    }
    fn worktree_branch(&self, _: &str) -> Result<Option<String>, String> {
        Ok(scripted(self.get("registered"))?.as_str().map(str::to_owned))
    }
    fn has_resume_probe(&self) -> bool {
        !b(&self.script, "noProbe")
    }
    fn resume_probe<'a>(&'a self, project: &'a str, worktree: &'a str, branch: &'a str, base: &'a str) -> BoxFut<'a, Result<Option<ResumeFacts>, String>> {
        self.record(json!(["resumeProbe", project, worktree, branch, base]));
        Box::pin(async move {
            let facts = scripted(self.get("probe"))?;
            if facts.is_null() {
                return Ok(None);
            }
            serde_json::from_value(facts.clone()).map(Some).map_err(|e| e.to_string())
        })
    }
    fn has_revive_worktree(&self) -> bool {
        !self.get("revive").is_null()
    }
    fn revive_worktree<'a>(&'a self, project: &'a str, branch: &'a str, base: &'a str) -> BoxFut<'a, Result<(String, Vec<String>), String>> {
        self.record(json!(["reviveWorktree", project, branch, base]));
        Box::pin(async move {
            let revived = scripted(self.get("revive"))?;
            Ok((t(revived, "worktreeId").to_owned(), strings(revived, "mergeConflict")))
        })
    }
    fn log(&self, message: &str, _: Option<&str>) {
        self.record(json!(["log", message]));
    }
}

/// The card store of an empty run; `throws` names the calls that fail.
impl World {
    fn fails(&self, call: &str) -> Result<(), String> {
        if strings(&self.script, "throws").iter().any(|c| c == call) { Err(format!("{call} failed")) } else { Ok(()) }
    }
}

impl EmptyRunHost for World {
    fn comments(&self, _: &str) -> Result<Vec<Value>, String> {
        self.fails("get")?;
        Ok(list(&self.script, "comments"))
    }
    fn release_and_requeue(&self, task_id: &str) -> Result<(), String> {
        self.record(json!(["release", task_id]));
        self.fails("release")
    }
    fn emit(&self, task: &Value) {
        self.record(json!(["emit", task]));
    }
    fn update(&self, task_id: &str, actor: &str, patch: Value) -> Result<Value, String> {
        self.record(json!(["update", task_id, actor, patch]));
        self.fails("update")?;
        Ok(json!({ "id": task_id }))
    }
    fn add_service_comment(&self, task_id: &str, content: &str) -> Result<(), String> {
        self.record(json!(["addComment", task_id, content]));
        self.fails("addComment")
    }
    fn settle_landed(&self, task_id: &str, reason: &str) -> Result<Option<Value>, String> {
        self.record(json!(["settleLanded", task_id, reason]));
        self.fails("settleLanded")?;
        Ok(Some(self.get("closed").clone()).filter(|c| !c.is_null()))
    }
    fn log(&self, message: &str, _: Option<&str>) {
        self.record(json!(["log", message]));
    }
    fn is_thread_speech(&self, comment: &Value) -> bool {
        b(comment, "speech")
    }
    fn has_pending_question(&self, _: &[Value]) -> bool {
        b(&self.script, "pendingQuestion")
    }
    fn reopened_by_main_red(&self, _: &[Value]) -> bool {
        b(&self.script, "reopenedByMainRed")
    }
    fn names_mac_only_paths(&self, _: Option<&str>, _: Option<&str>) -> bool {
        b(&self.script, "macOnly")
    }
    fn lacks_capabilities(&self, _: &Value, _: &[String]) -> bool {
        b(&self.script, "lacks")
    }
    fn name_of(&self, machine_id: &str) -> Option<String> {
        s(self.get("names"), machine_id).map(str::to_owned)
    }
    fn has_delivery_landed(&self) -> bool {
        !b(&self.script, "noProbe")
    }
    fn delivery_landed<'a>(&'a self, repo: &'a str, commit: &'a str) -> BoxFut<'a, Result<Option<bool>, String>> {
        self.record(json!(["deliveryLanded", repo, commit]));
        Box::pin(async move { Ok(scripted(self.get("landed"))?.as_bool()) })
    }
    fn repo_path_of_task(&self, _: &str) -> Option<String> {
        s(&self.script, "repoPath").map(str::to_owned)
    }
    fn main_is_red<'a>(&'a self, _: &'a str) -> BoxFut<'a, Result<bool, String>> {
        Box::pin(async move {
            let red = scripted(self.get("mainRed"))?;
            Ok(red.as_bool().unwrap_or(true))
        })
    }
    fn now_ms(&self) -> i64 {
        i(&self.script, "now").unwrap_or(0)
    }
}

struct Delegated {
    start: std::time::Instant,
    held_until: i64,
    can_abort: bool,
    aborts: Arc<AtomicUsize>,
}

impl DelegatedHost for Delegated {
    fn clock(&self) -> i64 {
        self.start.elapsed().as_millis() as i64
    }
    fn is_human_hold(&self, _: &str) -> bool {
        self.clock() < self.held_until
    }
    fn can_abort_turn(&self) -> bool {
        self.can_abort
    }
    fn abort_turn(&self, _: String, _: &'static str) -> BoxFut<'static, ()> {
        let aborts = self.aborts.clone();
        Box::pin(async move {
            aborts.fetch_add(1, Ordering::SeqCst);
        })
    }
}

fn support(name: &str, a: &Value) -> Answer {
    let host = World::new(a);
    let reasons: serde_json::Map<String, Value> = ["switch-on", "switch-off", "engine", "direct"]
        .iter()
        .map(|k| ((*k).to_owned(), json!(su::reused_session_route_reason(k))))
        .collect();
    let out = match name {
        "isMirrorCard" => json!(su::is_mirror_card(a.get("task").filter(|v| !v.is_null()))),
        "userClockLine" => json!(su::user_clock_line(&host, 0)),
        "dispatcherLogLine" => json!(su::dispatcher_log_line(t(a, "message"))),
        "summarizeToolInput" => json!(su::summarize_tool_input(t(a, "name"), &a["input"])),
        "emptyReviewRounds" => json!(su::empty_review_rounds(&list(a, "comments"))),
        "emptyReviewAvoidedProvider" => json!(su::empty_review_avoided_provider(&list(a, "comments"))),
        "holdKey" => json!(su::hold_key(s(a, "kind"), s(a, "reason"), s(a, "floor"))),
        "rotateFrom" => json!(su::rotate_from(&list(a, "items"), i(a, "cursor").unwrap_or(0))),
        "describeIntruders" => {
            let intruders: Vec<_> = list(a, "intruders").iter().map(|v| (t(v, "cwd").to_owned(), s(v, "branch").map(str::to_owned))).collect();
            json!(su::describe_intruders(&intruders))
        }
        "longCommandsRule" => json!(su::long_commands_rule(t(a, "platform"))),
        "parkedEdgeEvent" => json!(su::parked_edge_event(&a["task"], b(a, "requeue"), s(a, "reason"), s(a, "parkState"))),
        "rolePrompt" => json!(su::role_prompt(&host, s(a, "lang"))),
        "boardLanguage" => json!(su::board_language(&host, s(a, "language"))),
        "constants" => json!({
            "MIRROR_KEY_PREFIX": topics_server_dispatcher::api::MIRROR_KEY_PREFIX,
            "DEFAULT_RETRY_CAP": su::DEFAULT_RETRY_CAP,
            "WAITING_MEMORY": su::WAITING_MEMORY,
            "PLAN_SPENT_NOTE": su::PLAN_SPENT_NOTE,
            "DEFAULT_AUTO_EFFORT": su::DEFAULT_AUTO_EFFORT,
            "FREE_PROVIDER_ERRORS": su::FREE_PROVIDER_ERRORS,
            "MAX_EMPTY_REVIEW_ROUNDS": su::MAX_EMPTY_REVIEW_ROUNDS,
            "EMPTY_REVIEW_NOTE": su::EMPTY_REVIEW_NOTE,
            "EMPTY_REVIEW_AVOIDED": su::EMPTY_REVIEW_AVOIDED,
            "ATTEMPT_STATS_DEADLINE_MS": su::ATTEMPT_STATS_DEADLINE_MS,
            "HEAVY_MAX_LOAD_PER_CORE": su::HEAVY_MAX_LOAD_PER_CORE as i64,
            "HEAVY_MAX_OWN_LOAD_PER_CORE": su::HEAVY_MAX_OWN_LOAD_PER_CORE,
            "HEAVY_HOLD_MAX_MS": su::HEAVY_HOLD_MAX_MS,
            "RESUME_SLOT_RETRY_MS": su::RESUME_SLOT_RETRY_MS,
            "HELD_RESUME_REFRESH_MS": su::HELD_RESUME_REFRESH_MS,
            "RESUME_WAIT_OPENINGS": su::RESUME_WAIT_OPENINGS,
            "BOOT_QUEUED_NOTE": su::BOOT_QUEUED_NOTE,
            "DISPATCH_OFF_NOTE": su::DISPATCH_OFF_NOTE,
            "HELD_WORKTREE_REREAD_MS": su::HELD_WORKTREE_REREAD_MS,
            "NO_LIVE_TURN_NOTE": su::NO_LIVE_TURN_NOTE,
            "OPEN_QUESTION_NOTE": su::OPEN_QUESTION_NOTE,
            "OPEN_QUESTION_OPENINGS": su::OPEN_QUESTION_OPENINGS,
            "REJECTION_RESUME_NOTE": su::REJECTION_RESUME_NOTE,
            "CHIP_QUEUED": su::CHIP_QUEUED,
            "CHIP_WORKING": su::CHIP_WORKING,
            "CHIP_NEEDS_INPUT": su::CHIP_NEEDS_INPUT,
            "CHIP_DELIVERED": su::CHIP_DELIVERED,
            "CHIP_FAILED": su::CHIP_FAILED,
            "CHIP_BLOCKED": su::CHIP_BLOCKED,
            "CHIP_WAITING": su::CHIP_WAITING,
            "REUSED_SESSION_ROUTE_REASON": reasons,
            "LIVENESS_DEAD_SWEEPS": su::LIVENESS_DEAD_SWEEPS,
            "RECOVERABLE_DISPATCH_STATES": su::RECOVERABLE_DISPATCH_STATES,
            "EXTERNAL_SESSION_NOTE_OPENINGS": su::EXTERNAL_SESSION_NOTE_OPENINGS,
        }),
        _ => return None,
    };
    Some(Ok(out))
}

fn spend(name: &str, a: &Value) -> Answer {
    let host = World::new(a);
    let out = match name {
        "spendWords" => {
            let (spent, cap) = sc::words::spend_words(n(a, "spentCents").unwrap_or(0.0), n(a, "capCents").unwrap_or(0.0), n(a, "tokens"), n(a, "pointsPerUsd"));
            json!({ "spent": spent, "cap": cap })
        }
        "overTaskSpendCap" => json!(sc::over_task_spend_cap(n(a, "spent"), n(a, "cap").unwrap_or(0.0))),
        "taskSpendMessage" => json!(sc::task_spend_message(n(a, "spent"), n(a, "cap").unwrap_or(0.0), n(a, "tokens"), n(a, "pointsPerUsd"))),
        // One brake across the steps: the log is said once.
        "brake" => {
            let brake = sc::create_spend_brake();
            let results: Vec<Value> = list(a, "steps")
                .iter()
                .map(|step| {
                    let store = World::new(step);
                    let out = json!({
                        "caps": brake.caps(&store),
                        "stop": brake.day_stop(&store),
                        "block": brake.day_block(&store),
                        "task": brake.task_block(&store, n(step, "cardCents"), n(step, "cardTokens")),
                    });
                    for call in store.calls() {
                        host.record(call);
                    }
                    out
                })
                .collect();
            json!({ "results": results, "calls": host.calls() })
        }
        "bookSessionCost" => {
            let mut ledger: sc::SessionLedger = match serde_json::from_value(a["ledger"].clone()) {
                Ok(ledger) => ledger,
                Err(e) => return Some(Err(e.to_string())),
            };
            let reading: sc::SessionUsage = match serde_json::from_value(a["reading"].clone()) {
                Ok(reading) => reading,
                Err(e) => return Some(Err(e.to_string())),
            };
            sc::book_session_cost(&host, &mut ledger, &reading);
            json!({ "costCents": ledger.cost_cents, "unpricedCostTokens": ledger.unpriced_cost_tokens, "calls": host.calls() })
        }
        _ => return None,
    };
    // JSON numbers as JavaScript writes them: 5.0 is 5.
    Some(Ok(serde_json::from_str(&js::stringify(&out)).unwrap_or(out)))
}

async fn carry(name: &str, a: &Value) -> Answer {
    let attempts = || serde_json::from_value::<Vec<Attempt>>(a["attempts"].clone()).unwrap_or_default();
    let facts = |v: &Value| serde_json::from_value::<ResumeFacts>(v.clone()).map_err(|e| e.to_string());
    let out = match name {
        "resumeBlockReason" => facts(&a["facts"]).map(|f| json!(co::resume_block_reason(&f, t(a, "baseBranch")))),
        "normalizeBaseRef" => Ok(json!(co::normalize_base_ref(s(a, "ref")))),
        "probeResumeGit" => to_value(
            co::probe_resume_git(&RealGit, co::ProbeInput {
                repo_path: t(a, "repoPath"),
                worktree_path: s(a, "worktreePath"),
                branch: t(a, "branch"),
                base_branch: t(a, "baseBranch"),
                recorded_base: s(a, "recordedBase"),
                fetch_timeout_ms: None,
            })
            .await,
        ),
        "previousAttemptWithWorktree" => Ok(json!(co::previous_attempt_with_worktree(&attempts()).map(|p| p.idx))),
        "resolveCarriedWorktree" => {
            let host = World::new(&a["world"]);
            let input = co::CarryInput {
                task_id: t(a, "taskId"),
                project_store_id: t(a, "projectStoreId"),
                base_branch: s(a, "baseBranch"),
                work_branch: "main",
                published_only: b(a, "publishedOnly"),
                landing_state: s(a, "landingState"),
                land_intent: s(a, "landIntent"),
            };
            let result = co::resolve_carried_worktree(&host, input).await;
            result.and_then(to_value).map(|carried| json!({ "carried": carried, "calls": host.calls() }))
        }
        "releaseDeferredWorktree" => {
            let carried = co::CarriedWorktree {
                worktree_id: t(a, "worktreeId").into(),
                carried_branch: None,
                reused: b(a, "reused"),
                revived: a.get("revived").and_then(Value::as_bool),
                merge_conflict: None,
                fresh_reason: None,
                card_note: None,
                uncommitted: None,
                local_base: None,
            };
            Ok(json!(co::release_deferred_worktree(&carried)))
        }
        "carryOverKickoffNote" => Ok(json!(co::carry_over_kickoff_note(t(a, "branch"), &strings(a, "uncommitted")))),
        "mergeConflictNote" => Ok(json!(co::merge_conflict_note(t(a, "branch"), t(a, "baseBranch"), false, &strings(a, "files")))),
        "freshStartKickoffNote" => Ok(json!(co::fresh_start_kickoff_note(t(a, "reason")))),
        "liveAttemptSession" => {
            let busy = strings(a, "busy");
            let throwing = strings(a, "throwing");
            let is_busy = |key: &str| if throwing.iter().any(|k| k == key) { Err("unsure".to_owned()) } else { Ok(busy.iter().any(|k| k == key)) };
            let is_busy: &dyn Fn(&str) -> Result<bool, String> = &is_busy;
            Ok(json!(co::live_attempt_session(&attempts(), (!b(a, "noProbe")).then_some(is_busy))))
        }
        _ => return None,
    };
    Some(out)
}

fn node_needs(a: &Value) -> Option<re::NodeNeeds> {
    let node = a.get("node").filter(|v| !v.is_null())?;
    Some(re::NodeNeeds {
        reported: node.get("reported").filter(|v| !v.is_null()).map(|_| strings(node, "reported")),
        capabilities: node["capabilities"].clone(),
    })
}

async fn empty_run(name: &str, a: &Value) -> Answer {
    let host = World::new(&a["world"]);
    let comments = list(&a["world"], "comments");
    let node = node_needs(a);
    let out = match name {
        "agentSaysNeedsMac" => Ok(json!(re::agent_says_needs_mac(&host, &comments))),
        "mergeRequires" => {
            let card = a.get("card").filter(|v| !v.is_null()).map(|_| strings(a, "card"));
            Ok(json!(re::merge_requires(card.as_deref(), &strings(a, "node"))))
        }
        "emptyRunBlock" => Ok(json!(re::empty_run_block(&host, &comments))),
        "leaveUnfitNode" => re::leave_unfit_node(&host, &a["task"], t(a, "nodeName"), node.as_ref())
            .map(|left| json!({ "left": left, "calls": host.calls() })),
        // The same memory of blocks across the runs, on a file when `file` is given.
        "returnEmptyNodeRunToTodo" => {
            let mut blocks = re::EmptyRunBlocks::default();
            if let Some(file) = s(a, "file") {
                blocks.persist_to(PathBuf::from(file));
            }
            let blocks = RefCell::new(blocks);
            let mut results = Vec::new();
            for _ in 0..i(a, "runs").unwrap_or(1) {
                let last = (!b(a, "noMemory")).then_some(&blocks);
                match re::return_empty_node_run_to_todo(&host, last, &a["task"], t(a, "nodeName"), node.as_ref()).await {
                    Ok(done) => results.push(json!(done)),
                    Err(e) => return Some(Err(e)),
                }
            }
            let id = t(&a["task"], "id");
            let block = blocks.borrow().get(id).map(str::to_owned);
            Ok(json!({ "results": results, "calls": host.calls(), "block": block }))
        }
        _ => return None,
    };
    Some(out)
}

async fn delegated(name: &str, a: &Value) -> Answer {
    match name {
        "effectiveDelegatedSettings" => Some(Ok(dg::effective_delegated_settings(&a["settings"], &a["policy"]))),
        "runWithDelegatedDeadline" => {
            let host = Delegated {
                start: std::time::Instant::now(),
                held_until: i(a, "heldUntil").unwrap_or(0),
                can_abort: !b(a, "noAbort"),
                aborts: Arc::default(),
            };
            let policy = match t(a, "policy") {
                "none" => dg::DelegatedPolicy::NotDelegated,
                "null" => dg::DelegatedPolicy::Invalid,
                _ => dg::DelegatedPolicy::Granted,
            };
            let run_ms = i(a, "runMs");
            let run = async move {
                match run_ms {
                    Some(ms) => tokio::time::sleep(std::time::Duration::from_millis(u64::try_from(ms).unwrap_or(0))).await,
                    None => std::future::pending().await,
                }
                Ok(Some(json!({ "end": "end_turn" })))
            };
            let result = dg::run_with_delegated_deadline(&host, policy, i(a, "deadlineAt"), "s", run).await;
            Some(Ok(match result {
                Ok(out) => json!({ "out": out, "aborts": host.aborts.load(Ordering::SeqCst) }),
                Err(error) => json!({ "thrown": error }),
            }))
        }
        _ => None,
    }
}

fn free_selection(name: &str, a: &Value) -> Answer {
    if name != "resolveFreeSelection" {
        return None;
    }
    let host = World::new(&a["rules"]);
    let task = &a["task"];
    let comments = list(a, "comments");
    let out = free::resolve_free_selection(&host, &free::FreeSelectionInput {
        project_id: t(task, "projectId"),
        text: t(task, "text"),
        description: s(task, "description"),
        model: s(task, "model"),
        board_model: s(a, "boardModel"),
        board_path: s(a, "boardPath"),
        comments: &comments,
    });
    Some(to_value(out).map(|out| json!({ "result": out, "calls": host.calls() })))
}

pub async fn call(module: &str, name: &str, args: &Value) -> Answer {
    match module {
        "support" => support(name, args),
        "free" => free_selection(name, args),
        "delegated" => delegated(name, args).await,
        "spend_cap" => spend(name, args),
        "carryover" => carry(name, args).await,
        "remote_node_empty" => empty_run(name, args).await,
        _ => None,
    }
}
