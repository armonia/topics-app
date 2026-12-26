//! The delivery of a node run: its branch, planted and checked here.
//!
//! `fetch_bundle` and `plant_branch` bring the branch into the project's
//! checkout; then, before review, the `Req:`/`Change:` and merge checks and the
//! push of the branch to origin. Git and `gh` run on threads of their own: the
//! engine only awaits the answers.
//!
//! The board's review checks run on a throwaway checkout of the delivered
//! commit (`LandingDesk`): a red of its own sends the card back to its agent.
//!
//! Not wired, and said on the card when it matters: the visual proof of a node
//! delivery (no preview of a lent worktree).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_agents_around::ports::{GitOutput, WorkRefRunner};
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_dispatcher::ports::{PortError, PortFuture, PortResult, TaskStore};
use topics_server_dispatcher::ports_remote::{NodeError, NodeResult};
use topics_server_fleet::api::nodes::is_node_mirror;
use topics_server_landing::github::node_delivery_meter::BeforeReview;
use topics_server_remote_agents::cloud::node::{is_cloud_base_url, BundleResult as CloudBundle};
use topics_server_shared::services::lifecycle_hooks::LifecycleHooks;
use topics_server_shared::services::red_bounce::{self, RedBounceComment};

use super::super::super::landing::LandingDesk;
use super::super::super::remote_agents::CloudLane;
use super::super::super::shared::SharedPorts;
use super::super::engine_ports::EngineState;
use super::super::host_ports::{on_main, on_thread};
use super::super::DispatcherHost;
use super::report::{cloud_error, paired_error, Call};
use super::RemoteNodes;
use crate::App;

/// The head of the note of a delivery with no visual proof (`node-delivery-proof.ts`).
const NO_PROOF_NOTE: &str = "Prova visiva D20: non scritta (consegna dal nodo)."; // allow-italian: card thread text

fn plain(message: impl Into<String>) -> NodeError {
    NodeError { message: message.into(), ..Default::default() }
}

