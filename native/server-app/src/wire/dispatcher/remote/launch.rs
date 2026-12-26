//! Choosing the machine and launching a run on it.

use serde_json::{json, Value};
use topics_server_dispatcher::ports::{PortFuture, PortResult};
use topics_server_dispatcher::ports_remote::NodeResult;

use super::RemoteNodes;

pub(super) fn base_url_of(_lane: &RemoteNodes, _machine_id: &str) -> Option<String> {
    None
}

pub(super) fn token_of(_lane: &RemoteNodes, _machine_id: &str) -> Option<String> {
    None
}

pub(super) fn delegated_token_of(_lane: &RemoteNodes, _machine_id: &str, _capability_id: &str) -> Option<String> {
    None
}

pub(super) fn name_of(_lane: &RemoteNodes, _machine_id: &str) -> Option<String> {
    None
}

pub(super) fn local_machine_id(_lane: &RemoteNodes) -> Option<String> {
    None
}

pub(super) fn project_path_of(_lane: &RemoteNodes, _project_id: &str) -> Option<String> {
    None
}

pub(super) fn skips_git_identity(_lane: &RemoteNodes, _base_url: &str) -> bool {
    false
}

pub(super) fn cloud_pace_hold(_lane: &RemoteNodes, _task: &Value, _base_url: &str) -> Option<String> {
    None
}

pub(super) fn cloud_pace_release_ms(_lane: &RemoteNodes) -> i64 {
    600_000
}

pub(super) fn origin_url_of(_lane: &RemoteNodes, _project_id: &str) -> PortFuture<PortResult<Option<String>>> {
    Box::pin(async { Ok(None) })
}

pub(super) fn has_git_identity(_lane: &RemoteNodes) -> bool {
    false
}

pub(super) fn git_identity_of(_lane: &RemoteNodes, _project_id: &str) -> PortFuture<PortResult<Option<Value>>> {
    Box::pin(async { Ok(None) })
}

pub(super) fn ensure_branch_on_origin(_lane: &RemoteNodes, _project_id: &str, _branch: &str) -> Option<PortFuture<PortResult<Value>>> {
    None
}

pub(super) fn create_run_with_bundle(_lane: &RemoteNodes, _input: &Value, _project_id: &str, _branch: &str) -> Option<PortFuture<NodeResult<Option<Value>>>> {
    None
}

pub(super) fn create_run(_lane: &RemoteNodes, _input: &Value) -> PortFuture<NodeResult<Value>> {
    Box::pin(async { Err(super::node_stub()) })
}

pub(super) fn run_node_hook(_lane: &RemoteNodes, _machine_id: &str, _payload: &Value) -> PortFuture<PortResult<Value>> {
    Box::pin(async { Ok(json!({ "ok": true })) })
}

pub(super) fn assert_run_body_fits(_lane: &RemoteNodes, _body: &Value) -> NodeResult<()> {
    Ok(())
}

pub(super) fn node_run_description(_lane: &RemoteNodes, _project_id: &str, _description: &Value, _comments: &Value, _bar: &Value) -> String {
    String::new()
}

pub(super) fn carried_branch(_lane: &RemoteNodes, _task: &Value, _skip: &[String]) -> Option<String> {
    None
}
