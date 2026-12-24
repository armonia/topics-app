//! `native/server-chat` in the server without Bun.

use std::sync::Arc;

use axum::Router;
use topics_server_chat::api::TurnBodyFlushers;
use topics_server_core::Ctx;

use crate::App;

pub(crate) mod git;
pub(crate) mod hub_ports;
mod keepers;
pub(crate) mod ports;
mod resume;
pub(crate) mod route;
mod stale;
mod state;
mod sweeps;
mod turns;

pub(crate) use turns::Headless;
pub(crate) use state::TurnEnds;

pub fn install(app: &Arc<App>) {
    state::install(app);
    hub_ports::install(app);
    app.services.put(Arc::new(Headless::new(app)));
}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

/// What a live turn has not written yet is written when the server stops: the
/// task is dropped with the runtime, before the process exits.
struct FlushOnStop(Arc<TurnBodyFlushers>);

impl Drop for FlushOnStop {
    fn drop(&mut self) {
        let failed = self.0.flush_all();
        if failed > 0 {
            eprintln!("[chat] {failed} live turn(s) could not be written while stopping");
        }
    }
}

pub fn start(app: &Arc<App>) {
    let flush = FlushOnStop(app.services.get::<TurnBodyFlushers>());
    tokio::spawn(async move {
        let _flush = flush;
        std::future::pending::<()>().await;
    });
    app.services.get::<Headless>().on(tokio::runtime::Handle::current());
    turns::listen_for_stray_answers(app);
    keepers::start(app.clone(), tokio::runtime::Handle::current());
    let resume = resume::Resume::new(app.clone(), tokio::runtime::Handle::current());
    // Before the first request: a row the restart cut is closed, and told, first.
    match resume.boot_partial_sweep() {
        Ok((0, 0)) => {}
        Ok((cleared, kept)) => eprintln!("[ripresa] boot: {cleared} half-written row(s) closed, {kept} chat(s) kept"),
        Err(error) => eprintln!("[ripresa] boot sweep failed: {error}"),
    }
    resume.start();
    sweeps::start(app.clone(), tokio::runtime::Handle::current());
    stale::start(app.clone(), tokio::runtime::Handle::current());
}
