//! `native/server-chat-api` in the server without Bun. One file per group of
//! routes in `chat_api/`.

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use crate::App;

mod approvals;
mod sessions;
mod topics;
pub(crate) mod turn;

pub fn install(app: &Arc<App>) {
    approvals::install(app);
    sessions::install(app);
    topics::install(app);
    turn::install(app);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    Router::new()
        .merge(approvals::router(app))
        .merge(sessions::router(app))
        .merge(topics::router(app))
        .merge(turn::router(app))
}

pub fn start(app: &Arc<App>) {
    approvals::start(app);
    sessions::start(app);
    topics::start(app);
    turn::start(app);
}

/// A new id for a row of `messages` (`crypto.randomUUID`).
pub(crate) fn new_row_id() -> String {
    topics::host::uuid_v4()
}
