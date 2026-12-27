//! How a synchronous port of the engine thread waits, and the one line a
//! missing neighbour gets.

use std::collections::HashSet;
use std::future::Future;
use std::sync::{Mutex, OnceLock, PoisonError};

use tokio::runtime::Handle;
use topics_server_dispatcher::ports::{PortError, PortFuture, PortResult};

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
