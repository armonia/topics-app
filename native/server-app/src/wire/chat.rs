//! `native/server-chat` in the server without Bun.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use topics_server_chat::api::{TurnBodyFlushers, TurnLedger};
use topics_server_core::Ctx;
use topics_server_prompt::service::PromptService;
use topics_server_providers::registry::Registry;
use topics_server_shared::server::shutdown_hooks::ShutdownHooks;

use crate::App;

pub(crate) mod git;
pub(crate) mod hub_ports;
mod keepers;
pub(crate) mod ports;
mod reattach;
mod resume;
pub(crate) mod route;
mod stale;
mod state;
mod sweeps;
mod turns;

pub(crate) use sweeps::busy_sessions;
pub(crate) use turns::Headless;
pub(crate) use state::TurnEnds;

/// Within the shutdown's limit for one step.
const STOP_GRACE: Duration = Duration::from_millis(3500);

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

/// Set once the shutdown has begun.
#[derive(Default)]
pub(crate) struct Stopping(pub(crate) AtomicBool);

struct PendingResume(Arc<resume::Resume>);

/// The reattach and the resume post turns to the chat route: they start once
/// every area has started, the providers among them.
pub(crate) fn start_resume(app: &Arc<App>) {
    if let Some(pending) = app.services.find::<PendingResume>() {
        pending.0.start();
    }
}

/// Bun's `stopAllProviders` of the shutdown: a turn that cannot outlive the
/// process is ended and says so, one in a process of its own is let go. Then
/// what the live turns still hold is written.
fn register_shutdown(app: &Arc<App>) {
    app.services.put(Arc::new(Stopping::default()));
    let Some(hooks) = app.services.find::<ShutdownHooks>() else { return };
    let weak = Arc::downgrade(app);
    hooks.register("chat turns", move || async move {
        let Some(app) = weak.upgrade() else { return };
        app.services.get::<Stopping>().0.store(true, Ordering::SeqCst);
        if let Some(flushers) = app.services.find::<TurnBodyFlushers>() {
            flushers.flush_all();
        }
        if let Some(registry) = app.services.find::<Registry>() {
            registry.stop_all(STOP_GRACE).await;
        }
        // An aborted turn closes its row on its own task.
        if let Some(prompt) = app.services.find::<PromptService>() {
            let until = tokio::time::Instant::now() + STOP_GRACE / 2;
            let open = |app: &App| app.services.find::<std::sync::Mutex<TurnLedger>>().is_some_and(|l| state::lock(&l).snapshot().open.iter().any(|s| prompt.streams().is_streaming(&s.session_key).is_some()));
            while open(&app) && tokio::time::Instant::now() < until {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }
    });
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
    app.services.put(Arc::new(PendingResume(resume)));
    register_shutdown(app);
    sweeps::start(app.clone(), tokio::runtime::Handle::current());
    stale::start(app.clone(), tokio::runtime::Handle::current());
}