/// A node call on the server's runtime: the engine only awaits its answer.
fn on_server<T: Send + 'static>(work: impl std::future::Future<Output = NodeResult<T>> + Send + 'static) -> PortFuture<NodeResult<T>> {
    let answered = on_main(async move { Ok(work.await) });
    Box::pin(async move { answered.await.unwrap_or_else(|e: PortError| Err(plain(e.message))) })
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn card(app: &Arc<App>, task_id: &str) -> Option<Value> {
    let found = DispatcherHost { app: app.clone() }.get(task_id, None).map_err(|e| eprintln!("[node-delivery] card {task_id}: {e}"));
    found.ok().flatten().filter(|f| f["task"].is_object())
}

/// The checkout of the card's project on this machine; the card carries its board id.
fn repo_of(app: &Arc<App>, project_id: &str) -> Option<PathBuf> {
    struct Ids;
    impl topics_server_shared::ports::BoardIds for Ids {
        fn project_id_for_path(&self, path: &str) -> String {
            topics_server_tasks::pure::board_base::project_id_for_path(path)
        }
    }
    let found = app.ctx.db.read_blocking(|c| {
        Ok(topics_server_shared::api::project_path_of_any_id(
            c,
            &Ids,
            |store_id| c.query_row("SELECT path FROM projects WHERE id = ?1", [store_id], |r| r.get(0)).ok(),
            project_id,
        ))
    });
    found.ok().flatten().filter(|p| !p.is_empty()).map(PathBuf::from)
}

fn note(app: &Arc<App>, task_id: &str, content: &str, replaces: Option<&str>) {
    let mut args = json!({ "taskId": task_id, "author": "system", "kind": "service", "content": content });
    if let Some(replaces) = replaces {
        args["replaces"] = json!(replaces);
    }
    // The card's frame is published from the writing thread, which needs a runtime.
    let runtime = app.services.get::<EngineState>().runtime.get().cloned();
    let _entered = runtime.as_ref().map(tokio::runtime::Handle::enter);
    if let Err(err) = (DispatcherHost { app: app.clone() }).add_comment(args) {
        eprintln!("[node-delivery] note on {task_id} not written: {err}");
    }
}

fn board_settings(app: &Arc<App>, project_id: &str) -> Value {
    let read = DispatcherHost { app: app.clone() }.get_board_settings(project_id);
    read.unwrap_or_else(|e| {
        eprintln!("[node-delivery] board settings of {project_id}: {e}");
        json!({})
    })
}

fn desk(app: &App) -> Option<Arc<LandingDesk>> {
    app.services.find::<LandingDesk>()
}

fn no_desk() -> PortError {
    PortError::new("not wired: server-landing::LandingDesk")
}

// --- the branch -----------------------------------------------------------

/// `None`: the run had no commits to send.
pub(super) fn fetch_bundle(lane: &RemoteNodes, input: &Value) -> PortFuture<NodeResult<Option<Vec<u8>>>> {
    let call = Call::read(input);
    if is_cloud_base_url(Some(&call.base_url)) {
        let Some(cloud) = lane.app.services.find::<CloudLane>() else {
            return Box::pin(async { Err(plain("not wired: server-remote-agents::cloud::node::CloudNode")) });
        };
        // The cloud builds the bundle with git on this machine.
        return on_server(async move {
            let built = tokio::task::spawn_blocking(move || cloud.node.fetch_bundle(&call.run_id)).await;
            match built.map_err(|e| plain(e.to_string()))?.map_err(cloud_error)? {
                CloudBundle::Empty => Ok(None),
                CloudBundle::Bytes(bytes) => Ok(Some(bytes)),
            }
        });
    }
    let Some(client) = crate::wire::fleet::node_client(&lane.app) else {
        return Box::pin(async { Err(plain("not wired: server-fleet::NodeClient")) });
    };
    on_server(async move {
        use topics_server_fleet::api::nodes::BundleResult;
        match client.fetch_bundle(call.run()).await.map_err(paired_error)? {
            BundleResult::Empty => Ok(None),
            BundleResult::Bytes(bytes) => Ok(Some(bytes)),
        }
    })
}

/// `{ planted, commit, commitCount, reason }` (`node-branch-plant.ts`).
pub(super) fn plant_branch(lane: &RemoteNodes, input: &Value, bundle: Option<Vec<u8>>) -> PortFuture<PortResult<Value>> {
    let app = lane.app.clone();
    let owned = |key: &str| text(input, key).map(str::to_string);
    let (project_id, branch, base) = (owned("projectId"), owned("branch"), owned("baseSha"));
    on_thread(move || {
        let desk = desk(&app).ok_or_else(no_desk)?;
        let repo = project_id.and_then(|id| repo_of(&app, &id));
        let planted = topics_server_worktrees::branches::plant_branch(
            &desk.host,
            repo.as_deref(),
            branch.as_deref().unwrap_or_default(),
            base.as_deref(),
            bundle.as_deref().unwrap_or_default(),
        );
        serde_json::to_value(planted).map_err(|e| PortError::new(e.to_string()))
    })
}

// --- the checks before review ---------------------------------------------

struct WorkRef {
    root: PathBuf,
}

impl WorkRefRunner for WorkRef {
    fn git(&self, cwd: &Path, args: &[&str]) -> GitOutput {
        let out = topics_server_worktrees::api::git(cwd, args);
        GitOutput { code: out.code, stdout: out.stdout, stderr: out.stderr }
    }
    fn spec_flow_cli(&self) -> Option<PathBuf> {
        topics_server_agents_around::services::work_ref_gate::spec_flow_cli(&self.root)
    }
    fn run_check(&self, cli: &Path, worktree: &Path, base: &str) -> topics_server_agents_around::services::work_ref_gate::BoundedOutput {
        use topics_server_agents_around::services::work_ref_gate::BoundedOutput;
        let cli = cli.to_string_lossy();
        let argv = ["bun", &cli, "check-work-ref", "--base", base];
        let options = topics_server_files::exec::Run {
            cwd: Some(worktree.to_path_buf()),
            env: vec![("GIT_TERMINAL_PROMPT".into(), "0".into()), ("NO_COLOR".into(), "1".into())],
            stdin: None,
        };
        match topics_server_files::exec::run(&argv, options, topics_server_files::exec::QUERY) {
            Ok(out) => BoundedOutput { spawn_failed: false, timed_out: out.timed_out, exit_code: out.code, stdout: out.stdout, stderr: out.stderr },
            Err(error) => {
                eprintln!("[node-delivery] the work-ref check did not run: {error:?}");
                BoundedOutput { spawn_failed: true, ..Default::default() }
            }
        }
    }
}

pub(in crate::wire::dispatcher) fn has_work_ref_check(app: &Arc<App>) -> bool {
    desk(app).is_some()
}

/// `conflict = ai`: the send back is counted, three rounds since a person last
/// spoke at most (`delivery-conflict-gate.ts`, `conflict-step.ts`).
fn conflict_round(app: &Arc<App>, task_id: &str, comments: &[Value], commit: &str, ask_after: bool) -> bool {
    let Some(words) = app.services.find::<SharedPorts>() else { return true };
    let since = comments
        .iter()
        .filter_map(|c| serde_json::from_value::<RedBounceComment>(c.clone()).ok().filter(|row| red_bounce::is_person_word(&*words, row)).and_then(|_| text(c, "createdAt")))
        .max()
        .unwrap_or("")
        .to_string();
    let (task_id, commit) = (task_id.to_string(), commit.to_string());
    let written = DispatcherHost { app: app.clone() }.write_db(move |c| {
        let fail = |e: topics_server_core::rusqlite::Error| PortError::new(e.to_string());
        let rounds: i64 = c
            .query_row("SELECT count(*) FROM card_step_log WHERE card_id = ?1 AND step = 'conflict_round' AND at > ?2", [&task_id, &since], |r| r.get(0))
            .map_err(fail)?;
        if rounds >= 3 {
            return Ok(false);
        }
        let now = topics_server_core::js::iso_time(topics_server_core::js::now_ms());
        let add = "INSERT INTO card_step_log (card_id, step, owner, actor, quote, at) VALUES (?1, ?2, ?3, 'system', ?4, ?5)";
        c.execute(add, topics_server_core::rusqlite::params![task_id, "conflict_round", None::<String>, commit, now]).map_err(fail)?;
        if ask_after {
            c.execute(add, topics_server_core::rusqlite::params![task_id, "conflict_by_ai", "ai_ask", None::<String>, now]).map_err(fail)?;
        }
        Ok(true)
    });
    written.unwrap_or_else(|e| {
        eprintln!("[node-delivery] conflict round not recorded: {e}");
        true
    })
}

/// The refusal for the move to review; `None` lets the delivery go on.
pub(in crate::wire::dispatcher) fn work_ref_before_review(app: &Arc<App>, task_id: &str, branch: &str) -> Option<PortFuture<PortResult<Option<String>>>> {
    let desk = desk(app)?;
    let (app, task_id, branch) = (app.clone(), task_id.to_string(), branch.to_string());
    Some(on_thread(move || {
        let Some(found) = card(&app, &task_id) else { return Ok(None) };
        let project_id = text(&found["task"], "projectId").unwrap_or_default().to_string();
        let Some(repo) = repo_of(&app, &project_id) else { return Ok(None) };
        let runner = WorkRef { root: app.root.clone() };
        let missing = topics_server_agents_around::api::work_ref_refusal_for_branch(&runner, &repo, &branch).map_err(|e| PortError::new(e.to_string()))?;
        if missing.is_some() {
            return Ok(missing);
        }
        let auto_merge = board_settings(&app, &project_id)["dispatchAutoMerge"] == Value::Bool(true);
        let owner = app
            .ctx
            .db
            .read_blocking(|c| Ok(topics_server_core::step_owners::card_owners(c, &task_id, auto_merge).map(|o| o.conflict).ok()))
            .ok()
            .flatten()
            .unwrap_or_else(|| "ai".into());
        // A conflict that is a person's enters review and says so.
        if owner == "person" {
            return Ok(None);
        }
        let repo_text = repo.to_string_lossy().into_owned();
        let refusal = topics_server_landing::history::delivery_conflict_gate::conflict_refusal_for_branch(
            desk.runner().as_ref(),
            &desk.host,
            &repo_text,
            &branch,
        );
        let Some(refusal) = refusal else { return Ok(None) };
        let tip = topics_server_worktrees::api::git(&repo, &["rev-parse", "--verify", "--quiet", &format!("{branch}^{{commit}}")]);
        let commit = Some(tip.stdout.trim()).filter(|s| !s.is_empty()).unwrap_or(&branch);
        let comments = found["comments"].as_array().cloned().unwrap_or_default();
        Ok(conflict_round(&app, &task_id, &comments, commit, owner == "ai_ask").then_some(refusal))
    }))
}

pub(in crate::wire::dispatcher) fn has_publish_delivery(app: &Arc<App>) -> bool {
    desk(app).is_some()
}

/// The card's branch on origin with its draft pull request
/// (`publish-card-branch.ts`); `Some` = why the delivery cannot enter review.
fn publish(app: &Arc<App>, desk: &LandingDesk, task_id: &str) -> Option<String> {
    let found = card(app, task_id)?;
    let task = &found["task"];
    // A node's mirror of another board's card is published by its origin.
    if is_node_mirror(text(task, "claudeTaskId")) {
        return None;
    }
    let (branch, commit) = (text(task, "deliveryBranch"), text(task, "deliveryCommit"));
    let repo = text(task, "projectId").and_then(|id| repo_of(app, id));
    let (Some(branch), Some(repo)) = (branch, repo) else {
        return (branch.is_some() || commit.is_some()).then(|| {
            "the branch of this delivery cannot be found in any checkout: publish the work under the card's own branch name, THEN set status='review'".to_string()
        });
    };
    let repo = repo.to_string_lossy().into_owned();
    if topics_server_shared::server::quiet_mode::is_quiet_mode(&topics_server_shared::api::process_env()) {
        return Some(format!("quiet mode: the branch `{branch}` is not pushed to origin"));
    }
    let mode = app
        .ctx
        .db
        .read_blocking(|c| c.query_row("SELECT publish_mode FROM projects WHERE path = ?1", [&repo], |r| r.get::<_, Option<String>>(0)).optional());
    let mode = match mode {
        Ok(mode) => mode.flatten().unwrap_or_else(|| "github".into()),
        Err(error) => return Some(format!("the publish mode of the project cannot be read: {error}")),
    };
    let outcome = desk.publish_delivery(&repo, branch, &mode, commit, task_id);
    if let Some(url) = outcome.pull_request_url.filter(|u| !u.is_empty()) {
        note(app, task_id, &format!("Pull request: {url}"), Some("Pull request:"));
    }
    outcome.refusal
}

pub(in crate::wire::dispatcher) fn publish_delivery(app: &Arc<App>, task_id: &str) -> Option<PortFuture<PortResult<Option<String>>>> {
    let desk = desk(app)?;
    let (app, task_id) = (app.clone(), task_id.to_string());
    Some(on_thread(move || Ok(publish(&app, &desk, &task_id))))
}

// --- not wired -------------------------------------------------------------

/// No preview of a lent worktree here: a branch that needs a visual proof says
/// on the card that it has none.
pub(in crate::wire::dispatcher) fn prove_delivery(app: &Arc<App>, task_id: &str, branch: &str) -> Option<PortFuture<PortResult<Option<String>>>> {
    let (app, task_id, branch) = (app.clone(), task_id.to_string(), branch.to_string());
    Some(on_thread(move || {
        let Some(found) = card(&app, &task_id) else { return Ok(None) };
        let Some(repo) = text(&found["task"], "projectId").and_then(|id| repo_of(&app, id)) else { return Ok(None) };
        let base = topics_server_review::evidence::api::proof_base_ref(text(&found["task"], "baseBranch"));
        let changed = topics_server_worktrees::api::git(&repo, &["diff", "--name-only", &format!("{base}...refs/heads/{branch}")]);
        // An unreadable diff is said too: nobody can tell the proof was not due.
        if !changed.ok() || changed.stdout.lines().any(|f| f.ends_with(".tsx")) {
            let why = "not wired: server-review previews of a lent worktree";
            eprintln!("[node-delivery] {task_id}: no visual proof, {why}");
            note(&app, &task_id, &format!("{NO_PROOF_NOTE} Questo server non sa avviare l'anteprima di un ramo consegnato da un nodo."), Some(NO_PROOF_NOTE)); // allow-italian: card thread text
        }
        Ok(None)
    }))
}

// --- the board's checks ------------------------------------------------------

pub(in crate::wire::dispatcher) fn has_measure_red(app: &Arc<App>) -> bool {
    desk(app).is_some()
}

pub(in crate::wire::dispatcher) fn measure_ceiling_ms(_app: &Arc<App>) -> Option<i64> {
    None
}

/// The measure runs for as long as the checks do: on a blocking thread of the
/// server's runtime, which the gate inside it needs.
fn on_blocking<T: Send + 'static>(work: impl FnOnce() -> PortResult<T> + Send + 'static) -> PortFuture<PortResult<T>> {
    on_main(async move { tokio::task::spawn_blocking(work).await.map_err(|e| PortError::new(e.to_string()))? })
}

