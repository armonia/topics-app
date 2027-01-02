//! What comes back from a node while its run goes: the report of a paired node
//! or of Claude's cloud in one shape, its attachments, and the rules the lane
//! reads on them (stall, a person's late comment, who is speaking).

use std::future::Future;

use serde_json::{json, Value};
use topics_server_dispatcher::core::parse_iso;
use topics_server_dispatcher::ports::{PortError, PortFuture};
use topics_server_dispatcher::ports_remote::{NodeError, NodeResult};
use topics_server_fleet::api::nodes::{observe_run as observe_stall, NodeCallError, NodeRunReport, Run, RunUsage, StallWatch, NODE_STALL_MS};
use topics_server_remote_agents::cloud::api::CloudError;
use topics_server_remote_agents::cloud::node::is_cloud_base_url;
use topics_server_tasks::pure::{board_parking, board_questions};

use super::super::super::remote_agents::CloudLane;
use super::super::host_ports::on_main;
use super::RemoteNodes;

/// A node call on the server's runtime: the engine only awaits its answer, so a
/// sleeping node holds nothing but its own call.
fn on_server<T: Send + 'static>(work: impl Future<Output = NodeResult<T>> + Send + 'static) -> PortFuture<NodeResult<T>> {
    let answered = on_main(async move { Ok(work.await) });
    Box::pin(async move { answered.await.unwrap_or_else(|e: PortError| Err(plain(e.message))) })
}

fn plain(message: impl Into<String>) -> NodeError {
    NodeError { message: message.into(), ..Default::default() }
}

/// A failed call to a paired node, as the lane reads it.
pub(super) fn paired_error(error: NodeCallError) -> NodeError {
    match error {
        NodeCallError::Node(e) => NodeError {
            node: true,
            reason: serde_json::to_value(e.reason).ok().and_then(|v| v.as_str().map(str::to_string)),
            status: e.status.map(i64::from),
            message: e.message,
        },
        NodeCallError::Other(message) => plain(message),
    }
}

/// A failed call to Claude's cloud: its reason and status, never a `NodeError`.
pub(super) fn cloud_error(error: CloudError) -> NodeError {
    NodeError { node: false, reason: error.reason().map(str::to_string), status: error.status().map(i64::from), message: error.message().to_string() }
}

/// `{ baseUrl, token, runId, delegation }`, owned so that the call can leave the engine thread.
pub(super) struct Call {
    pub base_url: String,
    pub token: String,
    pub run_id: String,
    pub capability: Option<String>,
}

impl Call {
    pub(super) fn read(input: &Value) -> Call {
        let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
        Call {
            base_url: text(&input["baseUrl"]),
            token: text(&input["token"]),
            run_id: text(&input["runId"]),
            capability: input["delegation"]["capabilityId"].as_str().map(str::to_string),
        }
    }

    pub(super) fn run(&self) -> Run<'_> {
        Run { base_url: &self.base_url, token: &self.token, run_id: &self.run_id, capability: self.capability.as_deref() }
    }
}

fn cloud(lane: &RemoteNodes) -> NodeResult<std::sync::Arc<CloudLane>> {
    lane.app.services.find::<CloudLane>().ok_or_else(|| plain("not wired: server-remote-agents::cloud::node::CloudNode"))
}

fn refused<T: Send + 'static>(error: NodeError) -> PortFuture<NodeResult<T>> {
    Box::pin(async move { Err(error) })
}

pub(super) fn read_run(lane: &RemoteNodes, input: &Value) -> PortFuture<NodeResult<Value>> {
    let call = Call::read(input);
    let since = input["since"].as_str().map(str::to_string);
    if is_cloud_base_url(Some(&call.base_url)) {
        let cloud = match cloud(lane) {
            Ok(cloud) => cloud,
            Err(e) => return refused(e),
        };
        return on_server(async move {
            let report = cloud.node.read_run(&call.run_id).await.map_err(cloud_error)?;
            serde_json::to_value(report).map_err(|e| plain(e.to_string()))
        });
    }
    let Some(client) = crate::wire::fleet::node_client(&lane.app) else {
        return refused(plain("not wired: server-fleet::NodeClient"));
    };
    on_server(async move {
        let report = client.read_run(call.run(), since.as_deref()).await.map_err(paired_error)?;
        serde_json::to_value(report).map_err(|e| plain(e.to_string()))
    })
}

