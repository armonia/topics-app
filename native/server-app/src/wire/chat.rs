//! `native/server-chat` in the server without Bun.

use std::sync::Arc;

use axum::Router;
use topics_server_chat::api::TurnBodyFlushers;
use topics_server_core::Ctx;

use crate::App;

pub(crate) mod git;
pub(crate) mod hub_ports;
mod keepers;
pub(crate) mod ports;
mod reattach;
mod resume;
pub(crate) mod route;
mod stale;
mod state;
mod sweeps;
mod turns;

pub(crate) use turns::Headless;
pub(crate) use state::TurnEnds;

pub fn install(app: &Arc<App>) {
    state::install(app);
    hub_ports::install(app);
    app.services.put(Arc::new(Headless::new(app)));
}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

/// What a live turn has not written yet is written when the server stops: the
/// task is dropped with the runtime, before the process exits.
struct FlushOnStop(Arc<TurnBodyFlushers>);

impl Drop for FlushOnStop {
    fn drop(&mut self) {
        let failed = self.0.flush_all();
        if failed > 0 {
            eprintln!("[chat] {failed} live turn(s) could not be written while stopping");
        }
    }
}

pub fn start(app: &Arc<App>) {
    let flush = FlushOnStop(app.services.get::<TurnBodyFlushers>());
    tokio::spawn(async move {
        let _flush = flush;
        std::future::pending::<()>().await;
    });
    app.services.get::<Headless>().on(tokio::runtime::Handle::current());
    turns::listen_for_stray_answers(app);
    keepers::start(app.clone(), tokio::runtime::Handle::current());
    let resume = resume::Resume::new(app.clone(), tokio::runtime::Handle::current());
    // Before the first request: a row the restart cut is closed, and told, first.
    match resume.boot_partial_sweep() {
        Ok((0, 0)) => {}
        Ok((cleared, kept)) => eprintln!("[ripresa] boot: {cleared} half-written row(s) closed, {kept} chat(s) kept"),
        Err(error) => eprintln!("[ripresa] boot sweep failed: {error}"),
    }
    app.services.put(resume);
    sweeps::start(app.clone(), tokio::runtime::Handle::current());
    stale::start(app.clone(), tokio::runtime::Handle::current());
}

/// The second half of the start, once every service has started: the turns that
/// outlived the restart are picked up, and the others are resumed.
/// `after_decision` runs when the first pass has decided which it gives up.
pub(crate) fn resume_turns(app: &Arc<App>, after_decision: impl FnOnce() + Send + 'static) {
    let resume = app.services.get::<resume::Resume>();
    resume.reattach_survivors();
    resume.start(after_decision);
}

/// The boot hold of a chat, as the sweep takes and leaves it.
#[cfg(test)]
pub(crate) fn hold_at_boot(app: &App, session_key: &str, held: bool) {
    state::set_turn(app, session_key, topics_server_chat::api::TurnSource::Boot, held);
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    /// The pass that gives a cut sub-agent up runs once the sub-agents are
    /// registered, so the parent hears of it from that pass.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_sub_agent_the_boot_gives_up_is_told_to_its_parent() {
        let app = crate::wire::nodes::test_app("cut-child");
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at, archived) VALUES ('p','p','p','parent','x','x',0), ('c','c','c','child','x','x',1);
                     INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at) VALUES ('kid','parent','kid','/tmp','running','topics','child','2026-01-01T00:00:00.000Z');
                     INSERT INTO subagent_started_turns (subagent_id, turn_id, started_at) VALUES ('kid','u','2026-01-01T00:00:00.000Z');
                     INSERT INTO messages (id, session_key, role, content, timestamp, partial, sort_order) VALUES
                       ('u','child','user','go', strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 minute'), 0, 0),
                       ('a','child','assistant','half', strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 minute'), 1, 1);",
                )
            })
            .await
            .expect("rows");

        // The order of `wire::start`: what a pass does before the sub-agents exist is lost.
        super::start(&app);
        tokio::time::sleep(Duration::from_secs(2)).await;
        crate::wire::native_agent::start(&app);
        let adopting = app.clone();
        super::resume_turns(&app, move || crate::wire::native_agent::adopt_children(&adopting));

        let status = || async {
            app.ctx
                .db
                .read(|db| db.query_row("SELECT status FROM subagent_reported_turns WHERE subagent_id = 'kid' AND turn_id = 'u'", [], |r| r.get::<_, String>(0)))
                .await
                .ok()
        };
        // Well under the minute the adoption of the children waits.
        for _ in 0..200 {
            if status().await.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert_eq!(status().await.as_deref(), Some("lost"));
    }
}
