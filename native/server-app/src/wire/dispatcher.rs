//! `native/server-dispatcher` in the server without Bun: the engine on this
//! process's database, with its ports answered by the neighbours.
//!
//! In the registry, from `start` on: `engine::Handle`, the dispatcher itself.

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use topics_server_agents_around::machine::runtime_state::runtime_state_path;
use topics_server_capacity::api::DispatchHold;
use topics_server_core::{js, Ctx};
use topics_server_dispatcher::api::Dispatch;
use topics_server_dispatcher::engine::Handle;
use topics_server_dispatcher::ports::HostPorts;
use topics_server_shared::api::process_env;
use topics_server_shared::server::human_hold_events::HumanHoldEvents;
use topics_server_shared::server::quiet_mode::quiet_skip;

use crate::App;

mod engine_ports;
mod host_ports;

/// The beat of `server/boot/governor.ts` that polls the board.
const RECONCILE_BEAT: Duration = Duration::from_secs(10);

/// What implements `server_dispatcher::ports::Ports`: the store and `HostPorts`
/// in `dispatcher/host_ports*`, every other port trait in `dispatcher/engine_ports*`.
pub(crate) struct DispatcherHost {
    pub app: Arc<App>,
}

pub fn install(app: &Arc<App>) {
    engine_ports::install(app);
}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

/// Cards running on a paired computer. Without the remote lane the engine would
/// take them for local runs and could start them a second time here.
fn runs_on_nodes(app: &App) -> Option<i64> {
    app.ctx
        .db
        .read_blocking(|c| {
            c.query_row(
                "SELECT count(*) FROM tasks t JOIN machines m ON m.id = t.machine_id \
                 WHERE t.status = 'in_progress' AND coalesce(m.base_url, '') <> ''",
                [],
                |r| r.get(0),
            )
        })
        .ok()
}

/// What `server/boot/dispatcher.ts` and `governor.ts` do at boot.
pub fn start(app: &Arc<App>) {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        eprintln!("[dispatcher] no runtime at start: no card will be launched");
        return;
    };
    // `isActive` of the boot: the same answer the engine asks before a launch.
    let host = DispatcherHost { app: app.clone() };
    let node_ports = host.node_ports();
    if node_ports.is_none() {
        eprintln!("[dispatcher] not wired: server-dispatcher::RemoteNodePorts (no card runs on a paired computer or in the cloud)");
        match runs_on_nodes(app) {
            Some(0) => {}
            found => {
                let why = found.map_or_else(|| "the board could not be read".to_string(), |n| format!("{n} card(s) run on a paired computer"));
                eprintln!("[dispatcher] not started: {why}; no card will be launched");
                return;
            }
        }
    }

    let state = app.services.get::<engine_ports::EngineState>();
    let _ = state.runtime.set(runtime.clone());
    host_ports::set_main_runtime(runtime.clone());
    // Before the first tick: a node whose breaker was open stays out after a restart.
    let state_dir = topics_server_core::dirs::state_dir(&app.root).to_string_lossy().into_owned();
    let breakers = std::path::PathBuf::from(runtime_state_path(&state_dir, "node-breakers.json"));
    engine_ports::lock(&state.wake_breaker).persist_to(&breakers);
    engine_ports::lock(&state.hang_breaker).persist_to(&breakers);
    engine_ports::lock(&state.wake_probe).persist_to(&breakers);

    let handle = match Handle::spawn(Arc::new(DispatcherHost { app: app.clone() })) {
        Ok(handle) => Arc::new(handle),
        Err(error) => {
            eprintln!("[dispatcher] not started: {error}; no card will be launched");
            return;
        }
    };
    handle.persist_empty_run_blocks(runtime_state_path(&state_dir, "empty-run-blocks.json").into());
    app.services.put(handle.clone());

    match app.services.find::<HumanHoldEvents>() {
        Some(events) => {
            let handle = handle.clone();
            events.on_human_hold_change(move |change| {
                let (key, held, source) = (change.session_key.clone(), change.phase == "held", change.source);
                // Posted, not awaited: whoever emits may hold what the engine waits for.
                drop(handle.run(move |engine| async move { engine.on_human_hold_change(&key, held, source) }));
            });
        }
        None => eprintln!("[dispatcher] not wired: server-shared::HumanHoldEvents (a question mid turn is not shown on the card)"),
    }
    eprintln!("[dispatcher] not wired: server-chat::TurnGate::on_project_resumed (a resumed project is picked up by the timers only)");
    eprintln!("[dispatcher] not wired: treeFootprintKB (card weights are not sampled)");

    // A quiet copy works no card: not even the beat that would ask to.
    if quiet_skip("task dispatcher", &process_env()) {
        return;
    }
    let app = app.clone();
    runtime.spawn(async move {
        if host.is_active() {
            handle.reconcile(true).await;
        }
        let mut beat = tokio::time::interval(RECONCILE_BEAT);
        beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        beat.tick().await;
        loop {
            beat.tick().await;
            let held = app.services.find::<DispatchHold>().is_some_and(|hold| hold.held(js::now_ms() as f64));
            if !held && host.is_active() {
                handle.reconcile(false).await;
            }
        }
    });
}
