//! `native/server-dispatcher` in the server without Bun: the engine on this
//! process's database, with its ports answered by the neighbours.
//!
//! In the registry, from `start` on: `engine::Handle`, the dispatcher itself.

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use topics_server_agents_around::machine::runtime_state::runtime_state_path;
use topics_server_capacity::api::DispatchHold;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{js, Ctx};
use topics_server_dispatcher::api::Dispatch;
use topics_server_dispatcher::engine::Handle;
use topics_server_dispatcher::ports::HostPorts;
use topics_server_shared::api::process_env;
use topics_server_shared::server::human_hold_events::HumanHoldEvents;
use topics_server_shared::server::quiet_mode::quiet_skip;
use topics_server_shared::services::app_settings::{get_app_settings, resolve_owner_names};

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
/// Bun has its owner's first name written in the pattern of the private boards;
/// here it comes from the `ownerNames` setting. Empty, it is filled at boot from
/// the owner's profile: the first name, and the full one when it is longer.
fn fill_owner_names(app: &App) {
    let filled = app.ctx.db.write_blocking(|db| {
        if !resolve_owner_names(&get_app_settings(db)).is_empty() {
            return Ok(());
        }
        let owner: Option<String> = db
            .query_row(
                "SELECT p.display_name FROM installation_owners io JOIN people p ON p.id = io.person_id ORDER BY io.is_default DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .optional()?
            .flatten();
        let Some(full) = owner.as_deref().map(str::trim).filter(|name| !name.is_empty()) else { return Ok(()) };
        let mut names: Vec<&str> = full.split_whitespace().take(1).collect();
        if names.first() != Some(&full) {
            names.push(full);
        }
        let patch = serde_json::Map::from_iter([("ownerNames".to_string(), serde_json::Value::from(serde_json::Value::from(names).to_string()))]);
        topics_server_prefs::settings::update(db, &patch, &js::iso_time(js::now_ms()))
    });
    if let Err(error) = filled {
        eprintln!("[dispatcher] ownerNames not filled from the profile: {error}; no board goes to the free models until it is set");
    }
}

pub fn start(app: &Arc<App>) {
    fill_owner_names(app);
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

#[cfg(test)]
mod tests {
    use topics_server_core::rusqlite::Connection;

    use super::*;

    #[test]
    fn the_owner_names_come_from_the_profile_only_when_nobody_set_them() {
        let dir = std::env::temp_dir().join(format!("topics-owner-names-{}", std::process::id()));
        let data = dir.join("data");
        let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
        drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
        let file = topics_server_db::database_file_path(&data, false);
        let runtime = tokio::runtime::Builder::new_current_thread().build().unwrap();
        let _inside = runtime.enter();
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = Ctx {
            db: topics_server_core::Db::new(Some(file.clone()), [topics_server_core::SOLE_WRITER.to_string()]),
            home: dir.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        let app = App::build(ctx, dir.clone(), 1);
        let db = Connection::open(&file).unwrap();
        db.execute_batch("PRAGMA foreign_keys = OFF; DELETE FROM installation_owners; INSERT OR IGNORE INTO app_settings (id) VALUES (1); UPDATE app_settings SET owner_names_json = NULL").unwrap();
        let names = || resolve_owner_names(&get_app_settings(&db));

        fill_owner_names(&app);
        assert!(names().is_empty(), "no owner, no name");
        db.execute_batch("INSERT INTO people (id, display_name, created_at, origin, rev, updated_at) VALUES ('me', 'Sam Rossi', 1, 'local', 1, 1); INSERT INTO installation_owners (person_id, is_default, added_at) VALUES ('me', 1, 1)").unwrap();
        fill_owner_names(&app);
        assert_eq!(names(), ["Sam", "Sam Rossi"]);
        db.execute_batch("UPDATE app_settings SET owner_names_json = '[\"Ada\"]'").unwrap();
        fill_owner_names(&app);
        assert_eq!(names(), ["Ada"]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
