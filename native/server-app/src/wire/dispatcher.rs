//! `native/server-dispatcher` in the server without Bun: the crate has the
//! `Dispatch` trait and no dispatcher, so nothing here launches a card.

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use crate::App;

/// Said at boot: a board that stays still must not look like an idle one.
const NOT_WIRED: &str = "[dispatcher] not wired: server-dispatcher::TaskDispatcher: no card will be launched";

pub fn install(_app: &Arc<App>) {}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

/// `start` runs once per server, so this is one line per boot.
pub fn start(_app: &Arc<App>) {
    eprintln!("{NOT_WIRED}");
}
