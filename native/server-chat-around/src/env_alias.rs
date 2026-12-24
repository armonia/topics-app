//! One warning per deprecated environment name (`server/lib/env-alias.ts`).

use std::collections::HashSet;
use std::sync::{LazyLock, Mutex};

static WARNED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);

/// Warns the first time `alias` supplies a value; the message, when it warned.
pub fn warn_deprecated_env(alias: &str, canonical: &str) -> Option<String> {
    if !WARNED.lock().unwrap_or_else(|p| p.into_inner()).insert(alias.to_string()) {
        return None;
    }
    let message = format!("[env] {alias} is deprecated; use {canonical} instead. The old name is still honoured for now but will be removed.");
    eprintln!("{message}");
    Some(message)
}

/// Test seam: forgets which aliases already warned.
pub fn reset_deprecated_env_warnings() {
    WARNED.lock().unwrap_or_else(|p| p.into_inner()).clear();
}
