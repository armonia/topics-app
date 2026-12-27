//! `bash-timeout.ts`: how long a native `bash` call may run.

use serde_json::Value;

pub const DEFAULT_BASH_TIMEOUT_MS: u64 = 120_000;
pub const MAX_BASH_TIMEOUT_MS: u64 = 600_000;

/// What the kill of a timed-out command tells the model.
pub const BASH_TIMEOUT_HINT: &str = "Pass a larger \"timeout\" (milliseconds, up to 600000), or start a longer command with run_command and follow it with wait_for_process. A background command is capped too (10 minutes by default): if that is not enough, shorten the work or schedule it.";

/// The model's `timeout` when it is a positive number, capped; else the context's default.
pub fn resolve_bash_timeout_ms(requested: Option<&Value>, fallback_ms: u64) -> u64 {
    match requested.and_then(Value::as_f64) {
        // `Math.round` of a positive number; a value under 0.5 is a zero deadline, as there.
        Some(n) if n.is_finite() && n > 0.0 => (n.round() as u64).min(MAX_BASH_TIMEOUT_MS),
        _ => fallback_ms,
    }
}
