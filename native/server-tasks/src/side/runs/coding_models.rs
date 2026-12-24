//! The run services' view of `crate::pure::task_coding_models`.

use serde_json::Value;

use crate::api::{Result, TaskError};
use crate::pure::task_coding_models as rules;

pub use rules::{available_task_models as available_models, native_model_id, ProviderEntry, ProvidersSnapshot as Snapshot};

pub fn snapshot_from(value: &Value) -> Option<Snapshot> {
    serde_json::from_value(value.clone()).ok()
}

pub fn entry<'a>(snapshot: &'a Snapshot, name: &str) -> Option<&'a ProviderEntry> {
    snapshot.providers.iter().find(|p| p.name == name)
}

pub(crate) fn pending(provider: &str, message: Option<String>) -> TaskError {
    TaskError::new("task_provider_pending", message.unwrap_or_else(|| format!("Waiting for {provider} provider discovery.")))
}

pub(crate) fn plain(message: String) -> TaskError {
    TaskError::new("internal", message)
}

/// `(provider, model)` of a card's model value.
pub fn selection(value: Option<&str>) -> (Option<String>, Option<String>) {
    let chosen = rules::task_model_selection(value);
    (chosen.provider, chosen.model)
}

/// `(name, models)` of each runtime of the task menu.
pub fn execution_options(snapshot: Option<&Snapshot>) -> Vec<(String, Vec<String>)> {
    rules::task_execution_options(snapshot).into_iter().map(|o| (o.name, o.models)).collect()
}

/// Whether `topicsRoute(true, {provider, model}, snapshot, 'task')` answers
/// `topics` (`Ok(true)`), `direct` (`Ok(false)`) or `pending` (`Err`).
pub fn routes_to_topics(provider: &str, model: Option<&str>, snapshot: Option<&Snapshot>) -> std::result::Result<bool, ()> {
    match rules::topics_route(Some(true), Some(provider), model, snapshot, rules::Scope::Task, None, None) {
        rules::TopicsRoute::Topics => Ok(true),
        rules::TopicsRoute::Direct(_) => Ok(false),
        rules::TopicsRoute::Pending => Err(()),
    }
}

pub fn provider_for_model(value: Option<&str>, snapshot: Option<&Snapshot>, topics_routing: bool) -> Result<String> {
    rules::task_provider_for_model(value, snapshot, topics_routing).map_err(|error| match error {
        rules::ProviderError::Pending { message, .. } => TaskError::new("task_provider_pending", message),
        rules::ProviderError::Unavailable(message) => plain(message),
    })
}
