//! TODO(pure): the part of `shared/task-coding-models.ts` the run services need.
//! To be replaced by `crate::pure` once it lands.

use serde::Deserialize;
use serde_json::Value;

use crate::api::{Result, TaskError};

const CLAUDE_CODING_PROVIDERS: [&str; 3] = ["topics", "claude-code", "jcode"];
const FREE_RUNTIME: &str = "jcode";

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Requirement {
    pub present: bool,
    pub hint: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProviderEntry {
    pub name: String,
    pub label: Option<String>,
    pub status: String,
    pub models: Vec<String>,
    pub capabilities: Option<Vec<String>>,
    pub requirements: Vec<Requirement>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Snapshot {
    pub providers: Vec<ProviderEntry>,
    pub default_provider: Option<String>,
}

impl Snapshot {
    pub fn from_value(value: &Value) -> Option<Self> {
        serde_json::from_value(value.clone()).ok()
    }

    pub fn entry(&self, name: &str) -> Option<&ProviderEntry> {
        self.providers.iter().find(|p| p.name == name)
    }
}

pub(crate) fn pending(provider: &str, message: Option<String>) -> TaskError {
    TaskError::new("task_provider_pending", message.unwrap_or_else(|| format!("Waiting for {provider} provider discovery.")))
}

pub(crate) fn plain(message: String) -> TaskError {
    TaskError::new("internal", message)
}

fn is_coding(entry: &ProviderEntry) -> bool {
    match &entry.capabilities {
        Some(c) => c.iter().any(|c| c == "coding-tasks"),
        None => CLAUDE_CODING_PROVIDERS.contains(&entry.name.as_str()) || entry.name == "codex" || entry.name == "muse",
    }
}

/// `(provider, model)` of a card's model value.
pub fn selection(value: Option<&str>) -> (Option<String>, Option<String>) {
    let model = super::text::trim(value.unwrap_or(""));
    if model.is_empty() || model == "auto" || model == "free:auto" {
        return (None, None);
    }
    if model == "codex" || model == "muse" {
        return (Some(model.into()), None);
    }
    if let Some((provider, rest)) = model.split_once(':') {
        if !provider.is_empty() && (CLAUDE_CODING_PROVIDERS.contains(&provider) || provider == "codex" || provider == "muse") {
            let selected = (!rest.is_empty() && rest != "auto").then(|| rest.to_string());
            return (Some(provider.into()), selected);
        }
    }
    if model.starts_with("gpt-") {
        return (Some("codex".into()), Some(model.into()));
    }
    (None, Some(model.into()))
}

fn is_free_model_id(model: &str) -> bool {
    model.starts_with("free-")
}

/// `(name, models)` of each runtime of the task menu.
pub fn execution_options(snapshot: Option<&Snapshot>) -> Vec<(String, Vec<String>)> {
    let Some(snapshot) = snapshot else { return Vec::new() };
    snapshot
        .providers
        .iter()
        .filter(|e| e.name != "topics" && is_coding(e))
        .map(|e| {
            let models = if e.name == "codex" || e.name == "muse" {
                e.models.clone()
            } else {
                e.models.iter().filter(|m| m.starts_with("claude-") || (e.name == FREE_RUNTIME && is_free_model_id(m))).cloned().collect()
            };
            (e.name.clone(), models)
        })
        .collect()
}

pub fn available_models(snapshot: Option<&Snapshot>) -> Vec<String> {
    let mut models: Vec<String> = Vec::new();
    let mut add = |m: String| {
        if !models.contains(&m) {
            models.push(m);
        }
    };
    for entry in snapshot.map(|s| s.providers.as_slice()).unwrap_or_default() {
        if entry.status != "ready" || !is_coding(entry) {
            continue;
        }
        if CLAUDE_CODING_PROVIDERS.contains(&entry.name.as_str()) {
            entry.models.iter().filter(|m| m.starts_with("claude-")).for_each(|m| add(m.clone()));
        } else if entry.name == "codex" {
            entry.models.iter().for_each(|m| add(if m.starts_with("gpt-") { m.clone() } else { format!("codex:{m}") }));
            if entry.models.is_empty() {
                add("codex".into());
            }
        } else if entry.name == "muse" {
            entry.models.iter().for_each(|m| add(format!("muse:{m}")));
            if entry.models.is_empty() {
                add("muse".into());
            }
        }
    }
    models
}

pub fn native_model_id(model: &str) -> &str {
    if model == "claude-haiku-4-5" {
        "claude-haiku-4-5-20251001"
    } else {
        model
    }
}

/// `parseClaudeModelId(id)?.family` (`shared/claude-model-id.ts`).
fn claude_family(id: &str) -> Option<String> {
    let mut bare = super::text::trim(id).to_lowercase();
    let body = bare.trim_end_matches(super::text::is_space);
    if body.ends_with(']') {
        if let Some(open) = body[..body.len() - 1].rfind(|c| c == '[' || c == ']') {
            if body.as_bytes()[open] == b'[' {
                bare.truncate(open);
            }
        }
    }
    let re = regex::Regex::new(r"^claude-(opus|sonnet|haiku|fable|mythos)-[0-9]{1,2}(?:-[0-9]{1,2})?(?:-[0-9]{8})?$").ok()?;
    re.captures(&bare).map(|c| c[1].to_string())
}

fn topics_serves(model: &str, native: Option<&[String]>) -> bool {
    let Some(native) = native else { return true };
    if model.is_empty() {
        return true;
    }
    let lower = super::text::trim(model).to_ascii_lowercase();
    let alias = lower.strip_suffix("[1m]").unwrap_or(&lower);
    if matches!(alias, "opus" | "sonnet" | "haiku" | "fable") {
        return native.iter().any(|id| claude_family(id).as_deref() == Some(alias));
    }
    native.iter().any(|m| m == native_model_id(model))
}

/// Whether `topicsRoute(true, {provider, model}, snapshot, 'task')` answers
/// `topics` (`Ok(true)`), `direct` (`Ok(false)`) or `pending` (`Err`).
pub fn routes_to_topics(provider: &str, model: Option<&str>, snapshot: Option<&Snapshot>) -> std::result::Result<bool, ()> {
    if !CLAUDE_CODING_PROVIDERS.contains(&provider) {
        return Ok(false);
    }
    let engine = snapshot.and_then(|s| s.entry("topics"));
    match engine {
        Some(engine) if engine.status == "ready" => {
            Ok(topics_serves(model.unwrap_or(""), (!engine.models.is_empty()).then_some(engine.models.as_slice())))
        }
        _ => {
            if snapshot.is_none_or(|s| s.providers.iter().any(|e| e.name == "topics" && e.status == "loading")) {
                Err(())
            } else {
                Ok(false)
            }
        }
    }
}

pub fn provider_for_model(value: Option<&str>, snapshot: Option<&Snapshot>, topics_routing: bool) -> Result<String> {
    let target = direct_provider(value, snapshot)?;
    if !topics_routing {
        return Ok(target);
    }
    match routes_to_topics(&target, selection(value).1.as_deref(), snapshot) {
        Err(()) => Err(pending("topics", None)),
        Ok(true) => Ok("topics".into()),
        Ok(false) => Ok(target),
    }
}

fn direct_provider(value: Option<&str>, snapshot: Option<&Snapshot>) -> Result<String> {
    let (provider, model) = selection(value);
    let ready: Vec<&ProviderEntry> = snapshot.map(|s| s.providers.iter().filter(|e| e.status == "ready" && is_coding(e)).collect()).unwrap_or_default();
    if let Some(wanted) = provider {
        let selected = snapshot.and_then(|s| s.entry(&wanted));
        if selected.is_some_and(|s| s.status == "loading") {
            return Err(pending(&wanted, None));
        }
        let usable = selected.filter(|s| s.status == "ready" && ready.iter().any(|e| e.name == wanted));
        let Some(selected) = usable else {
            let label = selected.and_then(|s| s.label.clone()).unwrap_or_else(|| if wanted == "codex" { "Codex".into() } else { wanted.clone() });
            return Err(plain(format!("{label} is unavailable. Connect it in Settings before starting the task.")));
        };
        if let Some(model) = &model {
            if !selected.models.contains(model) {
                let label = selected.label.as_deref().unwrap_or(&selected.name);
                return Err(plain(format!("The selected coding runtime {label} cannot run model \"{model}\".")));
            }
        }
        return Ok(wanted);
    }
    let default = snapshot.and_then(|s| s.default_provider.as_deref());
    if model.is_none() && default == Some("codex") {
        if snapshot.and_then(|s| s.entry("codex")).is_some_and(|e| e.status == "loading") {
            return Err(pending("codex", None));
        }
        if ready.iter().any(|e| e.name == "codex") {
            return Ok("codex".into());
        }
        return Err(plain("Codex is unavailable. Connect it in Settings before starting the task.".into()));
    }
    let has = |e: &ProviderEntry, model: &String| e.models.contains(model);
    let has_native = |e: &ProviderEntry, model: &String| e.models.iter().any(|m| m == native_model_id(model));
    let compatible: Vec<&ProviderEntry> = match &model {
        Some(model) => ready
            .iter()
            .copied()
            .filter(|e| CLAUDE_CODING_PROVIDERS.contains(&e.name.as_str()) && (has(e, model) || (e.name == "topics" && has_native(e, model))))
            .collect(),
        None => ready,
    };
    if let Some(found) = compatible.iter().find(|e| Some(e.name.as_str()) == default).or(compatible.first()) {
        return Ok(found.name.clone());
    }
    let Some(model) = model else {
        return Err(plain("No coding agent is available. Connect Topics, Claude Code or Codex in Settings before starting the task.".into()));
    };
    let known = snapshot.and_then(|s| {
        s.providers.iter().find(|e| {
            (e.status == "loading" || e.status == "error") && is_coding(e) && CLAUDE_CODING_PROVIDERS.contains(&e.name.as_str()) && (has(e, &model) || has_native(e, &model))
        })
    });
    if let Some(known) = known {
        let label = known.label.as_deref().unwrap_or(&known.name);
        return Err(pending(&known.name, Some(format!("{label} is not ready, so model \"{model}\" cannot start yet. The card stays queued."))));
    }
    let available = available_models(snapshot).join(", ");
    let available = if available.is_empty() { "none".to_string() } else { available };
    Err(plain(format!("No coding agent is available for model \"{model}\". Available models: {available}. Choose an available model in Settings.")))
}
