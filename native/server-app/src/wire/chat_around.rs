//! `native/server-chat-around` in the server without Bun. One file per group of
//! routes in `chat_around/`.

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use crate::App;

mod browser;
mod goals;
mod outbound;
mod person_key;
pub(crate) mod http;
pub(crate) mod person;

pub fn install(app: &Arc<App>) {
    person_key::install(app);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    Router::new()
        .merge(browser::router(app))
        .merge(goals::router(app))
        .merge(outbound::router(app))
        .merge(person_key::router(app))
}

pub fn start(_app: &Arc<App>) {}
