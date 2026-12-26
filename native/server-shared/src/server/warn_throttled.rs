//! `server/lib/warn-throttled.ts`: one warning per key per window.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use topics_server_core::js;

const DEFAULT_WINDOW_MS: i64 = 60_000;
/// Above this many remembered keys, the ones whose window has passed are dropped.
const SWEEP_ABOVE: usize = 256;

static LAST_WARN_AT: LazyLock<Mutex<HashMap<String, i64>>> = LazyLock::new(Mutex::default);

/// Whether `key` may warn at `now`; remembers it when it does.
pub fn warn_due(key: &str, now: i64) -> bool {
    let mut last = LAST_WARN_AT.lock().unwrap_or_else(|e| e.into_inner());
    if last.get(key).is_some_and(|at| now - at < DEFAULT_WINDOW_MS) {
        return false;
    }
    if last.len() >= SWEEP_ABOVE {
        last.retain(|_, at| now - *at < DEFAULT_WINDOW_MS);
    }
    last.insert(key.to_string(), now);
    true
}

/// `message` goes to stderr at most once per window for a given `key`.
pub fn warn_throttled(key: &str, message: &str) {
    if warn_due(key, js::now_ms()) {
        eprintln!("{message}");
    }
}

/// Number of remembered keys, for tests.
pub fn warn_throttled_size() -> usize {
    LAST_WARN_AT.lock().unwrap_or_else(|e| e.into_inner()).len()
}
