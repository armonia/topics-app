//! What the server lets go of, stops and writes down before it ends
//! (`gracefulShutdown`, `server/boot/timers-shutdown.ts`), in Bun's order.
//!
//! These steps come before those of every area: the chats' own step aborts the
//! turns, and after it nobody can tell any more which cards were at work.

use std::future::Future;
use std::sync::{Arc, Weak};

use topics_server_dispatcher::engine::Handle;
use topics_server_metering::api::BudgetGovernor;
use topics_server_review::api::checks::Brakes;
use topics_server_shared::server::shutdown_hooks::ShutdownHooks;

use super::review::Previews;
use super::system_around::Freezer;
use crate::App;

/// First of all the starts: the steps run in the order they were registered.
pub fn register(app: &Arc<App>) {
    let Some(hooks) = app.services.find::<ShutdownHooks>() else { return };
    // A stopped process holds a SIGTERM until it is continued, and only the brake
    // that is about to go away would continue it: both let go before anything is killed.
    step(app, &hooks, "commands the load brake stopped", |app| async move {
        if let Some(governor) = app.services.find::<BudgetGovernor>() {
            blocking(move || governor.thaw_all()).await;
        }
    });
    step(app, &hooks, "commands the memory brake stopped", |app| async move {
        if let Some(freezer) = app.services.find::<Freezer>() {
            blocking(move || freezer.thaw_all("shutdown")).await;
        }
    });
    // Left alone they would end on a verdict nobody reads, beside the next server's own.
    step(app, &hooks, "checks of the cards", |app| async move {
        if let Some(brakes) = app.services.find::<Brakes>() {
            brakes.stop_review_checks().await;
        }
    });
    // Marked before it stops: the note on a card a restart cut is written only for a marked one.
    step(app, &hooks, "cards at work", |app| async move {
        if let Some(dispatcher) = app.services.find::<Handle>() {
            dispatcher
                .run(|engine| async move {
                    engine.mark_interrupted("shutdown");
                    engine.shutdown();
                })
                .await;
        }
    });
    step(app, &hooks, "previews", |app| async move {
        if let Some(previews) = app.services.find::<Previews>() {
            previews.teardown_all().await;
        }
    });
}

fn step<Fut>(app: &Arc<App>, hooks: &ShutdownHooks, name: &'static str, work: impl FnOnce(Arc<App>) -> Fut + Send + 'static)
where
    Fut: Future<Output = ()> + Send + 'static,
{
    let app: Weak<App> = Arc::downgrade(app);
    hooks.register(name, move || async move {
        if let Some(app) = app.upgrade() {
            work(app).await;
        }
    });
}

/// It reads the process table and signals: off the async threads.
async fn blocking(work: impl FnOnce() + Send + 'static) {
    if let Err(error) = tokio::task::spawn_blocking(work).await {
        eprintln!("[Shutdown] a brake did not let go: {error}");
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::process::CommandExt;
    use std::time::Duration;

    use topics_server_dispatcher::types::RunSlot;
    use topics_server_metering::machine::governor::freezable_runs;
    use topics_server_review::ports::checks::{FreezableRun, RunRegistry};

    use super::*;
    use crate::wire::dispatcher::DispatcherHost;
    use crate::wire::review::ReviewHost;

    async fn interrupted(app: &App) -> (Option<String>, Option<String>) {
        app.ctx.db.read(|db| db.query_row("SELECT interrupted_at, interrupted_by FROM tasks WHERE id = 'c'", [], |r| Ok((r.get(0)?, r.get(1)?)))).await.expect("card")
    }

    /// Until 31/12 a restart left the checks running beside those of the next server,
    /// and a card it cut had no mark: the note that says so was never written.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_stop_ends_the_checks_and_marks_the_cards_at_work() {
        let app = crate::wire::nodes::test_app("shutdown");
        let card = "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('c', 'p', 'x', 'in_progress', 'x', 'x')";
        app.ctx.db.write(move |db| db.execute_batch(&format!("PRAGMA foreign_keys = OFF; {card}"))).await.expect("card");
        let dispatcher = Arc::new(Handle::spawn(Arc::new(DispatcherHost { app: app.clone() })).expect("dispatcher"));
        app.services.put(dispatcher.clone());
        let slot = RunSlot { run_id: 1, session_key: "topic:c".into(), ..RunSlot::default() };
        dispatcher.run(move |engine| async move { drop(engine.core.in_flight.borrow_mut().insert("c".into(), slot)) }).await;
        let mut check = std::process::Command::new("sleep").arg("60").process_group(0).spawn().expect("a check");
        let run = FreezableRun { id: "c:unit:shutdown".into(), pid: check.id(), name: "unit".into(), task_id: Some("c".into()), ..FreezableRun::default() };
        run.set_tree_kb(2_000.0);
        run.set_queued(true);
        app.services.get::<ReviewHost>().register_run(Arc::new(run));
        // The load brake and the queue read the same run, as it is now.
        let seen = freezable_runs().into_iter().find(|r| r.id == "c:unit:shutdown").expect("the governor does not see the check");
        assert_eq!((seen.queued, seen.tree_kb, seen.pid), (true, Some(2_000.0), check.id() as i32));

        register(&app);
        app.services.get::<ShutdownHooks>().run(Duration::from_secs(20)).await;

        let gone = (0..100).any(|_| {
            std::thread::sleep(Duration::from_millis(50));
            check.try_wait().expect("wait").is_some()
        });
        let _ = check.kill();
        assert!(gone, "the check outlived the server");
        let (at, by) = interrupted(&app).await;
        assert!(at.is_some() && by.as_deref() == Some("shutdown"), "{at:?} {by:?}");
    }
}
