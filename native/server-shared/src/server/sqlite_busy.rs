//! `server/lib/sqlite-busy.ts`: the database saying "another connection holds
//! the lock", which is a reason to try again later.

use std::fmt::Display;
use std::time::Duration;

/// Waits between tries of a write the database refused as busy.
pub const BUSY_RETRY_DELAYS_MS: &[u64] = &[
    1_000, 2_000, 5_000, 10_000, 30_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000,
    60_000, 60_000, 60_000, 60_000,
];

/// `code` is the error's `code` ("" without one), `text` what it prints as.
pub fn is_sqlite_busy(code: &str, text: &str) -> bool {
    let said = format!("{code} {text}").to_ascii_lowercase();
    ["sqlite_busy", "sqlite_locked", "database is locked"].iter().any(|w| said.contains(w))
}

/// [`is_sqlite_busy`] for an error of this process's SQLite.
pub fn is_busy(error: &topics_server_core::rusqlite::Error) -> bool {
    use topics_server_core::rusqlite::ffi::ErrorCode;
    matches!(error.sqlite_error_code(), Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked))
        || is_sqlite_busy("", &error.to_string())
}

/// Runs `write` now and, if the database refuses it as busy, again later on a
/// thread nobody waits on. `Ok(None)`: deferred. `busy` tells which errors are
/// a refusal; any other one is returned on the first try and logged on a retry
/// (where Bun would let it reach the uncaught-exception handler).
pub fn write_when_free<T, E>(
    label: String,
    mut write: impl FnMut() -> Result<T, E> + Send + 'static,
    busy: impl Fn(&E) -> bool + Send + 'static,
    delays_ms: &'static [u64],
    mut warn: impl FnMut(String, &E) + Send + 'static,
) -> Result<Option<T>, E>
where
    T: 'static,
    E: Display + 'static,
{
    let error = match write() {
        Ok(value) => return Ok(Some(value)),
        Err(error) if !busy(&error) => return Err(error),
        Err(error) => error,
    };
    let Some(&first) = delays_ms.first() else {
        warn(given_up(&label, 1), &error);
        return Ok(None);
    };
    warn(retried(&label, first, 1), &error);
    std::thread::spawn(move || {
        let mut delay = first;
        let mut tries = 1;
        loop {
            std::thread::sleep(Duration::from_millis(delay));
            let error = match write() {
                Ok(_) => return,
                Err(error) if !busy(&error) => return eprintln!("[sqlite-busy] {label}: deferred write failed: {error}"),
                Err(error) => error,
            };
            let Some(&next) = delays_ms.get(tries) else { return warn(given_up(&label, tries + 1), &error) };
            delay = next;
            tries += 1;
            warn(retried(&label, delay, tries), &error);
        }
    });
    Ok(None)
}

fn given_up(label: &str, tries: usize) -> String {
    format!("[sqlite-busy] {label}: database still busy after {tries} tries, write given up")
}

fn retried(label: &str, delay: u64, tries: usize) -> String {
    format!("[sqlite-busy] {label}: database busy, write retried in {delay} ms (try {tries})")
}

/// The `catch` of a pass nobody awaits: a busy refusal is a warning, anything
/// else comes back.
pub fn warn_if_busy<E>(label: &str, error: E, busy: impl Fn(&E) -> bool, warn: impl FnOnce(String, &E)) -> Result<(), E> {
    if !busy(&error) {
        return Err(error);
    }
    warn(format!("[sqlite-busy] {label}: database busy, this pass skipped"), &error);
    Ok(())
}
