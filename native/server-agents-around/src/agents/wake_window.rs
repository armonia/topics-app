//! How long an automatic wake waits before it starts the chat's turn
//! (`server/lib/wake-window.ts`).

#[derive(Clone, Copy, Debug)]
pub struct WakeEntry {
    /// When it was queued (ms).
    pub at: f64,
    /// Failure or question: not worth waiting for.
    pub urgent: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct WakeWindows {
    pub urgent_ms: f64,
    pub quiet_ms: f64,
    pub max_ms: f64,
}

pub const CALM_WAKE_QUIET_MS: f64 = 180_000.0;
pub const CALM_WAKE_MAX_MS: f64 = 900_000.0;

/// The e2e bench's calm windows, only for a server started with `TOPICS_E2E=1`.
fn bench_on() -> bool {
    std::env::var("TOPICS_E2E").is_ok_and(|v| v == "1")
}

pub fn calm_wake_quiet_ms() -> f64 {
    if bench_on() { 1_500.0 } else { CALM_WAKE_QUIET_MS }
}

pub fn calm_wake_max_ms() -> f64 {
    if bench_on() { 6_000.0 } else { CALM_WAKE_MAX_MS }
}

/// The moment (ms) the queued entries should go out; `None` for none.
pub fn wake_deadline(entries: &[WakeEntry], w: &WakeWindows) -> Option<f64> {
    let mut deadline: Option<f64> = None;
    let mut take = |t: f64| deadline = Some(deadline.map_or(t, |d| d.min(t)));
    let (mut first_calm, mut last_calm) = (f64::INFINITY, f64::NEG_INFINITY);
    for e in entries {
        if e.urgent {
            take(e.at + w.urgent_ms);
        } else {
            first_calm = first_calm.min(e.at);
            last_calm = last_calm.max(e.at);
        }
    }
    if last_calm > f64::NEG_INFINITY {
        take((last_calm + w.quiet_ms).min(first_calm + w.max_ms));
    }
    deadline
}
