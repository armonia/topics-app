//! Whether the model a card asks for is still current
//! (`server/services/task-model-catalog.ts`).

use serde_json::{json, Value};

use super::coding_models::{self as coding, Snapshot};
use super::text;
use crate::ports::RunPorts;

pub const STALE_TASK_MODEL_MESSAGE: &str = "Il modello scelto non è nel catalogo attuale o appartiene a una generazione superata.";
pub const STALE_TASK_MODEL_CODE: &str = "invalid_task_model";

/// The 400 body naming the refused model and the ones that would pass.
pub fn stale_task_model_error(model: &Value, snapshot: &Value) -> Value {
    let available = coding::available_models(Snapshot::from_value(snapshot).as_ref());
    let listed = if available.is_empty() { "nessuno".to_string() } else { available.join(", ") };
    let refused = text::string_of(model);
    json!({
        "error": format!("{STALE_TASK_MODEL_MESSAGE} Modello rifiutato: \"{}\". Disponibili: {listed}.", text::trim(&refused)),
        "code": STALE_TASK_MODEL_CODE,
        "model": model.as_str().map(text::trim),
        "available": available,
    })
}

/// Whether a requested model is NOT known to be retired. No catalog, no verdict.
pub fn task_model_is_current(ports: &dyn RunPorts, value: &Value, snapshot: &Value) -> bool {
    let raw = match value {
        Value::Null => return true,
        Value::String(s) => text::trim(s),
        _ => return false,
    };
    if raw.is_empty() || raw == "auto" {
        return true;
    }
    let Some(snapshot) = Snapshot::from_value(snapshot) else { return true };
    let (provider, model) = coding::selection(Some(raw));
    let mut catalogs = coding::execution_options(Some(&snapshot));
    catalogs.extend(snapshot.providers.iter().filter(|e| e.name == "topics").map(|e| (e.name.clone(), e.models.clone())));
    let listed: Vec<String> = catalogs.iter().flat_map(|(_, m)| m.clone()).collect();
    let current = ports.claude_model_generations(&listed);
    let Some(model) = model else { return true };
    if is_retired_claude_id(ports, &model, listed) {
        return false;
    }
    let mut eligible = catalogs
        .iter()
        .filter(|(name, models)| provider.as_ref().is_none_or(|p| p == name) && !models.is_empty())
        .peekable();
    if eligible.peek().is_none() {
        return true;
    }
    eligible.any(|(_, models)| models.contains(&model) && (!model.starts_with("claude-") || current.get(&model) == Some(&true)))
}

/// Whether a Claude id is older than the newest of its family that `listed` knows.
fn is_retired_claude_id(ports: &dyn RunPorts, model: &str, mut listed: Vec<String>) -> bool {
    let mut id = text::trim(model).to_lowercase();
    if let Some(bare) = id.strip_suffix("[1m]") {
        id = bare.to_string();
    }
    let n = id.len();
    if n >= 9 && id.as_bytes()[n - 9] == b'-' && id.as_bytes()[n - 8..].iter().all(u8::is_ascii_digit) {
        id.truncate(n - 9);
    }
    if !id.starts_with("claude-") {
        return false;
    }
    listed.push(id.clone());
    ports.claude_model_generations(&listed).get(&id) == Some(&false)
}

/// The model of a mirrored card: refused only when this node can prove it
/// retired. `task_models` is the router's own runnable list.
pub fn is_stale_mirrored_model(ports: &dyn RunPorts, model: &Value, task_models: &[String], snapshot: &Value) -> bool {
    let Some(model) = model.as_str().filter(|m| !m.is_empty()) else { return false };
    if task_models.iter().any(|m| m == model) {
        return false;
    }
    let Some(selected) = coding::selection(Some(text::trim(model))).1 else { return false };
    let Some(snapshot) = Snapshot::from_value(snapshot) else { return false };
    let mut listed: Vec<String> = coding::execution_options(Some(&snapshot)).into_iter().flat_map(|(_, m)| m).collect();
    listed.extend(snapshot.providers.iter().flat_map(|e| e.models.clone()));
    is_retired_claude_id(ports, &selected, listed)
}

/// Only a CHANGED model is judged. `next` is `None` when the patch has none.
pub fn is_stale_model_change(ports: &dyn RunPorts, next: Option<&Value>, current: Option<&str>, snapshot: &Value) -> bool {
    let Some(next) = next else { return false };
    if text::trim(&text::string_of(next)) == text::trim(current.unwrap_or("")) {
        return false;
    }
    !task_model_is_current(ports, next, snapshot)
}