pub(super) fn open_runs(lane: &RemoteNodes, input: &Value) -> PortFuture<NodeResult<Vec<Value>>> {
    let call = Call::read(input);
    let Some(client) = crate::wire::fleet::node_client(&lane.app) else {
        return refused(plain("not wired: server-fleet::NodeClient"));
    };
    on_server(async move { client.open_runs(&call.base_url, &call.token).await.map_err(paired_error) })
}

pub(super) fn has_fetch_media(_lane: &RemoteNodes) -> bool {
    true
}

/// `None`: there is nothing at that path, for good.
pub(super) fn fetch_media(lane: &RemoteNodes, input: &Value) -> PortFuture<NodeResult<Option<Vec<u8>>>> {
    let call = Call::read(input);
    let path = input["path"].as_str().unwrap_or_default().to_string();
    if is_cloud_base_url(Some(&call.base_url)) {
        // The cloud's only attachments are the files of the Mac bridge, on this machine.
        let cloud = match cloud(lane) {
            Ok(cloud) => cloud,
            Err(e) => return refused(e),
        };
        return on_server(async move { Ok(cloud.node.fetch_media(&path).await) });
    }
    let Some(client) = crate::wire::fleet::node_client(&lane.app) else {
        return refused(plain("not wired: server-fleet::NodeClient"));
    };
    on_server(async move { client.fetch_media(call.run(), &path).await.map_err(paired_error) })
}

/// The report as the stall rule reads it: only what moves its fingerprint and beat.
fn run_report(report: &Value) -> NodeRunReport {
    let text = |key: &str| report[key].as_str().map(str::to_string);
    let number = |v: &Value| v.as_f64().unwrap_or(0.0);
    let usage = &report["usage"];
    NodeRunReport {
        status: text("status").unwrap_or_default(),
        dispatch_state: text("dispatchState"),
        dispatch_error: text("dispatchError"),
        comments: report["comments"].as_array().cloned().unwrap_or_default(),
        delivery_branch: text("deliveryBranch"),
        delivery_commit: text("deliveryCommit"),
        base_sha: text("baseSha"),
        stat: report["stat"].clone(),
        reason: text("reason"),
        archived: report["archived"] == Value::Bool(true),
        requires: None,
        usage: usage.is_object().then(|| RunUsage {
            tokens: number(&usage["tokens"]),
            cache_read_tokens: number(&usage["cacheReadTokens"]),
            cost_cents: number(&usage["costCents"]),
        }),
        alive_at: report["aliveAt"].as_f64(),
        doing: None,
    }
}

/// `{ watch, stalled }`; `watch` is what the slot keeps for the next poll.
pub(super) fn observe_run(_lane: &RemoteNodes, watch: &Value, report: &Value, now_ms: i64, launched_at: Option<i64>) -> Value {
    let previous = watch["fingerprint"].as_str().map(|fingerprint| StallWatch {
        fingerprint: fingerprint.to_string(),
        since: watch["since"].as_i64().unwrap_or(now_ms),
        moved: watch["moved"] == Value::Bool(true),
    });
    let (next, stalled) = observe_stall(previous.as_ref(), &run_report(report), now_ms, launched_at, NODE_STALL_MS);
    json!({ "watch": next, "stalled": stalled })
}

/// A person wrote after `briefed_at`: the run's brief does not carry it.
pub(super) fn has_late_person_comment(lane: &RemoteNodes, comments: &[Value], briefed_at: &str) -> bool {
    let Some(cut) = parse_iso(briefed_at) else { return false };
    comments.iter().any(|c| {
        // The Stop button's note is signed by the person and typed by nobody.
        is_person_speech(lane, c)
            && !board_parking::is_machine_note(c["content"].as_str().unwrap_or_default())
            && c["createdAt"].as_str().and_then(parse_iso).is_some_and(|at| at > cut)
    })
}

pub(super) fn is_person_speech(_lane: &RemoteNodes, comment: &Value) -> bool {
    board_questions::is_person_speech(comment["kind"].as_str(), comment["author"].as_str(), comment["quiet"].as_bool())
}

pub(super) fn is_thread_speech(_lane: &RemoteNodes, comment: &Value) -> bool {
    board_questions::is_thread_speech(comment["kind"].as_str())
}

#[cfg(test)]
#[path = "report_tests.rs"]
mod report_tests;
