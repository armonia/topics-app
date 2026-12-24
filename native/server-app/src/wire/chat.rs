//! `native/server-chat` in the server without Bun.

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use crate::App;

mod state;

pub(crate) use state::{announce_turn, set_turn, TurnEnds};

pub fn install(app: &Arc<App>) {
    state::install(app);
}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

pub fn start(_app: &Arc<App>) {}
