//! Mail: the receiving round, its rules, the waits for a mail and the send of one.

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use crate::App;

pub fn install(_app: &Arc<App>) {}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

pub fn start(_app: &Arc<App>) {}
