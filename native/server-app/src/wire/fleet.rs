//! `native/server-fleet` in the server without Bun.
//!
//! Two halves with no state in common: `processes` (commands, scripts, reapers)
//! and `machines` (other computers, pairing, health, memory, primary).

pub(crate) mod machines;
pub use machines::primary_commands;
pub(crate) mod processes;

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use crate::App;

/// The client that talks to the paired nodes, for the dispatcher's remote lane:
/// the same one the machine routes use, so it signs with the primary's epoch.
pub(crate) fn node_client(app: &App) -> Option<Arc<machines::Client>> {
    machines::node_client(app)
}

pub fn install(app: &Arc<App>) {
    processes::install(app);
    machines::install(app);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    processes::router(app).merge(machines::router(app))
}

pub fn start(app: &Arc<App>) {
    processes::start(app);
    machines::start(app);
}
