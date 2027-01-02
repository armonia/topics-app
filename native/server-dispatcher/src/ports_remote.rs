//! What the remote node lane needs: the dispatcher's own functions
//! ([`RemoteNodeHost`], the TS interface of the same name), the node client and
//! the functions of other slices ([`RemoteNodePorts`]), and [`Bridge`], the one
//! fake of both, which forwards every call to a closure (tests, parity driver).

use std::sync::Arc;

use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use crate::ports::{PortError, PortFuture, PortResult, WorkRefAnswer};
use crate::ports_helpers::{BoxFut, EmptyRunHost};

/// A failed node call (`NodeError`, or any other thrown value).
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(default)]
pub struct NodeError {
    /// `err instanceof NodeError`.
    pub node: bool,
    pub reason: Option<String>,
    /// The HTTP status the node answered with, when it answered at all.
    pub status: Option<i64>,
    pub message: String,
}

impl std::fmt::Display for NodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

pub type NodeResult<T> = Result<T, NodeError>;

/// Declares a trait and, next to it, its [`Bridge`] implementation.
macro_rules! bridged {
    (
        $(#[$meta:meta])*
        trait $name:ident $(: $bound:ident + $bound2:ident)? {
            $($(#[$m:meta])* fn $f:ident($($a:ident: $t:ty),*) -> $r:ty;)*
        }
        extra { $($decl:item)* }
        extra_bridge { $($body:item)* }
    ) => {
        $(#[$meta])*
        pub trait $name $(: $bound + $bound2)? {
            $($(#[$m])* fn $f(&self, $($a: $t),*) -> $r;)*
            $($decl)*
        }
        impl $name for Bridge {
            $(fn $f(&self, $($a: $t),*) -> $r {
                FromAnswer::from_answer(self.ask(stringify!($f), vec![$(json!($a)),*]))
            })*
            $($body)*
        }
    };
}

bridged! {
    /// `RemoteNodeHost` of the TS: the dispatcher's own functions, its store and
    /// its in-flight slots. Lives on the engine thread. Arguments and cards are
    /// the JSON the TS builds; an optional dependency answers `None`.
    trait RemoteNodeHost {
        fn has_client() -> bool;
        /// `host.now?.() ?? Date.now()`.
        fn now_ms() -> i64;
        /// Plain `Date.now()`.
        fn wall_ms() -> i64;
        fn log(message: &str, error: Option<&str>) -> ();
        fn emit(task: &Value) -> ();
        fn broadcast(message: &Value) -> ();
        fn release_and_emit(args: &Value) -> PortResult<Value>;
        fn defer_wait(task_id: &str, reason: &str, minutes: Option<i64>, source: &str) -> PortResult<Value>;
        fn delegated_policy_for_task(task_id: &str) -> Option<Value>;
        fn record_delegated_phase(input: &Value) -> PortResult<Value>;
        fn capabilities_of(machine_id: &str) -> Option<Value>;
        fn block_publish(machine_id: &str, project_id: &str) -> ();
        fn seat_elsewhere(task: &Value, skip: &[String]) -> Option<bool>;
        /// `None`: not wired, or it threw (the TS treats both alike).
        fn machine_fits_elsewhere(task: &Value, skip: &[String]) -> Option<bool>;
        /// A machine outside `skip` can take the card and photograph it.
        fn picture_machine_exists(task: &Value, skip: &[String]) -> Option<bool>;
        fn has_media_save() -> bool;
        fn save_node_media(task_id: &str, comment_id: &str, node_path: &str, bytes: &[u8]) -> Option<String>;
        fn has_work_ref_check() -> bool;
        fn work_ref_before_review(task_id: &str, branch: &str) -> PortFuture<PortResult<Option<WorkRefAnswer>>>;
        fn capture_delivery(task_id: &str) -> Option<PortFuture<PortResult<Value>>>;
        fn measure_delivery(task_id: &str) -> Option<PortFuture<PortResult<Value>>>;
        fn prove_delivery(task_id: &str, branch: &str) -> Option<PortFuture<PortResult<Option<String>>>>;
        fn has_publish_delivery() -> bool;
        fn publish_delivery(task_id: &str) -> Option<PortFuture<PortResult<Option<String>>>>;
        fn has_measure_red() -> bool;
        fn measure_ceiling_ms() -> Option<i64>;

        // `svc` (`TaskService`).
        fn get_task(task_id: &str) -> Option<Value>;
        fn node_run_of(task_id: &str) -> Option<String>;
        fn start_work(task_id: &str) -> PortResult<Option<Value>>;
        fn book_work(task_id: &str, went_on: bool) -> PortResult<Option<Value>>;
        fn stop_work(task_id: &str, last_alive_at: Option<i64>) -> PortResult<Option<Value>>;
        fn set_node_run(task_id: &str, run_id: Option<&str>, briefed_at: Option<&str>) -> PortResult<()>;
        fn node_run_briefed_at(task_id: &str) -> Option<String>;
        /// `{ text, commentIds, ids }`: the answers the card's agent has not received.
        fn owed_answers(task_id: &str) -> Option<Value>;
        fn answers_handed_over(task_id: &str, answers: &[Value]) -> PortResult<Option<Value>>;
        fn mirror_questions(task_id: &str, listed: &[Value]) -> PortResult<Option<Value>>;
        fn node_run_is_open(task_id: &str) -> bool;
        fn close_node_run(task_id: &str) -> PortResult<()>;
        fn set_dispatch_state(args: &Value) -> PortResult<Value>;
        fn add_comment(args: &Value) -> PortResult<()>;
        fn update(args: &Value) -> PortResult<Value>;
        fn project_paused(project_id: &str) -> bool;
        fn is_archived(task_id: &str) -> bool;
        fn raise_agent_usage(args: &Value) -> PortResult<Value>;
        fn remember_attempt_branch(task_id: &str, branch: &str) -> PortResult<()>;
        fn set_delivery_branch(task_id: &str, branch: &str) -> PortResult<()>;
        fn record_delivery(args: &Value) -> PortResult<()>;
        fn deliver_to_review_by_system(args: &Value) -> PortResult<Value>;
        fn claim_interruption(args: &Value) -> PortResult<()>;
        /// Empty when the store has no such reading.
        fn retired_node_runs() -> PortResult<Vec<Value>>;

        // `inFlight`: a slot is `{ runId, sessionKey, node }`, `node` the JSON of `NodeSlot`.
        fn slot(task_id: &str) -> Option<Value>;
        /// `[taskId, slot]` pairs, in insertion order.
        fn slots() -> Vec<(String, Value)>;
        fn set_slot_node(task_id: &str, node: &Value) -> ();
        fn delete_slot(task_id: &str) -> ();
        fn begin_run(task_id: &str, session_key: &str) -> u64;
        fn end_run(task_id: &str, run_id: u64) -> ();
        fn owns_run(task_id: &str, run_id: u64) -> bool;
        fn bind_run_session(task_id: &str, run_id: u64, session_key: &str) -> ();
    }
    extra {
        fn ports(&self) -> Arc<dyn RemoteNodePorts>;
        /// The `task` of `get_task`, for who does not need its thread.
        fn card_alone(&self, task_id: &str) -> Option<Value> {
            self.get_task(task_id)?.get("task").filter(|t| !t.is_null()).cloned()
        }
        /// The same host seen by the empty-run rules (`remote_node_empty`).
        fn empty_run_host(&self) -> Arc<dyn EmptyRunHost>;
        /// The bar before review: `null` green, a string the red, `false` not
        /// measured (another measure runs). `on_slot` starts the ceiling.
        fn measure_delivery_red(&self, task_id: &str, wait_ceiling_ms: i64, on_slot: Box<dyn FnOnce() + Send>) -> PortFuture<PortResult<Value>>;
    }
    extra_bridge {
        fn ports(&self) -> Arc<dyn RemoteNodePorts> {
            Arc::new(self.clone())
        }
        fn empty_run_host(&self) -> Arc<dyn EmptyRunHost> {
            Arc::new(self.clone())
        }
        fn measure_delivery_red(&self, task_id: &str, wait_ceiling_ms: i64, on_slot: Box<dyn FnOnce() + Send>) -> PortFuture<PortResult<Value>> {
            let answer = self.ask("measure_delivery_red", vec![json!(task_id), json!(wait_ceiling_ms)]);
            if answer.get("queued").is_none() {
                on_slot();
            }
            FromAnswer::from_answer(answer)
        }
    }
}

bridged! {
    /// `NodeDeps` (the node client and its lookups) and the functions of other
    /// owners: nodes, worktree, tasks, capacity, usage, the shared breakers.
    trait RemoteNodePorts: Send + Sync {
        fn base_url_of(machine_id: &str) -> Option<String>;
        fn token_of(machine_id: &str) -> Option<String>;
        fn delegated_token_of(machine_id: &str, capability_id: &str) -> Option<String>;
        fn name_of(machine_id: &str) -> Option<String>;
        fn local_machine_id() -> Option<String>;
        fn project_path_of(project_id: &str) -> Option<String>;
        fn skips_git_identity(base_url: &str) -> bool;
        fn block_cloud_account(account: &str, why: &str, until_ms: i64) -> PortResult<bool>;
        fn cloud_pace_hold(task: &Value, base_url: &str) -> Option<String>;
        /// `TOPICS_CLOUD_PACE_RELEASE_MINUTES` in ms, 10 minutes by default.
        fn cloud_pace_release_ms() -> i64;

        fn origin_url_of(project_id: &str) -> PortFuture<PortResult<Option<String>>>;
        fn has_git_identity() -> bool;
        fn git_identity_of(project_id: &str) -> PortFuture<PortResult<Option<Value>>>;
        /// `{ ok, reason?, guard? }`; `None`: not wired.
        fn ensure_branch_on_origin(project_id: &str, branch: &str) -> Option<PortFuture<PortResult<Value>>>;
        /// `createRunWithBundle` over `bundleBranch` (node-bundle-ladder.ts):
        /// `{ runId }`, or `null` with no local branch to send. `None`: not wired.
        fn create_run_with_bundle(input: &Value, project_id: &str, branch: &str) -> Option<PortFuture<NodeResult<Option<Value>>>>;
        /// `{ runId }`.
        fn create_run(input: &Value) -> PortFuture<NodeResult<Value>>;
        fn read_run(input: &Value) -> PortFuture<NodeResult<Value>>;
        /// `None` = `{ empty: true }`.
        fn fetch_bundle(input: &Value) -> PortFuture<NodeResult<Option<Vec<u8>>>>;
        fn has_fetch_media() -> bool;
        fn fetch_media(input: &Value) -> PortFuture<NodeResult<Option<Vec<u8>>>>;
        fn cancel_run(input: &Value) -> PortFuture<NodeResult<()>>;
        /// The paired computers that keep a mirror of their runs; Claude's cloud keeps none.
        fn mirroring_nodes() -> Vec<String>;
        /// `[{ runId, originTaskId }]`: what a node (`{ baseUrl, token }`) still holds open.
        fn open_runs(input: &Value) -> PortFuture<NodeResult<Vec<Value>>>;
        /// `taken`, `closed` (the agent withdrew the question) or `no_road` (this node takes no answer into a live run).
        fn answer_run(input: &Value) -> PortFuture<NodeResult<String>>;
        fn plant_branch(input: &Value, bundle: Option<Vec<u8>>) -> PortFuture<PortResult<Value>>;
        /// `hooks.run("node-run", ..)`: `{ ok, reason? }`.
        fn run_node_hook(machine_id: &str, payload: &Value) -> PortFuture<PortResult<Value>>;
        /// `hooks.declares?.("task-deliver")`; absent = `true`.
        fn declares_deliver_hook() -> bool;
        fn run_deliver_hook(payload: &Value) -> PortFuture<PortResult<Value>>;
        fn assert_run_body_fits(body: &Value) -> NodeResult<()>;

        // node-run-brief.ts (with `languageOf`), node-run-stall.ts.
        fn node_run_description(project_id: &str, description: &Value, comments: &Value, bar: &Value) -> String;
        /// `lastRoundAt`: when the card's current round opened.
        fn last_round_at(comments: &[Value]) -> Option<String>;
        /// `{ watch, stalled }`.
        fn observe_run(watch: &Value, report: &Value, now_ms: i64, launched_at: Option<i64>) -> Value;
        /// `hasLatePersonComment` of node-late-comment.ts.
        fn has_late_person_comment(comments: &[Value], briefed_at: &str) -> bool;

        // wake-breaker.ts: `which` is `wake` or `hang`.
        fn breaker_open_until(which: &str, machine_id: &str) -> Option<i64>;
        fn breaker_alive(which: &str, machine_id: &str) -> bool;
        fn breaker_failure(which: &str, machine_id: &str) -> ();
        fn breaker_success(which: &str, machine_id: &str) -> ();

        // usage, capacity, worktree, tasks, red-bounce, device time zone.
        /// `{ reason, untilMs }`.
        fn parse_cloud_weekly_limit(text: &str) -> Option<Value>;
        fn set_provider_hold(input: &Value) -> PortResult<()>;
        fn is_model_unavailable(why: &str) -> bool;
        fn carried_branch(task: &Value, skip: &[String]) -> Option<String>;
        fn is_person_speech(comment: &Value) -> bool;
        fn is_thread_speech(comment: &Value) -> bool;
        fn node_pre_review_bounces(comments: &[Value]) -> i64;
        /// Deliveries without pictures since a person last spoke (`picturelessRounds`).
        fn pictureless_rounds(comments: &[Value]) -> i64;
        fn node_pre_review_red_message(round: i64, red: &str) -> String;
        fn node_pre_review_exhausted_reason(name: &str, red: &str) -> String;
        /// `HH:MM` in the device time zone, `it-IT`.
        fn hour_label(ms: i64) -> String;
    }
    extra {}
    extra_bridge {}
}

/// Forwards every port call as `(name, arguments)`. The answer is `{ "ok": v }`,
/// `{ "err": { message, .. } }`, `{ "absent": true }` (an optional dependency not
/// wired) or `{ "hang": true }` (a promise that never settles); `"later": true`
/// makes a future wait a turn before it answers.
#[derive(Clone)]
pub struct Bridge(Arc<Answerer>);

type Answerer = dyn Fn(&str, Vec<Value>) -> Value + Send + Sync;

impl Bridge {
    pub fn new(answer: impl Fn(&str, Vec<Value>) -> Value + Send + Sync + 'static) -> Self {
        Bridge(Arc::new(answer))
    }
    pub fn ask(&self, name: &str, args: Vec<Value>) -> Value {
        (self.0)(name, args)
    }
}

/// How a port's return type reads an answer.
pub trait FromAnswer {
    fn from_answer(answer: Value) -> Self;
}

fn ok_of<T: DeserializeOwned>(answer: &Value) -> Option<T> {
    serde_json::from_value(answer.get("ok").cloned().unwrap_or(Value::Null)).ok()
}

fn port_error(err: &Value) -> PortError {
    PortError::new(err.get("message").and_then(Value::as_str).unwrap_or_default())
}

macro_rules! plain {
    ($($t:ty),*) => {$(
        impl FromAnswer for $t {
            fn from_answer(answer: Value) -> Self {
                ok_of(&answer).unwrap_or_default()
            }
        }
    )*};
}
plain!((), bool, i64, u64, String, Value, Option<String>, Option<i64>, Option<bool>, Option<Value>, Vec<String>, Vec<(String, Value)>);

impl<T: DeserializeOwned> FromAnswer for PortResult<T> {
    fn from_answer(answer: Value) -> Self {
        if let Some(err) = answer.get("err") {
            return Err(port_error(err));
        }
        serde_json::from_value(answer.get("ok").cloned().unwrap_or(Value::Null)).map_err(|e| PortError::new(e.to_string()))
    }
}

impl<T: DeserializeOwned> FromAnswer for NodeResult<T> {
    fn from_answer(answer: Value) -> Self {
        let text = |e: serde_json::Error| NodeError { message: e.to_string(), ..Default::default() };
        if let Some(err) = answer.get("err") {
            return Err(serde_json::from_value(err.clone()).map_err(text)?);
        }
        serde_json::from_value(answer.get("ok").cloned().unwrap_or(Value::Null)).map_err(text)
    }
}

impl<R: FromAnswer + Send + 'static> FromAnswer for PortFuture<R> {
    fn from_answer(answer: Value) -> Self {
        Box::pin(async move {
            // `later`: settles on a later turn of the loop, as real I/O does.
            if answer.get("later").is_some() {
                tokio::task::yield_now().await;
            }
            if answer.get("hang").is_some() {
                std::future::pending::<()>().await;
            }
            R::from_answer(answer)
        })
    }
}

impl<R: FromAnswer + Send + 'static> FromAnswer for Option<PortFuture<R>> {
    fn from_answer(answer: Value) -> Self {
        answer.get("absent").is_none().then(|| <PortFuture<R>>::from_answer(answer))
    }
}

impl EmptyRunHost for Bridge {
    fn comments(&self, task_id: &str) -> Result<Vec<Value>, String> {
        let card = RemoteNodeHost::get_task(self, task_id);
        Ok(card.and_then(|c| c.get("comments").and_then(Value::as_array).cloned()).unwrap_or_default())
    }
    fn release_and_requeue(&self, task_id: &str) -> Result<(), String> {
        let args = json!({ "taskId": task_id, "requeue": true, "rollbackAttempt": true });
        self.release_and_emit(&args).map(drop).map_err(|e| e.message)
    }
    fn emit(&self, task: &Value) {
        RemoteNodeHost::emit(self, task);
    }
    fn update(&self, task_id: &str, actor: &str, patch: Value) -> Result<Value, String> {
        let args = json!({ "taskId": task_id, "actor": actor, "by": "dispatcher", "patch": patch });
        RemoteNodeHost::update(self, &args).map_err(|e| e.message)
    }
    fn add_service_comment(&self, task_id: &str, content: &str) -> Result<(), String> {
        let args = json!({ "taskId": task_id, "author": "system", "kind": "service", "content": content });
        self.add_comment(&args).map_err(|e| e.message)
    }
    fn settle_landed(&self, task_id: &str, reason: &str) -> Result<Option<Value>, String> {
        let answer = self.ask("settle_landed", vec![json!({ "taskId": task_id, "by": "system", "reason": reason })]);
        PortResult::<Option<Value>>::from_answer(answer).map_err(|e| e.message)
    }
    fn log(&self, message: &str, error: Option<&str>) {
        RemoteNodeHost::log(self, message, error);
    }
    fn is_thread_speech(&self, comment: &Value) -> bool {
        RemoteNodePorts::is_thread_speech(self, comment)
    }
    fn has_pending_question(&self, comments: &[Value]) -> bool {
        bool::from_answer(self.ask("has_pending_question", vec![json!(comments)]))
    }
    fn reopened_by_main_red(&self, comments: &[Value]) -> bool {
        bool::from_answer(self.ask("reopened_by_main_red", vec![json!(comments)]))
    }
    fn names_mac_only_paths(&self, text: Option<&str>, description: Option<&str>) -> bool {
        bool::from_answer(self.ask("names_mac_only_paths", vec![json!(text), json!(description)]))
    }
    fn lacks_capabilities(&self, capabilities: &Value, reported: &[String]) -> bool {
        bool::from_answer(self.ask("lacks_capabilities", vec![capabilities.clone(), json!(reported)]))
    }
    fn name_of(&self, machine_id: &str) -> Option<String> {
        RemoteNodePorts::name_of(self, machine_id)
    }
    fn has_delivery_landed(&self) -> bool {
        bool::from_answer(self.ask("has_delivery_landed", vec![]))
    }
    fn delivery_landed<'a>(&'a self, repo_path: &'a str, commit: &'a str) -> BoxFut<'a, Result<Option<bool>, String>> {
        let answer = self.ask("delivery_landed", vec![json!(repo_path), json!(commit)]);
        Box::pin(async move { PortResult::<Option<bool>>::from_answer(answer).map_err(|e| e.message) })
    }
    fn repo_path_of_task(&self, task_id: &str) -> Option<String> {
        Option::<String>::from_answer(self.ask("repo_path_of_task", vec![json!(task_id)]))
    }
    fn main_is_red<'a>(&'a self, repo_path: &'a str) -> BoxFut<'a, Result<bool, String>> {
        let answer = self.ask("main_is_red", vec![json!(repo_path)]);
        Box::pin(async move { PortResult::<bool>::from_answer(answer).map_err(|e| e.message) })
    }
    fn now_ms(&self) -> i64 {
        RemoteNodeHost::wall_ms(self)
    }
}
