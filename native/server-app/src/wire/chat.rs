//! `native/server-chat` in the server without Bun.

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use crate::App;

mod ports;
mod resume;
pub(crate) mod route;
mod stale;
mod state;

pub(crate) use state::{announce_turn, set_turn, TurnEnds};

pub fn install(app: &Arc<App>) {
    state::install(app);
}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

pub fn start(app: &Arc<App>) {
    let resume = resume::Resume::new(app.clone(), tokio::runtime::Handle::current());
    // Before the first request: a row the restart cut is closed, and told, first.
    match resume.boot_partial_sweep() {
        Ok((0, 0)) => {}
        Ok((cleared, kept)) => eprintln!("[ripresa] boot: {cleared} half-written row(s) closed, {kept} chat(s) kept"),
        Err(error) => eprintln!("[ripresa] boot sweep failed: {error}"),
    }
    resume.start();
    stale::start(app.clone(), tokio::runtime::Handle::current());
}
