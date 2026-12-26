//! `native/server-chat-around` in the server without Bun. One file per group of
//! routes in `chat_around/`.

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use crate::App;

mod backfill;
mod browser;
pub(super) use browser::delegated_context_ids;
pub(crate) mod card_wake;
mod goals;
mod outbound;
mod person_key;
mod turn_services;
pub(crate) mod wakes;
pub(crate) mod http;
pub(crate) mod person;

pub fn install(app: &Arc<App>) {
    person_key::install(app);
    turn_services::install(app);
    wakes::install(app);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    Router::new()
        .merge(browser::router(app))
        .merge(goals::router(app))
        .merge(outbound::router(app))
        .merge(person_key::router(app))
}

/// What Bun arms at boot for this area. The subagent watch and the stall
/// detector are armed by turns, and the answer relay needs the chat route. The
/// sub-agent wake and the goal loop's boot check-ins start here (`wakes`).
pub fn start(app: &Arc<App>) {
    backfill::start(app);
    turn_services::start(app);
    wakes::start(app);
}
