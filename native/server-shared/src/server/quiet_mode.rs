//! `scripts/lib/db/quiet-mode.ts`: a server that acts on nothing outside itself.

use std::collections::BTreeSet;
use std::sync::Mutex;

use crate::api::Env;
use crate::services::app_settings::js_trim;

pub const QUIET_ENV: &str = "TOPICS_QUIET";
pub const QUIET_KEEP_ENV: &str = "TOPICS_QUIET_KEEP";

pub fn is_quiet_mode(env: &Env) -> bool {
    env.get(QUIET_ENV).is_some_and(|raw| matches!(js_trim(raw).to_lowercase().as_str(), "1" | "true" | "yes"))
}

fn quiet_keeps(what: &str, env: &Env) -> bool {
    let Some(raw) = env.get(QUIET_KEEP_ENV).filter(|v| !v.is_empty()) else { return false };
    let lower = what.to_lowercase();
    raw.split(',').map(js_trim).any(|f| !f.is_empty() && lower.contains(&f.to_lowercase()))
}

static SAID: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

/// True (skip the start) in quiet mode, with one log line per kind of start.
pub fn quiet_skip(what: &str, env: &Env) -> bool {
    if !is_quiet_mode(env) || quiet_keeps(what, env) {
        return false;
    }
    if SAID.lock().unwrap_or_else(|e| e.into_inner()).insert(what.to_string()) {
        eprintln!("[quiet] {what}: off ({QUIET_ENV}=1)");
    }
    true
}

/// Why the resume of cut turns does not run now: `quiet`, `not_primary`, or
/// `None` when it may run.
pub fn resume_refusal(quiet: bool, lease_configured: bool, is_primary: impl FnOnce() -> bool) -> Option<&'static str> {
    if quiet {
        return Some("quiet");
    }
    if lease_configured && !is_primary() {
        return Some("not_primary");
    }
    None
}
