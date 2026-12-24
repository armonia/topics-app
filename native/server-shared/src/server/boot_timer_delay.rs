//! `server/lib/boot-timer-delay.ts`: test-only cap on the first delay of the
//! boot timers.

use crate::api::Env;
use crate::services::app_settings::js_trim;

pub const BOOT_TIMER_ENV: &str = "TOPICS_TEST_BOOT_TIMER_MS";

pub fn boot_timer_delay(ms: f64, env: &Env) -> f64 {
    let raw = env.get(BOOT_TIMER_ENV).map(|v| js_trim(v)).unwrap_or("");
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return ms;
    }
    let cap: f64 = raw.parse().unwrap_or(f64::INFINITY);
    if cap > 0.0 {
        // `Math.min` answers NaN for a NaN delay.
        if ms.is_nan() { ms } else { ms.min(cap) }
    } else {
        ms
    }
}
