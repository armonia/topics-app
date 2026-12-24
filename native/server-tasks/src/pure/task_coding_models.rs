//! `shared/task-coding-models.ts`: which runtime and model run a card.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::claude_model_id::parse_claude_model_id;
use super::free_models::{is_free_model_id, FREE_AUTO_SELECTION, FREE_RUNTIME};
use super::js_text::{date_parse, trim};

pub const CLAUDE_CODING_PROVIDERS: [&str; 3] = ["topics", "claude-code", "jcode"];
/// `TOPICS_ROUTING_DEFAULT` for the scopes `chat`, `task`, `taskSession`.
pub const TOPICS_ROUTING_DEFAULT_CHAT: bool = true;
pub const TOPICS_ROUTING_DEFAULT_TASK: bool = true;
pub const TOPICS_ROUTING_DEFAULT_TASK_SESSION: bool = false;
pub const LEGACY_CLAUDE_CODE_TASK_CUTOFF: &str = "2026-09-22T18:00:00Z";

/// What these rules read of the providers snapshot.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProvidersSnapshot {
    pub providers: Vec<ProviderEntry>,
    pub default_provider: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProviderEntry {
    pub name: String,
    pub label: Option<String>,
    pub status: String,
    pub models: Vec<String>,
    pub capabilities: Option<Vec<String>>,
    pub last_error: Option<String>,
    pub requirements: Vec<Requirement>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Requirement {
    pub present: Value,
    pub hint: Option<String>,
}

impl ProviderEntry {
    fn display(&self) -> &str {
        self.label.as_deref().unwrap_or(&self.name)
    }

    fn runs_tasks(&self) -> bool {
        match &self.capabilities {
            Some(all) => all.iter().any(|c| c == "coding-tasks"),
            None => CLAUDE_CODING_PROVIDERS.contains(&self.name.as_str()) || self.name == "codex" || self.name == "muse",
        }
    }

    fn has(&self, model: &str) -> bool {
        self.models.iter().any(|m| m == model)
    }
}

/// `TaskProviderPendingError` or a plain `Error`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProviderError {
    Pending { provider: String, message: String },
    Unavailable(String),
}

impl ProviderError {
    pub const PENDING_CODE: &'static str = "task_provider_pending";

