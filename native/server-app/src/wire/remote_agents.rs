//! `native/server-remote-agents` in the server without Bun. Not wired yet.

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;
use topics_server_providers::api::Provider;
use topics_server_providers::registry::config::ProviderConfig;

use crate::App;

pub fn install(_app: &Arc<App>) {}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

pub fn start(_app: &Arc<App>) {}

/// What `wire/providers.rs` asks when it builds one of this area's providers.
#[allow(dead_code)]
pub(crate) fn build_provider(_app: &Arc<App>, _config: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
    Err("not wired: wire/remote_agents.rs::build_provider".into())
}
