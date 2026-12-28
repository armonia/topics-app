//! A plan whose limit an engine's own error names: the hold it asks for, the
//! provider that takes the chat over, and what lifts a Codex hold early.

use std::sync::Arc;

use serde_json::Value;
use topics_server_core::js::now_ms;
use topics_server_providers::api::Capability;
use topics_server_providers::codex::login_watch::{auth_path, LoginWatch};
use topics_server_providers::codex::usage_limit::{parse_usage_limit, UsageLimit};
use topics_server_providers::codex::usage_watch::release_if_usage_freed;
use topics_server_providers::host::env;
use topics_server_providers::registry::small::{apply_usage_fallback, FallbackCandidate, FallbackTopic};
use topics_server_providers::registry::Registry;
use topics_server_shared::server::provider_hold::ProviderHolds;

use super::Providers;
use crate::App;

/// The account the hold in force was set under.
static LOGIN: std::sync::LazyLock<LoginWatch> = std::sync::LazyLock::new(LoginWatch::default);

pub(crate) fn codex_limit(app: &App, error: &str) -> Option<UsageLimit> {
    parse_usage_limit(&app.services.find::<Providers>()?.factory.server(), error, now_ms())
}

pub(crate) fn remember_codex_login() {
    LOGIN.remember(&auth_path(env));
}

/// Codex publishes no endpoint to ask: another login, or a usage read since the
/// wall that shows room, ends its hold before the date its error gave.
pub(super) fn recheck_codex(app: &Arc<App>) {
    let Some(providers) = app.services.find::<Providers>() else { return };
    let host = providers.factory.server();
    if LOGIN.release_if_changed(&host, now_ms(), &auth_path(env)) {
        println!("[provider-hold] lifted: the Codex CLI is logged in as a different account");
    }
    if release_if_usage_freed(&host, now_ms()) {
        println!("[provider-hold] lifted: the Codex usage read since the wall is under 100%");
    }
}

/// The provider that takes the chat over and the topic pinned to it, when
/// `error` is a spent plan and somebody can answer now.
pub(crate) fn fallback(app: &App, error: &str, current: &str, topic: &Value) -> Option<(String, Value)> {
    let holds = app.services.find::<ProviderHolds>()?;
    let registered = app.services.find::<Registry>()?.registered();
    let candidates: Vec<FallbackCandidate> = registered
        .iter()
        .map(|p| FallbackCandidate { name: p.name().to_string(), connected: p.connected(), streams: p.capabilities().contains(&Capability::Streaming) })
        .collect();
    // Any list of tools, an empty one too, keeps the chat where it is.
    let tools = topic.get("tools").filter(|t| !t.is_null()).map(|_| Vec::new());
    let mut pinned = FallbackTopic { tools, ..FallbackTopic::default() };
    let next = apply_usage_fallback(error, current, &mut pinned, &candidates, &|name| holds.is_provider_held(name, holds.now()))?;
    let mut moved = topic.clone();
    moved["provider"] = next.clone().into();
    moved["model"] = Value::Null;
    Some((next, moved))
}