    fn pending(provider: &str) -> Self {
        Self::Pending { provider: provider.into(), message: format!("Waiting for {provider} provider discovery.") }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::Pending { message, .. } | Self::Unavailable(message) => message,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ModelSelection {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

pub fn task_model_selection(value: Option<&str>) -> ModelSelection {
    let pick = |provider: Option<&str>, model: Option<&str>| ModelSelection {
        provider: provider.map(Into::into),
        model: model.map(Into::into),
    };
    let model = trim(value.unwrap_or(""));
    match model {
        "" | "auto" => return ModelSelection::default(),
        m if m == FREE_AUTO_SELECTION => return ModelSelection::default(),
        "codex" | "muse" => return pick(Some(model), None),
        _ => {}
    }
    if let Some((provider, rest)) = model.split_once(':') {
        if CLAUDE_CODING_PROVIDERS.contains(&provider) || provider == "codex" || provider == "muse" {
            return pick(Some(provider), Some(rest).filter(|m| !m.is_empty() && *m != "auto"));
        }
    }
    pick(model.starts_with("gpt-").then_some("codex"), Some(model))
}

pub fn task_model_value(provider: &str, model: Option<&str>) -> String {
    format!("{provider}:{}", model.filter(|m| !m.is_empty()).unwrap_or("auto"))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskExecutionOption {
    pub name: String,
    pub label: String,
    pub status: String,
    pub models: Vec<String>,
    pub supports_automatic: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

fn entries(snapshot: Option<&ProvidersSnapshot>) -> &[ProviderEntry] {
    snapshot.map_or(&[], |s| &s.providers)
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

pub fn task_execution_options(snapshot: Option<&ProvidersSnapshot>) -> Vec<TaskExecutionOption> {
    entries(snapshot)
        .iter()
        .filter(|e| e.name != "topics" && e.runs_tasks())
        .map(|e| TaskExecutionOption {
            name: e.name.clone(),
            label: e.display().into(),
            status: e.status.clone(),
            models: e
                .models
                .iter()
                .filter(|m| e.name == "codex" || e.name == "muse" || m.starts_with("claude-") || (e.name == FREE_RUNTIME && is_free_model_id(m)))
                .cloned()
                .collect(),
            supports_automatic: e.name != "jcode",
            reason: e.last_error.clone().or_else(|| e.requirements.iter().find(|r| !truthy(&r.present)).and_then(|r| r.hint.clone())),
        })
        .collect()
}

pub fn available_task_models(snapshot: Option<&ProvidersSnapshot>) -> Vec<String> {
    let mut models: Vec<String> = Vec::new();
    let mut add = |m: String| {
        if !models.contains(&m) {
            models.push(m);
        }
    };
    for e in entries(snapshot).iter().filter(|e| e.status == "ready" && e.runs_tasks()) {
        let name = e.name.as_str();
        if CLAUDE_CODING_PROVIDERS.contains(&name) {
            e.models.iter().filter(|m| m.starts_with("claude-")).for_each(|m| add(m.clone()));
        } else if name == "codex" {
            e.models.iter().for_each(|m| add(if m.starts_with("gpt-") { m.clone() } else { format!("codex:{m}") }));
            if e.models.is_empty() {
                add("codex".into());
            }
        } else if name == "muse" {
            e.models.iter().for_each(|m| add(format!("muse:{m}")));
            if e.models.is_empty() {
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

/// `native_models` is `None` when the catalog is unknown.
pub fn is_topics_model_served(model: Option<&str>, native_models: Option<&[String]>) -> bool {
    let (Some(model), Some(served)) = (model.filter(|m| !m.is_empty()), native_models) else {
        return true;
    };
    let lower = trim(model).to_ascii_lowercase();
    let alias = lower.strip_suffix("[1m]").unwrap_or(&lower);
    if matches!(alias, "opus" | "sonnet" | "haiku" | "fable") {
        return served.iter().any(|id| parse_claude_model_id(id).is_some_and(|p| p.family == alias));
    }
    served.iter().any(|m| m == native_model_id(model))
}

pub fn topics_catalog_pending(snapshot: Option<&ProvidersSnapshot>) -> bool {
    snapshot.is_none_or(|s| s.providers.iter().any(|e| e.name == "topics" && e.status == "loading"))
}

pub fn automatic_chat_target<'a>(stored: Option<bool>, model: Option<&str>, default_provider: Option<&'a str>) -> Option<&'a str> {
    if stored == Some(true) && model.is_some_and(|m| m.starts_with("claude-")) {
        Some("topics")
    } else {
        default_provider
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Scope {
    Chat,
    Task,
    TaskSession,
}

pub fn effective_topics_routing(topics_routing: Option<bool>, model_value: Option<&str>, scope: Scope, task_created_at: Option<&str>) -> bool {
    if let Some(set) = topics_routing {
        return set;
    }
    let legacy = task_model_selection(model_value).provider.as_deref() == Some("claude-code");
    let created = task_created_at.and_then(date_parse);
    let before_cutoff = created.zip(date_parse(LEGACY_CLAUDE_CODE_TASK_CUTOFF)).is_some_and(|(c, cut)| c < cut);
    if scope == Scope::Task && legacy && before_cutoff {
        return false;
    }
    match scope {
        Scope::Chat => TOPICS_ROUTING_DEFAULT_CHAT,
        Scope::Task => TOPICS_ROUTING_DEFAULT_TASK,
        Scope::TaskSession => TOPICS_ROUTING_DEFAULT_TASK_SESSION,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "via", content = "reason", rename_all = "kebab-case")]
pub enum TopicsRoute {
    Topics,
    Direct(DirectReason),
    Pending,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum DirectReason {
    Off,
    Family,
    Model,
    EngineDown,
}

/// `provider` is `None` for `null`.
pub fn topics_route(
    stored: Option<bool>,
    provider: Option<&str>,
    model: Option<&str>,
    snapshot: Option<&ProvidersSnapshot>,
    scope: Scope,
    model_value: Option<&str>,
    task_created_at: Option<&str>,
) -> TopicsRoute {
    use DirectReason::*;
    if provider != Some("topics") && !effective_topics_routing(stored, model_value, scope, task_created_at) {
        return TopicsRoute::Direct(Off);
    }
    if provider.is_some_and(|p| !CLAUDE_CODING_PROVIDERS.contains(&p)) {
        return TopicsRoute::Direct(Family);
    }
    let engine = entries(snapshot).iter().find(|e| e.name == "topics").filter(|e| e.status == "ready");
    let Some(engine) = engine else {
        if scope == Scope::Task && topics_catalog_pending(snapshot) {
            return TopicsRoute::Pending;
        }
        return TopicsRoute::Direct(EngineDown);
    };
    if !is_topics_model_served(model, Some(&engine.models[..]).filter(|m| !m.is_empty())) {
        return TopicsRoute::Direct(Model);
    }
    TopicsRoute::Topics
}

pub fn task_provider_for_model(value: Option<&str>, snapshot: Option<&ProvidersSnapshot>, topics_routing: bool) -> Result<String, ProviderError> {
    let target = direct_task_provider(value, snapshot)?;
    if !topics_routing {
        return Ok(target);
    }
    let model = task_model_selection(value).model;
    match topics_route(Some(true), Some(&target), model.as_deref(), snapshot, Scope::Task, None, None) {
        TopicsRoute::Pending => Err(ProviderError::pending("topics")),
        TopicsRoute::Topics => Ok("topics".into()),
        TopicsRoute::Direct(_) => Ok(target),
    }
}

fn direct_task_provider(value: Option<&str>, snapshot: Option<&ProvidersSnapshot>) -> Result<String, ProviderError> {
    use ProviderError::Unavailable;
    let selection = task_model_selection(value);
    let all = entries(snapshot);
    let ready: Vec<&ProviderEntry> = all.iter().filter(|e| e.status == "ready" && e.runs_tasks()).collect();
    let default = snapshot.and_then(|s| s.default_provider.as_deref());
    if let Some(wanted) = selection.provider.as_deref() {
        let selected = all.iter().find(|e| e.name == wanted);
        if selected.is_some_and(|e| e.status == "loading") {
            return Err(ProviderError::pending(wanted));
        }
        let Some(selected) = selected.filter(|e| e.status == "ready" && ready.iter().any(|r| r.name == wanted)) else {
            let label = selected.and_then(|e| e.label.as_deref()).unwrap_or(if wanted == "codex" { "Codex" } else { wanted });
            return Err(Unavailable(format!("{label} is unavailable. Connect it in Settings before starting the task.")));
        };
        if let Some(model) = selection.model.as_deref().filter(|m| !selected.has(m)) {
            return Err(Unavailable(format!("The selected coding runtime {} cannot run model \"{model}\".", selected.display())));
        }
        return Ok(wanted.into());
    }
    let model = selection.model.as_deref();
    if model.is_none() && default == Some("codex") {
        if all.iter().find(|e| e.name == "codex").is_some_and(|e| e.status == "loading") {
            return Err(ProviderError::pending("codex"));
        }
        if ready.iter().any(|e| e.name == "codex") {
            return Ok("codex".into());
        }
        return Err(Unavailable("Codex is unavailable. Connect it in Settings before starting the task.".into()));
    }
    let serves = |e: &ProviderEntry, m: &str, engine_only: bool| e.has(m) || ((!engine_only || e.name == "topics") && e.has(native_model_id(m)));
    let compatible: Vec<&ProviderEntry> = ready
        .iter()
        .copied()
        .filter(|e| model.is_none_or(|m| CLAUDE_CODING_PROVIDERS.contains(&e.name.as_str()) && serves(e, m, true)))
        .collect();
    if let Some(found) = compatible.iter().find(|e| Some(e.name.as_str()) == default).or_else(|| compatible.first()) {
        if !found.name.is_empty() {
            return Ok(found.name.clone());
        }
    }
    let Some(model) = model else {
        return Err(Unavailable("No coding agent is available. Connect Topics, Claude Code or Codex in Settings before starting the task.".into()));
    };
    let known = all.iter().find(|e| {
        (e.status == "loading" || e.status == "error") && e.runs_tasks() && CLAUDE_CODING_PROVIDERS.contains(&e.name.as_str()) && serves(e, model, false)
    });
    if let Some(known) = known {
        return Err(ProviderError::Pending {
            provider: known.name.clone(),
            message: format!("{} is not ready, so model \"{model}\" cannot start yet. The card stays queued.", known.display()),
        });
    }
    let models = available_task_models(snapshot).join(", ");
    let models = if models.is_empty() { "none" } else { &models };
    Err(Unavailable(format!("No coding agent is available for model \"{model}\". Available models: {models}. Choose an available model in Settings.")))
}

/// What a bound session was started with.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Session {
    pub provider: Option<String>,
    pub model: Option<String>,
    pub topics_routing: Option<bool>,
}

pub fn reused_session_routing(value: Option<&str>, session: Option<&Session>, stored: Option<bool>) -> bool {
    let of_session = effective_topics_routing(session.and_then(|s| s.topics_routing), None, Scope::TaskSession, None);
    if stored.is_none() && task_model_selection(value).provider.as_deref() != Some("topics") {
        return of_session;
    }
    effective_topics_routing(stored, value, Scope::Task, None)
}

/// `switch-on`, `switch-off`, `engine`, `direct` or nothing.
pub fn reused_session_route_conflict(value: Option<&str>, session: Option<&Session>, topics_routing: Option<bool>) -> Option<&'static str> {
    let session = session?;
    let of_session = effective_topics_routing(session.topics_routing, None, Scope::TaskSession, None);
    if reused_session_routing(value, Some(session), topics_routing) != of_session {
        return Some(if of_session { "switch-on" } else { "switch-off" });
    }
    let selected = task_model_selection(value).provider?;
    if of_session {
        return None;
    }
    let on_engine = session.provider.as_deref() == Some("topics");
    if on_engine == (selected == "topics") {
        return None;
    }
    Some(if on_engine { "engine" } else { "direct" })
}

pub fn task_model_matches_session(value: Option<&str>, session: Option<&Session>, topics_routing: Option<bool>) -> bool {
    let selected = task_model_selection(value);
    let Some(session) = session else { return false };
    let provider = match session.provider.as_deref() {
        Some("claude-code-team") => "claude-code",
        Some(p) => p,
        None => "",
    };
    let claude = CLAUDE_CODING_PROVIDERS.contains(&provider);
    if !(claude || provider == "codex" || provider == "muse") || reused_session_route_conflict(value, Some(session), topics_routing).is_some() {
        return false;
    }
    let same_model = selected.model.is_none() || selected.model == session.model;
    match selected.provider.as_deref() {
        None => selected.model.is_none() || (claude && selected.model == session.model),
        Some(p @ ("codex" | "muse")) => provider == p && same_model,
        Some(p) => (provider == p || (provider == "topics" && p == "claude-code")) && same_model,
    }
}
