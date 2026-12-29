//! A node that fails or refuses, and the cloud limits: the cancel of a run, the
//! two breakers, the cloud's weekly wall and the words about them.
//!
//! Nothing here waits on the engine thread for a node: the only call that leaves
//! this machine runs on the server's runtime, under a deadline.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_agents_around::agents::wake_breaker::{node_own_beat, Liveness, WakeBreaker};
use topics_server_core::js;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_dispatcher::ports::{PortError, PortFuture, PortResult};
use topics_server_dispatcher::ports_remote::{NodeError, NodeResult};
use topics_server_fleet::nodes::client::{NodeCallError, Run};
use topics_server_remote_agents::cloud::node::is_cloud_base_url;
use topics_server_shared::server::device_time_zone::{clock_hm, device_time_zone};
use topics_server_shared::server::provider_hold::{HoldRequest, ProviderHolds};

use super::super::engine_ports::{lock, EngineState};
use super::RemoteNodes;
use crate::wire::remote_agents::CloudLane;
use crate::App;

/// The longest a cancel is waited for. The paired client gives up by itself
/// after 15 s; the cloud may also read a login before its own call.
const CANCEL_BOUND: Duration = Duration::from_secs(30);

fn unsent(message: impl Into<String>) -> NodeError {
    NodeError { message: message.into(), ..Default::default() }
}

fn unreachable_node(message: impl Into<String>) -> NodeError {
    NodeError { node: true, reason: Some("unreachable".into()), status: None, message: message.into() }
}

fn paired_error(error: NodeCallError) -> NodeError {
    match error {
        NodeCallError::Node(e) => NodeError {
            node: true,
            reason: serde_json::to_value(e.reason).ok().and_then(|r| r.as_str().map(str::to_string)),
            status: e.status.map(i64::from),
            message: e.message,
        },
        NodeCallError::Other(message) => unsent(message),
    }
}

/// `remoteNodeRoad.cancelRun`: Claude's cloud answers on the sessions API, a
/// paired Topics on its node routes.
pub(super) fn cancel_run(lane: &RemoteNodes, input: &Value) -> PortFuture<NodeResult<()>> {
    let app = lane.app.clone();
    let text = |key: &str| input[key].as_str().unwrap_or_default().to_string();
    let (base_url, token, run_id) = (text("baseUrl"), text("token"), text("runId"));
    let capability = input["delegation"]["capabilityId"].as_str().map(str::to_string);
    let runtime = app.services.get::<EngineState>().runtime.get().cloned();
    Box::pin(async move {
        let call = async move {
            if is_cloud_base_url(Some(&base_url)) {
                let cloud = app.services.find::<CloudLane>().ok_or_else(|| unsent("the Claude cloud is off on this server"))?;
                cloud.node.cancel_run(&run_id).await.map_err(|e| NodeError {
                    node: e.reason().is_some() || e.status().is_some(),
                    reason: e.reason().map(str::to_string),
                    status: e.status().map(i64::from),
                    message: e.message().to_string(),
                })
            } else {
                let client = crate::wire::fleet::node_client(&app).ok_or_else(|| unsent("no node client on this server"))?;
                let run = Run { base_url: &base_url, token: &token, run_id: &run_id, capability: capability.as_deref() };
                client.cancel_run(run).await.map_err(paired_error)
            }
        };
        let bounded = async move {
            tokio::time::timeout(CANCEL_BOUND, call)
                .await
                .unwrap_or_else(|_| Err(unreachable_node(format!("cancel run: no answer in {} s", CANCEL_BOUND.as_secs()))))
        };
        match runtime {
            Some(runtime) => runtime.spawn(bounded).await.unwrap_or_else(|e| Err(unsent(e.to_string()))),
            None => bounded.await,
        }
    })
}

/// `remoteNodeRoad.answerRun`: a cloud session has no road for an answer into its live run.
pub(super) fn answer_run(lane: &RemoteNodes, input: &Value) -> PortFuture<NodeResult<String>> {
    let app = lane.app.clone();
    let text = |key: &str| input[key].as_str().unwrap_or_default().to_string();
    let (base_url, token, run_id, answers) = (text("baseUrl"), text("token"), text("runId"), input["answers"].clone());
    let runtime = app.services.get::<EngineState>().runtime.get().cloned();
    Box::pin(async move {
        if is_cloud_base_url(Some(&base_url)) {
            return Ok("no_road".to_string());
        }
        let call = async move {
            let client = crate::wire::fleet::node_client(&app).ok_or_else(|| unsent("no node client on this server"))?;
            let run = Run { base_url: &base_url, token: &token, run_id: &run_id, capability: None };
            client.answer_run(run, &answers).await.map(str::to_string).map_err(paired_error)
        };
        match runtime {
            Some(runtime) => runtime.spawn(call).await.unwrap_or_else(|e| Err(unsent(e.to_string()))),
            None => call.await,
        }
    })
}

