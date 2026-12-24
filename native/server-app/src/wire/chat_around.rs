//! `native/server-chat-around` in the server without Bun. One file per group of
//! routes in `chat_around/`.

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use crate::App;

mod goals;
pub(crate) mod http;

pub fn install(_app: &Arc<App>) {}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    Router::new().merge(goals::router(app))
}

pub fn start(_app: &Arc<App>) {}
