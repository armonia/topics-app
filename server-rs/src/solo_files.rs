//! Files and git when this process is the whole server: the adapter of
//! `files_slice.rs` with the host and the watchers of the wiring
//! (`native/server-app/src/wire/files.rs`).

use std::sync::Arc;

use axum::Router;
use topics_server_core::Slice;
use topics_server_files::host::ServerHost;
use topics_server_files::watch::Watchers;

use crate::{files_slice, App};

/// Routes with their state and guard already applied.
pub fn router(app: &Arc<App>) -> Router {
    let Some(solo) = &app.solo else { return Router::new() };
    let (Some(host), Some(watchers)) = (solo.services.find::<ServerHost>(), solo.services.find::<Watchers>()) else {
        eprintln!("[solo] not wired: server-app::wire::files::install");
        return Router::new();
    };
    files_slice::Files::alone(host, watchers)
        .router()
        .with_state(solo.ctx.clone())
        .route_layer(axum::middleware::from_fn_with_state(app.clone(), crate::slices::guard))
}
