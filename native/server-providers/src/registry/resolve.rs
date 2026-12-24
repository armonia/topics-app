//! `resolve-topic-provider.ts` and `topic-provider-resolver.ts`: which provider
//! answers a chat.

use std::sync::Arc;

use serde::Deserialize;
use serde_json::Value;

use crate::api::Provider;

use super::ports::RoutingRules;
use super::registry::Registry;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TopicChoice {
    pub provider: Option<String>,
    pub model: Option<String>,
    pub topics_routing: Option<bool>,
}

/// The `topics` row of the snapshot the route is judged against.
#[derive(Debug, Clone, PartialEq)]
pub struct TopicsEngine {
    pub ready: bool,
    pub models: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RouteVia {
    Topics,
    Direct,
    Pending,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolveError {
    /// Code `topics_routing_incompatible`: the chat is pinned to the engine and
    /// the engine is down.
    TopicsRoutingIncompatible { provider: String, reason: String },
    Unavailable(String),
}

impl std::fmt::Display for ResolveError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ResolveError::TopicsRoutingIncompatible { reason, .. } => f.write_str(reason),
            ResolveError::Unavailable(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for ResolveError {}

/// What the resolver reads; the real one is [`Registry`].
pub trait ProviderLookup {
    fn provider(&self, name: &str) -> Result<Arc<dyn Provider>, String>;
    fn default_provider(&self) -> Result<Arc<dyn Provider>, String>;
    /// The models the native engine serves now; `None` keeps the rule permissive.
    fn topics_models(&self) -> Option<Vec<String>> {
        None
    }
}

/// The models of the `topics` row; `None` when it is missing or still empty.
pub fn topics_native_models(snapshot: &Value) -> Option<Vec<String>> {
    let entry = snapshot["providers"].as_array()?.iter().find(|e| e["name"] == "topics")?;
    let models: Vec<String> = entry["models"].as_array()?.iter().filter_map(|m| m.as_str().map(str::to_string)).collect();
    (!models.is_empty()).then_some(models)
}

/// The production lookup (`createTopicProviderResolver`): the registry and the
/// snapshot read at every turn.
pub struct RegistryLookup<'a, S: Fn() -> Value> {
    pub registry: &'a Registry,
    pub snapshot: S,
}

impl<S: Fn() -> Value> ProviderLookup for RegistryLookup<'_, S> {
    fn provider(&self, name: &str) -> Result<Arc<dyn Provider>, String> {
        self.registry.get(Some(name))
    }

    fn default_provider(&self) -> Result<Arc<dyn Provider>, String> {
        self.registry.default_provider()
    }

    fn topics_models(&self) -> Option<Vec<String>> {
        topics_native_models(&(self.snapshot)())
    }
}

pub fn resolve_topic_provider(
    topic: Option<&TopicChoice>,
    lookup: &dyn ProviderLookup,
    rules: &dyn RoutingRules,
) -> Result<Arc<dyn Provider>, ResolveError> {
    let name = topic.and_then(|t| t.provider.as_deref()).filter(|p| !p.is_empty());
    let name = name.map(|p| if p == "claude-code-team" { "claude-code" } else { p });
    let stored = topic.and_then(|t| t.topics_routing);
    let model = topic.and_then(|t| t.model.as_deref());
    if name != Some("topics") && !rules.effective_chat_routing(stored) {
        return direct(name, lookup);
    }
    let native = lookup.provider("topics").ok();
    if name == Some("topics") {
        return native.filter(|n| n.connected()).ok_or_else(|| ResolveError::TopicsRoutingIncompatible {
            provider: "topics".into(),
            reason: "Questa chat è legata al motore di Topics, che non è connesso. Riprova più tardi o scegli un altro modello dal selettore.".into(),
        });
    }
    let fallback = match name {
        Some(_) => None,
        None => Some(lookup.default_provider().map_err(ResolveError::Unavailable)?),
    };
    let engine = native.as_ref().map(|n| TopicsEngine { ready: n.connected(), models: lookup.topics_models().unwrap_or_default() });
    let target = match (name, &fallback) {
        (Some(name), _) => Some(name.to_string()),
        (None, Some(fallback)) => rules.automatic_chat_target(stored, model, fallback.name()),
        (None, None) => None,
    };
    if rules.chat_route(stored, target.as_deref(), model, engine.as_ref()) == RouteVia::Topics {
        if let Some(native) = native {
            return Ok(native);
        }
    }
    match fallback {
        Some(fallback) => Ok(fallback),
        None => direct(name, lookup),
    }
}

fn direct(name: Option<&str>, lookup: &dyn ProviderLookup) -> Result<Arc<dyn Provider>, ResolveError> {
    let Some(name) = name else { return lookup.default_provider().map_err(ResolveError::Unavailable) };
    lookup.provider(name).map_err(|_| {
        ResolveError::Unavailable(format!(
            "Provider \"{name}\" non disponibile. Collegalo da «Provider e chiavi», in fondo al selettore del modello, prima di riprendere questa conversazione."
        ))
    })
}
