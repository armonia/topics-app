//! `lib/codex-usage-watch.ts`: a Codex wall ends when the quota sampler says
//! the plan has room again.

use super::ports::{CodexHost, QuotaSample};

/// Lifts the hold when every Codex reading taken after it was set shows room.
pub fn release_if_usage_freed(host: &dyn CodexHost, now_ms: i64) -> bool {
    let Some(hold) = host.provider_hold(now_ms, "codex") else { return false };
    if hold.window.as_deref() == Some("api-down") {
        return false;
    }
    let Some(readings) = host.quota_readings() else { return false };
    let since = hold.since_ms.unwrap_or(now_ms) as f64;
    let fresh = |r: Option<QuotaSample>| r.filter(|r| r.t * 1000.0 > since && r.t * 1000.0 <= now_ms as f64);
    let mut roomy = readings.iter().filter(|r| r.provider == "codex" && fresh(r.week).is_some()).peekable();
    if roomy.peek().is_none() {
        return false;
    }
    if !roomy.all(|r| r.week.is_some_and(|w| w.pct < 100.0) && !fresh(r.five_h).is_some_and(|f| f.pct >= 100.0)) {
        return false;
    }
    host.clear_provider_hold("codex");
    true
}
