//! Areas `housekeeping`, `processes` and `integrations` of
//! `native/server-system-around`: their routes, services, timers and watchers.
//!
//! What another crate owns and does not offer is answered with a
//! `not wired: <crate>::<function>` error, or the job that needs it is left off
//! with that line in the log. Nothing here invents an answer.

use std::sync::Arc;

use axum::response::Response;
use axum::Router;
use topics_server_core::Ctx;

use crate::App;

/// A method these routes do not answer: Bun's 404, not the server's 501.
async fn unmatched() -> Response {
    super::not_found()
}

mod boot;
mod cards;
mod census;
mod discord;
mod follow;
mod freezer;
mod leftovers;
mod orphans;
mod placement;
mod release;
mod terminals;
mod timers;
mod translation;

#[cfg(test)]
pub(crate) use freezer::Probes;
pub(crate) use freezer::{Freezer, SwapLedger};
pub(crate) use release::release_after_land;
pub(super) use discord::presence_counts;
pub(super) use follow::route_sessions;

pub fn install(app: &Arc<App>) {
    boot::install(app);
    terminals::install(app);
    translation::install(app);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    terminals::router(app).merge(translation::router(app)).merge(placement::router(app))
}

pub fn start(app: &Arc<App>) {
    boot::start(app);
    timers::start(app);
    translation::start(app);
    placement::start(app);
}

/// `process.env.TOPICS_E2E === "1"`: the test server holds many timers still.
fn e2e() -> bool {
    std::env::var("TOPICS_E2E").is_ok_and(|v| v == "1")
}

/// `quietSkip` (`lib/quiet-mode.ts`): a copy acts on nothing outside itself.
fn quiet_skip(what: &str) -> bool {
    let quiet = std::env::var("TOPICS_QUIET").is_ok_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
    if !quiet {
        return false;
    }
    let lower = what.to_lowercase();
    let keep = std::env::var("TOPICS_QUIET_KEEP").unwrap_or_default();
    if keep.split(',').any(|f| !f.trim().is_empty() && lower.contains(&f.trim().to_lowercase())) {
        return false;
    }
    println!("[quiet] {what}: off (TOPICS_QUIET=1)");
    true
}

pub(super) fn set_reasoning_helper(app: &App, path: Option<String>) {
    translation::set_helper(app, path);
}