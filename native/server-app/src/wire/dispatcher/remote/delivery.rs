//! The delivery of a node run: its branch, planted and checked here.

use serde_json::{json, Value};
use topics_server_dispatcher::ports::{PortFuture, PortResult};
use topics_server_dispatcher::ports_remote::NodeResult;

use super::RemoteNodes;

pub(super) fn fetch_bundle(_lane: &RemoteNodes, _input: &Value) -> PortFuture<NodeResult<Option<Vec<u8>>>> {
    Box::pin(async { Err(super::node_stub()) })
}

pub(super) fn plant_branch(_lane: &RemoteNodes, _input: &Value, _bundle: Option<Vec<u8>>) -> PortFuture<PortResult<Value>> {
    Box::pin(async { Err(super::port_stub()) })
}

pub(super) fn declares_deliver_hook(_lane: &RemoteNodes) -> bool {
    false
}

pub(super) fn run_deliver_hook(_lane: &RemoteNodes, _payload: &Value) -> PortFuture<PortResult<Value>> {
    Box::pin(async { Err(super::port_stub()) })
}

pub(super) fn node_pre_review_bounces(_lane: &RemoteNodes, _comments: &[Value]) -> i64 {
    0
}

pub(super) fn node_pre_review_red_message(_lane: &RemoteNodes, _round: i64, _red: &str) -> String {
    String::new()
}

pub(super) fn node_pre_review_exhausted_reason(_lane: &RemoteNodes, _name: &str, _red: &str) -> String {
    String::new()
}

// The delivery doors of `HostPorts` the remote lane goes through.

pub(in crate::wire::dispatcher) fn has_work_ref_check(_app: &std::sync::Arc<crate::App>) -> bool {
    false
}

pub(in crate::wire::dispatcher) fn work_ref_before_review(_app: &std::sync::Arc<crate::App>, _task_id: &str, _branch: &str) -> Option<PortFuture<PortResult<Option<String>>>> {
    None
}

pub(in crate::wire::dispatcher) fn measure_delivery(_app: &std::sync::Arc<crate::App>, _task_id: &str) -> Option<PortFuture<PortResult<()>>> {
    None
}

pub(in crate::wire::dispatcher) fn prove_delivery(_app: &std::sync::Arc<crate::App>, _task_id: &str, _branch: &str) -> Option<PortFuture<PortResult<Option<String>>>> {
    None
}

pub(in crate::wire::dispatcher) fn has_publish_delivery(_app: &std::sync::Arc<crate::App>) -> bool {
    false
}

pub(in crate::wire::dispatcher) fn publish_delivery(_app: &std::sync::Arc<crate::App>, _task_id: &str) -> Option<PortFuture<PortResult<Option<String>>>> {
    None
}

pub(in crate::wire::dispatcher) fn has_measure_red(_app: &std::sync::Arc<crate::App>) -> bool {
    false
}

pub(in crate::wire::dispatcher) fn measure_ceiling_ms(_app: &std::sync::Arc<crate::App>) -> Option<i64> {
    None
}

pub(in crate::wire::dispatcher) fn measure_delivery_red(
    _app: &std::sync::Arc<crate::App>,
    _task_id: &str,
    _wait_ceiling_ms: i64,
    _on_slot: Box<dyn FnOnce() + Send>,
) -> PortFuture<PortResult<Value>> {
    Box::pin(async { Ok(Value::Null) })
}
