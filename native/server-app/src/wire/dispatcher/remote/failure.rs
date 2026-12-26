//! A node that fails or refuses, and the cloud limits.

use serde_json::{json, Value};
use topics_server_dispatcher::ports::{PortFuture, PortResult};
use topics_server_dispatcher::ports_remote::NodeResult;

use super::RemoteNodes;

pub(super) fn cancel_run(_lane: &RemoteNodes, _input: &Value) -> PortFuture<NodeResult<()>> {
    Box::pin(async { Err(super::node_stub()) })
}

pub(super) fn block_cloud_account(_lane: &RemoteNodes, _account: &str, _why: &str, _until_ms: i64) -> PortResult<bool> {
    Ok(false)
}

pub(super) fn breaker_open_until(_lane: &RemoteNodes, _which: &str, _machine_id: &str) -> Option<i64> {
    None
}

pub(super) fn breaker_alive(_lane: &RemoteNodes, _which: &str, _machine_id: &str) -> bool {
    false
}

pub(super) fn breaker_failure(_lane: &RemoteNodes, _which: &str, _machine_id: &str) {
    ()
}

pub(super) fn breaker_success(_lane: &RemoteNodes, _which: &str, _machine_id: &str) {
    ()
}

pub(super) fn parse_cloud_weekly_limit(_lane: &RemoteNodes, _text: &str) -> Option<Value> {
    None
}

pub(super) fn set_provider_hold(_lane: &RemoteNodes, _input: &Value) -> PortResult<()> {
    Ok(())
}

pub(super) fn is_model_unavailable(_lane: &RemoteNodes, _why: &str) -> bool {
    false
}

pub(super) fn hour_label(_lane: &RemoteNodes, _ms: i64) -> String {
    String::new()
}
