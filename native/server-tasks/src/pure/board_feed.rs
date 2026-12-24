//! `shared/board-feed.ts`: the card without what a feed does not carry.

use serde_json::{Map, Value};

pub const FEED_OMITTED_TASK_FIELDS: [&str; 18] = [
    "chatId", "checksCommit", "claudeTaskId", "delegatedStartCapabilityId", "deployCommandAtPropose", "dispatchAttempts",
    "dispatchDeferredUntil", "dispatchWeight", "doneActor", "landingCheckedAt", "modelEffort", "previewRejected",
    "runInitiatorDeviceId", "runInitiatorPersonId", "urlProbeCheckedAt", "waitReason", "waitSince", "waitStreak",
];
pub const PROJECT_LIST_OMITTED_TASK_FIELDS: [&str; 24] = [
    "chatId", "checksCommit", "claudeTaskId", "createdSource", "delegatedStartCapabilityId", "deployCommandAtPropose",
    "dispatchDeferredUntil", "dispatchWeight", "doneActor", "landIntent", "landIntentCommit", "landingCheckedAt", "modelEffort",
    "overflowSkipMachine", "overflowSkipMachines", "pastDeliveryBranches", "previewRejected", "priorBranch", "priorCommit",
    "runInitiatorDeviceId", "runInitiatorPersonId", "urlProbeCheckedAt", "waitSince", "waitStreak",
];

fn without(task: &Map<String, Value>, omitted: &[&str]) -> Map<String, Value> {
    task.iter().filter(|(k, _)| !omitted.contains(&k.as_str())).map(|(k, v)| (k.clone(), v.clone())).collect()
}

pub fn to_feed_task(task: &Map<String, Value>) -> Map<String, Value> {
    without(task, &FEED_OMITTED_TASK_FIELDS)
}

pub fn to_project_list_task(task: &Map<String, Value>) -> Map<String, Value> {
    without(task, &PROJECT_LIST_OMITTED_TASK_FIELDS)
}