/// `null` green (or a board with no checks), a string the red the agent reads,
/// `false` not measured. A verdict is written on the card only by the gate.
pub(in crate::wire::dispatcher) fn measure_delivery_red(
    app: &Arc<App>,
    task_id: &str,
    wait_ceiling_ms: i64,
    on_slot: Box<dyn FnOnce() + Send>,
) -> PortFuture<PortResult<Value>> {
    let Some(desk) = desk(app) else {
        return Box::pin(async { Ok(Value::Bool(false)) });
    };
    let task_id = task_id.to_string();
    let ceiling = std::time::Duration::from_millis(u64::try_from(wait_ceiling_ms).unwrap_or(0));
    on_blocking(move || {
        let answer = desk.measure_node_delivery_before_review(&task_id, on_slot, ceiling).map_err(PortError::new)?;
        Ok(match answer {
            BeforeReview::Pass => Value::Null,
            BeforeReview::Red(red) => Value::String(red),
            BeforeReview::NotMeasured => Value::Bool(false),
        })
    })
}

/// The measure of a card already in review, then its offer to the automatic land.
pub(in crate::wire::dispatcher) fn measure_delivery(app: &Arc<App>, task_id: &str) -> Option<PortFuture<PortResult<()>>> {
    let desk = desk(app)?;
    let task_id = task_id.to_string();
    Some(on_blocking(move || desk.measure_node_delivery(&task_id).map_err(PortError::new)))
}

