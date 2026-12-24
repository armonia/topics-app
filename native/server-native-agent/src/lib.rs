//! Topics' own agent (`server/providers/native` and the native sub-agents),
//! without a transport and without a switch: nothing here runs until a host
//! calls it.
//!
//! [`api`] is what other crates use. [`ports`] is what this crate needs from
//! files other cards translate; the host implements those traits.

pub mod access;
pub mod api;
pub mod engine;
pub mod guard;
pub mod mcp;
pub mod ports;
pub mod session;
pub mod shell;
pub mod subagent;
pub mod tools;
pub mod host;

// Files of the turn host (`native/turn-host`), the other Rust home of these
// rules, compiled here too: one text for the in-process and the detached turn.
// They name each other from the crate root.
#[path = "../../turn-host/src/heavy.rs"]
#[allow(dead_code)]
mod heavy;
#[path = "../../turn-host/src/hooks.rs"]
#[allow(dead_code)]
mod hooks;
#[path = "../../turn-host/src/js_path.rs"]
#[allow(dead_code)]
mod js_path;
#[path = "../../turn-host/src/js_text.rs"]
#[allow(dead_code)]
mod js_text;
#[path = "../../turn-host/src/json_text.rs"]
#[allow(dead_code)]
mod json_text;
#[path = "../../turn-host/src/live_checkout.rs"]
#[allow(dead_code)]
mod live_checkout;
#[path = "../../turn-host/src/platform.rs"]
#[allow(dead_code)]
mod platform;
#[path = "../../turn-host/src/thinking.rs"]
#[allow(dead_code)]
mod thinking;
// `worktreeRootDir()` with the refusals on a typed root, as `server-projects` has it.
#[path = "../../server-projects/src/roots.rs"]
#[allow(dead_code)]
mod roots;

/// What `roots.rs` reads of its crate's `Env`.
pub(crate) struct Env {
    pub home: std::path::PathBuf,
    pub topics_home: std::path::PathBuf,
    pub worktrees_dir: Option<String>,
}

/// `auth::home` of the turn host.
mod auth {
    pub fn home() -> std::path::PathBuf {
        crate::platform::home_var().map(std::path::PathBuf::from).unwrap_or_else(|| "/".into())
    }
}

/// `lock` of the turn host: a poisoned mutex still holds its value.
pub(crate) fn lock<T: ?Sized>(m: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}
