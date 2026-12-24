//! Routes and ports of `native/server-chat-api`, part: approvals. Not wired yet.

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use crate::App;

pub(super) fn install(_app: &Arc<App>) {}

pub(super) fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

pub(super) fn start(_app: &Arc<App>) {}