/// True = another login can still launch.
pub(super) fn block_cloud_account(lane: &RemoteNodes, account: &str, why: &str, until_ms: i64) -> PortResult<bool> {
    let cloud = lane.app.services.find::<CloudLane>();
    Ok(cloud.is_some_and(|cloud| cloud.node.block_account_for_week(account, why, until_ms)))
}

/// The node's own last beat (the health probe writes it); the cloud row is
/// written by this server, so it proves nothing.
fn node_beat(lane: &RemoteNodes) -> Liveness {
    let db = lane.app.ctx.db.clone();
    Arc::new(move |machine_id: &str| {
        let row = db.read_blocking(|c| {
            c.query_row("SELECT base_url, last_heartbeat_at FROM machines WHERE id = ?", [machine_id], |r| {
                Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?))
            })
            .optional()
        });
        let (base_url, beat) = row.ok().flatten()?;
        node_own_beat(base_url.as_deref(), beat.as_deref(), |u| is_cloud_base_url(Some(u)))
    })
}

/// At boot: a breaker read back from disk yields to the node's beat at once,
/// not only after the remote lane first asked about it.
pub(in crate::wire::dispatcher) fn watch_breakers(app: &Arc<App>) {
    let lane = RemoteNodes { app: app.clone() };
    let state = app.services.get::<EngineState>();
    lock(&state.wake_breaker).use_liveness(Some(node_beat(&lane)));
    lock(&state.hang_breaker).use_liveness(Some(node_beat(&lane)));
    lock(&state.wake_probe).use_liveness(Some(node_beat(&lane)));
}

/// `wake` or `hang`, with the liveness an open window yields to.
fn breaker<T>(lane: &RemoteNodes, which: &str, f: impl FnOnce(&mut WakeBreaker) -> T) -> T {
    let state = lane.app.services.get::<EngineState>();
    let beat = node_beat(lane);
    let mut breaker = lock(if which == "hang" { &state.hang_breaker } else { &state.wake_breaker });
    breaker.use_liveness(Some(beat));
    f(&mut breaker)
}

pub(super) fn breaker_open_until(lane: &RemoteNodes, which: &str, machine_id: &str) -> Option<i64> {
    breaker(lane, which, |b| b.open_until(machine_id)).map(|at| at as i64)
}

pub(super) fn breaker_alive(lane: &RemoteNodes, which: &str, machine_id: &str) -> bool {
    breaker(lane, which, |b| b.alive(machine_id))
}

pub(super) fn breaker_failure(lane: &RemoteNodes, which: &str, machine_id: &str) {
    breaker(lane, which, |b| b.failure(machine_id));
}

pub(super) fn breaker_success(lane: &RemoteNodes, which: &str, machine_id: &str) {
    breaker(lane, which, |b| b.success(machine_id));
}

/// `{ reason, untilMs }` when the text is the cloud's weekly wall.
pub(super) fn parse_cloud_weekly_limit(_lane: &RemoteNodes, text: &str) -> Option<Value> {
    let (until, reason) = topics_server_metering::api::parse_cloud_weekly_limit(text, js::now_ms() as f64)?;
    Some(json!({ "reason": reason, "untilMs": until as i64 }))
}

pub(super) fn set_provider_hold(lane: &RemoteNodes, input: &Value) -> PortResult<()> {
    let holds = lane.app.services.find::<ProviderHolds>().ok_or_else(|| PortError::new("not wired: server-shared::ProviderHolds"))?;
    let until_ms = input["untilMs"].as_f64().ok_or_else(|| PortError::new("provider hold: no untilMs"))?;
    let hold = HoldRequest {
        until_ms,
        window: input["window"].as_str().unwrap_or("usage_limit"),
        reason: input["reason"].as_str().unwrap_or_default(),
        provider: input["provider"].as_str(),
    };
    holds.set_provider_hold(hold, holds.now());
    Ok(())
}

pub(super) fn is_model_unavailable(_lane: &RemoteNodes, why: &str) -> bool {
    topics_server_capacity::api::is_model_unavailable(Some(why))
}

/// `HH:MM` in the zone the person is in.
pub(super) fn hour_label(lane: &RemoteNodes, ms: i64) -> String {
    let settings = lane.app.ctx.db.read_blocking(|c| Ok(topics_server_shared::api::get_app_settings(c))).unwrap_or_default();
    let zone = device_time_zone(&settings, &topics_server_shared::api::process_env());
    clock_hm(ms, &zone).or_else(|_| clock_hm(ms, "UTC")).unwrap_or_default()
}

#[cfg(test)]
#[path = "failure_tests.rs"]
mod tests;
