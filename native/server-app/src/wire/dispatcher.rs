//! `native/server-dispatcher` in the server without Bun: the engine on this
//! process's database, with its ports answered by the neighbours.

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use crate::App;

mod engine_ports;
mod host_ports;

/// What implements `server_dispatcher::ports::Ports`: the store and `HostPorts`
/// in `dispatcher/host_ports*`, every other port trait in `dispatcher/engine_ports*`.
pub(crate) struct DispatcherHost {
    pub app: Arc<App>,
}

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
