//! Claude Code cloud sessions (`server/providers/claude-cloud`): the chat
//! provider, the cloud as a node of the remote lane, and the accounts, logins,
//! seats and gates around it.
//!
//! Everything the Bun modules kept to themselves is a value the caller owns:
//! where the API answers ([`api::ApiBase`]), the caches of the logins
//! ([`creds::Logins`]), the capacity reader, the clock, the log.

pub mod account_load;
pub mod accounts;
pub mod api;
pub mod capacity;
pub mod commands;
pub mod creds;
pub mod declared_wait;
pub mod doing;
pub mod delivery_bundle;
pub mod events;
mod flight;
pub mod gate;
pub mod http;
mod js;
pub mod keychain;
pub mod mac_bridge;
pub mod node;
pub mod origin;
pub mod permission_policy;
pub mod provider;
pub mod push_refusal;
pub mod repo_refusals;
pub mod session;
pub mod session_prompt;
pub mod slots;
pub mod usage;

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard};

/// Milliseconds since the epoch.
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;
/// One line for the server's log.
pub type Log = Arc<dyn Fn(&str) + Send + Sync>;
pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

pub fn system_clock() -> Clock {
    Arc::new(|| std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64))
}

/// A panic elsewhere must not take the cloud down with a poisoned lock.
pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}