// --- the user's hook and the pre-review refusals ----------------------------

pub(super) fn declares_deliver_hook(lane: &RemoteNodes) -> bool {
    match lane.app.services.find::<LifecycleHooks>() {
        Some(hooks) => hooks.declares("task-deliver"),
        None => {
            eprintln!("[node-delivery] not wired: server-shared::LifecycleHooks (no task-deliver hook runs)");
            false
        }
    }
}

/// `{ ok, reason? }`.
pub(super) fn run_deliver_hook(lane: &RemoteNodes, payload: &Value) -> PortFuture<PortResult<Value>> {
    let Some(hooks) = lane.app.services.find::<LifecycleHooks>() else {
        return Box::pin(async { Err(PortError::new("not wired: server-shared::LifecycleHooks")) });
    };
    let payload = payload.as_object().cloned().unwrap_or_default();
    on_main(async move {
        let outcome = hooks.run("task-deliver", &payload).await;
        Ok(json!({ "ok": outcome.ok, "reason": outcome.reason }))
    })
}

pub(super) fn node_pre_review_bounces(lane: &RemoteNodes, comments: &[Value]) -> i64 {
    let Some(words) = lane.app.services.find::<SharedPorts>() else {
        eprintln!("[node-delivery] not wired: server-app::wire::shared::SharedPorts (refusals before review are not counted)");
        // Spent: an uncounted red must not bounce for ever.
        return red_bounce::MAX_AUTO_BOUNCES as i64;
    };
    let rows: Vec<RedBounceComment> = comments.iter().filter_map(|c| serde_json::from_value(c.clone()).ok()).collect();
    red_bounce::node_pre_review_bounces(&*words, &rows) as i64
}

pub(super) fn node_pre_review_red_message(_lane: &RemoteNodes, round: i64, red: &str) -> String {
    red_bounce::node_pre_review_red_message(usize::try_from(round).unwrap_or(0), red)
}

pub(super) fn node_pre_review_exhausted_reason(_lane: &RemoteNodes, name: &str, red: &str) -> String {
    red_bounce::node_pre_review_exhausted_reason(name, red)
}

#[cfg(test)]
#[path = "delivery_tests.rs"]
mod tests;
