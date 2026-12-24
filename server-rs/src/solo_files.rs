//! Files and git when this process is the whole server.

use std::sync::Arc;

use axum::Router;

use crate::App;

/// Routes with their state and guard already applied.
pub fn router(_app: &Arc<App>) -> Router {
    Router::new()
}
