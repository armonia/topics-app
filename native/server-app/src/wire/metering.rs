//! `native/server-metering` in the server without Bun: one module per group.

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use crate::App;

pub(super) mod money;
pub(crate) mod schedule;
pub(super) use money::forget_quota_use;
pub(super) use money::heat;
pub(super) use schedule::test_advance;

pub fn install(app: &Arc<App>) {
    money::install(app);
    schedule::install(app);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    Router::new().merge(money::router(app)).merge(schedule::router(app))
}

pub fn start(app: &Arc<App>) {
    money::start(app);
    schedule::start(app);
}
