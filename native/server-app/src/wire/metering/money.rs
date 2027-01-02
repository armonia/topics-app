//! The money, machine and review areas of `native/server-metering` in the server
//! without Bun: their services, the ports answered by the neighbours, the usage
//! routes that are about budgets and quota, and the timers Bun arms for them.

pub(in crate::wire) mod alerts;
mod governor;
pub(in crate::wire) mod heat;
pub(in crate::wire) mod host;
mod machine;
#[cfg(test)]
pub(in crate::wire) mod quota_fixture;
mod quota_use;
mod routes;
mod services;

pub(in crate::wire) use governor::start_times;
pub(in crate::wire) use quota_use::forget_quota_use;
pub(in crate::wire) use services::{message_quota_pct, points_per_usd};

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use crate::App;

pub(in crate::wire) use services::MoneyServices;

pub fn install(app: &Arc<App>) {
    services::install(app);
    machine::install(app);
    heat::install(app);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    routes::router(app).merge(heat::router(app))
}

pub fn start(app: &Arc<App>) {
    services::start(app);
    machine::start(app);
    heat::start(app);
}

/// Whether this process runs under the test bench.
fn e2e() -> bool {
    std::env::var("TOPICS_E2E").is_ok_and(|v| v == "1")
}

/// `quietSkip(what)` of `lib/quiet-mode.ts`: `server-shared` does not offer it yet.
fn quiet_skip(what: &str) -> bool {
    let var = |name: &str| std::env::var(name).unwrap_or_default();
    let quiet = matches!(var("TOPICS_QUIET").trim().to_lowercase().as_str(), "1" | "true" | "yes");
    let lower = what.to_lowercase();
    let kept = var("TOPICS_QUIET_KEEP").split(',').any(|f| !f.trim().is_empty() && lower.contains(&f.trim().to_lowercase()));
    if !quiet || kept {
        return false;
    }
    println!("[quiet] {what}: off (TOPICS_QUIET=1)");
    true
}

/// `bootTimerDelay` of `lib/boot-timer-delay.ts`.
fn boot_timer_delay(ms: u64) -> u64 {
    let cap = std::env::var("TOPICS_TEST_BOOT_TIMER_MS").ok().and_then(|raw| raw.trim().parse::<u64>().ok());
    cap.filter(|cap| *cap > 0).map_or(ms, |cap| ms.min(cap))
}
