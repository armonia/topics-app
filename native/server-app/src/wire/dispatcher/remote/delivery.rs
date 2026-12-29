//! The delivery of a node run: its branch, planted and checked here.
//!
//! `fetch_bundle` and `plant_branch` bring the branch into the project's
//! checkout. Git runs on threads of its own: the engine only awaits the answers.
//! What follows is the land desk's (`landing/node_delivery.rs`): the checks before
//! review, the push to origin, the CI and the measure of the delivered commit.
//!
//! Not wired, and said on the card when it matters: the visual proof of a node
//! delivery (no preview of a lent worktree).

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_dispatcher::ports::{PortError, PortFuture, PortResult, TaskStore};
use topics_server_dispatcher::ports_remote::{NodeError, NodeResult};
use topics_server_remote_agents::cloud::node::{is_cloud_base_url, BundleResult as CloudBundle};
use topics_server_shared::services::cloud_visual_proof;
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
            BundleResult::Empty { .. } => Ok(None),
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

/// `picturelessRounds` over the card's thread, a person's word read as the board reads it.
pub(in crate::wire::dispatcher) fn pictureless_rounds(app: &App, comments: &[Value]) -> i64 {
    let Some(words) = app.services.find::<SharedPorts>() else {
        eprintln!("[node-delivery] not wired: server-app::wire::shared::SharedPorts (rounds without pictures are not counted)");
        // As if one was spent: an uncounted round must not repeat for ever.
        return 1;
    };
    let person = |c: &Value| serde_json::from_value::<RedBounceComment>(c.clone()).is_ok_and(|row| red_bounce::is_person_word(&*words, &row));
    cloud_visual_proof::pictureless_rounds(comments, &person) as i64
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
