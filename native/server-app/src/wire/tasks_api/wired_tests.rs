//! Every neighbour the task routes declare is reached by `call`. One left out answers «not wired» only when a
//! route first needs it, in production.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::mpsc;
use std::time::Duration;

use topics_server_tasks_api::NAMES;

use super::owners_tests::app;
use super::{call, Env};

/// The launch engine is switched on at boot (`wire/mod.rs`), not in a test app: these seven can only say it is missing
/// here. On a server that is up they are answered: `tests/e2e/dispatch-engine-wired.spec.ts` asks them for real.
const NEED_THE_ENGINE: [&str; 7] = [
    "dispatcher_resume",
    "dispatcher_defer_wait",
    "dispatcher_cancel_remote_run",
    "dispatcher_busy_count",
    "dispatcher_admission_preview",
    "dispatcher_node_status",
    "dispatcher_node_run_doing",
];

#[tokio::test(flavor = "multi_thread")]
async fn every_declared_port_is_reached() {
    let app = app("wired");
    let runtime = tokio::runtime::Handle::current();
    let mut unwired = Vec::new();
    // The list is the declaration's own, so a new port is asked here with no edit.
    for name in NAMES {
        let (app, runtime, said) = (app.clone(), runtime.clone(), mpsc::channel());
        let (send, receive) = said;
        std::thread::spawn(move || {
            let _inside = runtime.enter();
            // No argument at all: a port that dislikes it, fails or panics has still been reached.
            let answer = catch_unwind(AssertUnwindSafe(|| call(&Env { app }, name, Vec::new())));
            let _ = send.send(match answer {
                Ok(Err(e)) => e.to_string(),
                _ => String::new(),
            });
        });
        // One still working after this long was reached too.
        let error = receive.recv_timeout(Duration::from_secs(5)).unwrap_or_default();
        let only_the_engine = NEED_THE_ENGINE.contains(name) && error.contains("server-dispatcher::engine::Handle");
        if error.contains("not wired") && !only_the_engine {
            unwired.push(format!("{name}: {error}"));
        }
    }
    assert!(unwired.is_empty(), "declared and answered «not wired»: {unwired:#?}");
}
