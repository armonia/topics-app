//! The machines a card can run on, as the overflow and `dispatch-capacity` read
//! them (`overflowMachines`, `localCapabilities` and the cloud facts of
//! `server/boot/dispatcher.ts`).

use serde_json::Value;
use topics_server_dispatcher::ports::{PortFuture, PortResult};

use crate::App;

pub(in crate::wire::dispatcher) fn overflow_machines(_app: &App) -> Option<PortResult<Vec<Value>>> {
    None
}

pub(in crate::wire::dispatcher) fn local_capabilities(_app: &App) -> Option<Value> {
    None
}

pub(in crate::wire::dispatcher) fn mac_bridge_covers(_app: &App, _task: &Value, _roots: &[String]) -> Option<bool> {
    None
}

pub(in crate::wire::dispatcher) fn cloud_credit(_app: &App) -> Option<bool> {
    None
}

pub(in crate::wire::dispatcher) fn cloud_paced(_app: &App, _task: &Value) -> Option<bool> {
    None
}

pub(in crate::wire::dispatcher) fn cloud_pace_reason(_app: &App, _task: &Value) -> Option<String> {
    None
}

pub(in crate::wire::dispatcher) fn cloud_quota(_app: &App) -> Option<Value> {
    None
}

pub(in crate::wire::dispatcher) fn github_origin_of(_app: &App, _project_id: &str) -> Option<PortFuture<PortResult<bool>>> {
    None
}

pub(in crate::wire::dispatcher) fn cloud_refuses_project(_app: &App, _project_id: &str) -> Option<Value> {
    None
}
