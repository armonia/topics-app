//! What comes back from a node while its run goes.

use serde_json::{json, Value};
use topics_server_dispatcher::ports::{PortFuture, PortResult};
use topics_server_dispatcher::ports_remote::NodeResult;

use super::RemoteNodes;

pub(super) fn read_run(_lane: &RemoteNodes, _input: &Value) -> PortFuture<NodeResult<Value>> {
    Box::pin(async { Err(super::node_stub()) })
}

pub(super) fn has_fetch_media(_lane: &RemoteNodes) -> bool {
    false
}

pub(super) fn fetch_media(_lane: &RemoteNodes, _input: &Value) -> PortFuture<NodeResult<Option<Vec<u8>>>> {
    Box::pin(async { Err(super::node_stub()) })
}

pub(super) fn observe_run(_lane: &RemoteNodes, _watch: &Value, _report: &Value, _now_ms: i64, _launched_at: Option<i64>) -> Value {
    Value::Null
}

pub(super) fn has_late_person_comment(_lane: &RemoteNodes, _comments: &[Value], _briefed_at: &str) -> bool {
    false
}

pub(super) fn is_person_speech(_lane: &RemoteNodes, _comment: &Value) -> bool {
    false
}

pub(super) fn is_thread_speech(_lane: &RemoteNodes, _comment: &Value) -> bool {
    false
}
