//! Which selection a launch really runs, once the free-models rule has spoken
//! (`task-dispatcher-free.ts`).

use serde::Serialize;
use serde_json::Value;

use crate::ports_helpers::FreeRules;

use topics_server_shared::shared::free_models::FREE_RUNTIME;
const DEFAULT_FREE_MODEL: &str = "free-auto";

pub struct FreeSelectionInput<'a> {
    pub project_id: &'a str,
    pub text: &'a str,
    pub description: Option<&'a str>,
    pub model: Option<&'a str>,
    pub board_model: Option<&'a str>,
    pub board_path: Option<&'a str>,
    pub comments: &'a [Value],
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FreeSelection {
    /// The value the launcher goes on with; `None` = plain Auto.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection: Option<String>,
    /// Set when the free rule changed the value.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

pub fn resolve_free_selection(rules: &dyn FreeRules, input: &FreeSelectionInput<'_>) -> FreeSelection {
    let raw = input.model.or(input.board_model);
    if !rules.is_free_auto_selection(raw) && !rules.is_free_task_model(raw) {
        return FreeSelection { selection: raw.map(str::to_owned), note: None };
    }
    let rejections = rules.count_free_gate_rejections(input.comments);
    let (free, reason) = rules.free_route_verdict(input.project_id, input.board_path, input.text, input.description, rejections);
    // A paid board choice survives a card-level free choice that the rule refuses.
    let billed = input
        .board_model
        .filter(|m| !m.is_empty() && !rules.is_free_auto_selection(Some(m)) && !rules.is_free_task_model(Some(m)))
        .map(str::to_owned);
    if !free {
        return FreeSelection { selection: billed, note: Some(format!("modello a pagamento: {reason}")) }; // allow-italian: thread note
    }
    let value = match raw {
        Some(raw) if rules.is_free_task_model(Some(raw)) => {
            if raw.strip_prefix(FREE_RUNTIME).is_some_and(|rest| rest.starts_with(':')) {
                raw.to_owned()
            } else {
                rules.task_model_value(FREE_RUNTIME, raw)
            }
        }
        _ => rules.task_model_value(FREE_RUNTIME, DEFAULT_FREE_MODEL),
    };
    if rules.resolve_provider(&value).is_err() {
        return FreeSelection { selection: billed, note: Some("modello a pagamento: jcode o free-router non sono pronti".to_owned()) }; // allow-italian: thread note
    }
    FreeSelection { selection: Some(value), note: Some(format!("modello gratuito: {reason}")) } // allow-italian: thread note
}
