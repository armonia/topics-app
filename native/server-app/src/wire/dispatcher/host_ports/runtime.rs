//! Where the work of a port runs: the server's runtime, a thread of its own, or
//! the headless turns of the chat area.

use std::collections::HashSet;
use std::future::Future;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Duration;

use serde_json::Value;
use tokio::runtime::Handle;
use topics_server_chat::turn::headless_turns::HeadlessOptions;
use topics_server_claude_code::api::ClaudeCode;
use topics_server_dispatcher::ports::{PortError, PortFuture, PortResult};
use topics_server_native_agent::host::NativeAgent;

static MAIN: OnceLock<Handle> = OnceLock::new();

/// The server's runtime, for the futures of other areas. `dispatcher::start`
/// calls it with `Handle::current()` before the engine is spawned.
pub(in crate::wire::dispatcher) fn set_main_runtime(handle: Handle) {
    let _ = MAIN.set(handle);
}

/// One log line per missing neighbour; the text is what the caller may throw.
pub(in crate::wire::dispatcher) fn not_wired(what: &str) -> String {
    static SAID: Mutex<Option<HashSet<String>>> = Mutex::new(None);
    let line = format!("not wired: {what}");
    if SAID.lock().unwrap_or_else(PoisonError::into_inner).get_or_insert_with(HashSet::new).insert(line.clone()) {
        eprintln!("[dispatcher] {line}");
    }
    line
}

/// Waits for a future from a synchronous port, on a thread of its own.
pub(in crate::wire::dispatcher) fn wait<F>(future: F) -> Result<F::Output, String>
where
    F: Future + Send,
    F::Output: Send,
{
    let runtime = match MAIN.get() {
        Some(main) => main.clone(),
        None => Handle::try_current().map_err(|e| e.to_string())?,
    };
    std::thread::scope(|scope| scope.spawn(move || runtime.block_on(future)).join().map_err(|_| "the call stopped".to_string()))
}

/// A future that runs on the server's runtime and is awaited by the engine.
pub(in crate::wire::dispatcher) fn on_main<T: Send + 'static>(future: impl Future<Output = PortResult<T>> + Send + 'static) -> PortFuture<PortResult<T>> {
    Box::pin(async move {
        let Some(main) = MAIN.get() else { return Err(PortError::new(not_wired("dispatcher::host_ports::set_main_runtime"))) };
        main.spawn(future).await.unwrap_or_else(|e| Err(PortError::new(e.to_string())))
    })
}

/// Blocking work (git, a turn followed to its end) on a thread outside every runtime.
pub(in crate::wire::dispatcher) fn on_thread<T: Send + 'static>(work: impl FnOnce() -> PortResult<T> + Send + 'static) -> PortFuture<PortResult<T>> {
    let (answer, wait) = tokio::sync::oneshot::channel();
    let spawned = std::thread::Builder::new().name("dispatcher-work".into()).spawn(move || {
        let _ = answer.send(work());
    });
    Box::pin(async move {
        spawned.map_err(|e| PortError::new(e.to_string()))?;
        wait.await.unwrap_or_else(|_| Err(PortError::new("the call stopped")))
    })
}

pub(super) fn headless_options(opts: &Value) -> HeadlessOptions {
    let ms = |key: &str| opts[key].as_f64().filter(|n| n.is_finite()).map(|n| n as i64);
    HeadlessOptions { timeout_ms: ms("timeoutMs").unwrap_or(0), idle_ms: ms("idleMs") }
}

/// The providers that keep a turn alive across a restart, as `liveTurnOwner` asks them.
pub(super) async fn live_turn_owner(app: Arc<crate::App>, session_key: String) -> Option<&'static str> {
    let mut claims: Vec<(&'static str, bool)> = Vec::new();
    if let Some(native) = app.services.find::<NativeAgent>().and_then(|agent| agent.current()) {
        if native.has_live_session(&session_key).await {
            let alive = native.live_detached_sessions().await.map_or(true, |live| live.contains(&session_key));
            claims.push(("topics", alive));
        }
    }
    if let Some(claude) = app.services.find::<crate::wire::claude_code::ClaudeCodeEngine>().and_then(|e| e.get()) {
        if claude.has_live_session(&session_key).await {
            claims.push(("claude-code", true));
        }
    }
    claims.iter().find(|(_, alive)| *alive).or_else(|| claims.first()).map(|(name, _)| *name)
}

pub(super) fn missing_headless() -> PortError {
    PortError::new(not_wired("server-app::wire::chat::Headless"))
}

pub(super) fn headless(app: &crate::App) -> Option<Arc<crate::wire::chat::Headless>> {
    app.services.find::<crate::wire::chat::Headless>()
}

/// `worktreeReadyMs`.
pub(super) fn ready_timeout() -> Duration {
    let written = std::env::var("TOPICS_WORKTREE_READY_MS").ok().and_then(|v| v.parse::<u64>().ok()).filter(|n| *n > 0);
    Duration::from_millis(written.unwrap_or(600_000).max(60_000))
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[test]
    fn a_worktree_is_waited_for_as_long_as_the_variable_says_and_never_under_a_minute() {
        std::env::set_var("TOPICS_WORKTREE_READY_MS", "90000");
        assert_eq!(ready_timeout(), Duration::from_millis(90_000));
        std::env::set_var("TOPICS_WORKTREE_READY_MS", "5");
        assert_eq!(ready_timeout(), Duration::from_secs(60));
        std::env::remove_var("TOPICS_WORKTREE_READY_MS");
        assert_eq!(ready_timeout(), Duration::from_secs(600));
    }
}
