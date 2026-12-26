//! Who a dispatched topic is and who runs it
//! (`server/services/dispatch-topic-identity.ts`, `dispatch-topic-live.ts`).
//! The switch is a route, not an identity (AICTRL-01): the chosen target and
//! the switch are both written, and the engine is only who executes.

use serde::{Deserialize, Serialize};

use super::text::filled;
use crate::ports::{RouteQuestion, RouteScope, TaskModelError, TopicRoutes, TopicsRoute};

/// What the card asks for.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TopicRequest {
    pub provider: Option<String>,
    pub model: Option<String>,
    pub topics_routing: Option<bool>,
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchTopicIdentity {
    /// The target as written on the topic; absent = Automatic.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    /// The model, without its `provider:` prefix.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub topics_routing: bool,
    /// Whose connection has to be checked: the engine when the route is `topics`.
    pub executor: String,
}

/// A target the engine cannot reach still gets its topic and runs direct. An
/// engine still being discovered is not a no: the error says to wait.
pub fn resolve_dispatch_topic_identity<R: TopicRoutes>(routes: &R, card: &TopicRequest, snapshot: Option<&R::Snapshot>) -> Result<DispatchTopicIdentity, TaskModelError> {
    let value = card.model.as_deref();
    let created_at = card.created_at.as_deref();
    let model = routes.selection(value).model;
    let topics_routing = routes.effective_routing(card.topics_routing, value, RouteScope::Task, created_at);
    let named = filled(card.provider.as_deref());
    let target = match named {
        Some(provider) => routes.automatic_provider(provider, model.as_deref(), snapshot)?,
        None => routes.provider_for_model(value, snapshot, topics_routing)?,
    };
    let question = RouteQuestion {
        stored: Some(topics_routing),
        provider: Some(&target),
        model: model.as_deref(),
        scope: RouteScope::Task,
        model_value: value,
        task_created_at: created_at,
    };
    let route = routes.route(question, snapshot);
    if route == TopicsRoute::Pending {
        return Err(routes.pending("topics"));
    }
    // Automatic with the switch on: "topics" is the engine, not a target anyone chose.
    let engine_only = topics_routing && target == "topics" && named.is_none();
    Ok(DispatchTopicIdentity {
        provider: filled(Some(&target)).filter(|_| !engine_only).map(str::to_string),
        model: model.filter(|m| !m.is_empty()),
        topics_routing,
        executor: if route == TopicsRoute::Topics { "topics".into() } else { target },
    })
}

/// The binding of a topic, as stored and as read back.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TopicBinding {
    pub model: Option<String>,
    pub provider: Option<String>,
    pub topics_routing: Option<bool>,
}

/// The binding the provider hold and the session reuse are judged against. A
/// null switch is a legacy session, whose route was direct.
pub fn dispatch_topic_binding<R: TopicRoutes>(routes: &R, topic: &TopicBinding, default_provider: Option<&str>, snapshot: Option<&R::Snapshot>) -> TopicBinding {
    let on = routes.effective_routing(topic.topics_routing, None, RouteScope::TaskSession, None);
    let model = topic.model.as_deref();
    let automatic = if on && model.is_some_and(|m| m.starts_with("claude-")) { Some("topics") } else { default_provider };
    let routed = on && filled(topic.provider.as_deref()).is_none() && {
        let question = RouteQuestion { stored: Some(true), provider: automatic, model, scope: RouteScope::TaskSession, model_value: None, task_created_at: None };
        routes.route(question, snapshot) == TopicsRoute::Topics
    };
    TopicBinding {
        model: topic.model.clone(),
        provider: topic.provider.clone().or_else(|| if routed { Some("topics".into()) } else { default_provider.map(str::to_string) }),
        topics_routing: topic.topics_routing,
    }
}

/// `archived` of the topic row, or nothing when the topic does not exist: an
/// archived topic is gone for dispatch, exactly like a deleted one.
pub fn dispatch_topic_is_live(archived: Option<bool>) -> bool {
    archived == Some(false)
}
