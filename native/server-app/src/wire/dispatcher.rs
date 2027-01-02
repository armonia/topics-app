//! `native/server-dispatcher` in the server without Bun: the engine on this
//! process's database, with its ports answered by the neighbours.
//!
//! In the registry, from `start` on: `engine::Handle`, the dispatcher itself.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::Query;
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use serde_json::json;
use topics_server_agents_around::machine::runtime_state::runtime_state_path;
use topics_server_capacity::api::DispatchHold;
use topics_server_chat::api::HeldTurns;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_core::{js, Ctx, Reply};
use topics_server_dispatcher::api::Dispatch;
use topics_server_dispatcher::engine::Handle;
use topics_server_dispatcher::ports::HostPorts;
use topics_server_providers::registry::Registry;
use topics_server_shared::api::process_env;
use topics_server_shared::server::human_hold_events::HumanHoldEvents;
use topics_server_shared::server::quiet_mode::quiet_skip;
use topics_server_shared::services::app_settings::{get_app_settings, resolve_owner_names};

use super::capacity::Peaks;
use crate::App;

mod engine_ports;
mod host_ports;
mod remote;

/// The beat of `server/boot/governor.ts` that polls the board.
const RECONCILE_BEAT: Duration = Duration::from_secs(10);
/// `MEMSIG_EVERY_MS`, a little short of it so that the sixth beat is never missed.
const WEIGHT_EVERY: Duration = Duration::from_secs(55);

/// What implements `server_dispatcher::ports::Ports`: the store and `HostPorts`
/// in `dispatcher/host_ports*`, every other port trait in `dispatcher/engine_ports*`.
pub(crate) struct DispatcherHost {
    pub app: Arc<App>,
}

/// The node client of a test, when it put one in the registry.
#[cfg(test)]
pub(crate) struct FakeNode(pub topics_server_dispatcher::ports_remote::Bridge);

/// What `start` does, without its beat: a test drives the rounds.
#[cfg(test)]
pub(crate) fn boot_without_beat(app: &Arc<App>) -> Arc<Handle> {
    let _ = app.services.get::<engine_ports::EngineState>().runtime.set(tokio::runtime::Handle::current());
    // The process keeps the first main runtime it is given: one that ends with a test would leave the next ones without.
    static MAIN: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();
    let main = MAIN.get_or_init(|| tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap());
    host_ports::set_main_runtime(main.handle().clone());
    let handle = Arc::new(Handle::spawn(Arc::new(DispatcherHost { app: app.clone() })).unwrap());
    app.services.put(handle.clone());
    handle
}

pub fn install(app: &Arc<App>) {
    engine_ports::install(app);
}

/// The breaker of the hung nodes, for the cures of the self-check round
/// (`hangBreaker` of `services/wake-breaker.ts`).
pub(crate) fn with_hang_breaker<T>(app: &App, f: impl FnOnce(&mut topics_server_agents_around::agents::wake_breaker::WakeBreaker) -> T) -> Option<T> {
    let state = app.services.find::<engine_ports::EngineState>()?;
    let mut breaker = engine_ports::lock(&state.hang_breaker);
    Some(f(&mut breaker))
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    // The census of the sessions Topics did not start is the one the dispatcher asks.
    let app = app.clone();
    Router::new().route("/api/external-sessions", get(move |Query(query): Query<HashMap<String, String>>| external_sessions(app.clone(), query)))
}

/// `server/routes/external-sessions.ts`: the census, or one board's sessions.
/// The sessions running outside Topics; `None` while the claude tracker is off.
pub(super) fn external_census(app: &Arc<App>) -> Option<Arc<topics_server_chat::api::ExternalSessionsService>> {
    DispatcherHost { app: app.clone() }.census()
}

async fn external_sessions(app: Arc<App>, query: HashMap<String, String>) -> Response {
    let board = query.get("project_id").filter(|p| !p.is_empty()).cloned();
    let host = DispatcherHost { app };
    let read = tokio::task::spawn_blocking(move || {
        let census = host.census()?;
        let mut sessions = census.list(false);
        sessions.retain(|s| board.as_deref().is_none_or(|b| s.project_id.as_deref() == Some(b)));
        Some((sessions, census.by_project()))
    });
    match read.await {
        Ok(Some((sessions, projects))) => Reply::json(json!({ "sessions": sessions, "projects": projects, "generatedAt": js::iso_time(js::now_ms()) })),
        Ok(None) => Reply::error(503, "the census of external sessions is not available on this server"),
        Err(error) => Reply::error(500, &error.to_string()),
    }
}

/// Bun has its owner's first name written in the pattern of the private boards;
/// here the names come from the `ownerNames` setting and, empty, from the owner's
/// profile: the first name, and the full one when it is longer. Read when asked,
/// never stored: the settings answer what somebody set, as Bun's do.
fn owner_names_or_profile(db: &Connection) -> Vec<String> {
    let set = resolve_owner_names(&get_app_settings(db));
    if !set.is_empty() {
        return set;
    }
    let owner = db
        .query_row(
            "SELECT p.display_name FROM installation_owners io JOIN people p ON p.id = io.person_id ORDER BY io.is_default DESC LIMIT 1",
            [],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional();
    let owner = match owner {
        Ok(owner) => owner.flatten(),
        Err(error) => {
            eprintln!("[dispatcher] the owner's profile cannot be read: {error}; no board goes to the free models until ownerNames is set");
            return Vec::new();
        }
    };
    let Some(full) = owner.as_deref().map(str::trim).filter(|name| !name.is_empty()) else { return Vec::new() };
    let mut names: Vec<String> = full.split_whitespace().take(1).map(str::to_string).collect();
    if names.first().map(String::as_str) != Some(full) {
        names.push(full.to_string());
    }
    names
}

pub fn start(app: &Arc<App>) {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        eprintln!("[dispatcher] no runtime at start: no card will be launched");
        return;
    };
    let state = app.services.get::<engine_ports::EngineState>();
    let _ = state.runtime.set(runtime.clone());
    host_ports::set_main_runtime(runtime.clone());
    // Before the first tick: a node whose breaker was open stays out after a restart.
    let state_dir = topics_server_core::dirs::state_dir(&app.root).to_string_lossy().into_owned();
    let breakers = std::path::PathBuf::from(runtime_state_path(&state_dir, "node-breakers.json"));
    engine_ports::lock(&state.wake_breaker).persist_to(&breakers);
    engine_ports::lock(&state.hang_breaker).persist_to(&breakers);
    engine_ports::lock(&state.wake_probe).persist_to(&breakers);
    remote::failure::watch_breakers(app);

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
    match app.services.find::<HeldTurns>() {
        Some(held) => follow_resumed_projects(&held, handle.clone()),
        None => eprintln!("[dispatcher] not wired: server-chat::HeldTurns (a resumed project is picked up by the timers only)"),
    }
}

/// The cards the restart found at work, then the beat. Called once every area has started: a card whose
/// engine is not registered yet reads as having no live turn, and its turn is asked again beside the one
/// still running in the broker.
pub(crate) fn resume_cards(app: &Arc<App>) {
    let (Ok(runtime), Some(handle)) = (tokio::runtime::Handle::try_current(), app.services.find::<Handle>()) else { return };
    // A quiet copy works no card: not even the beat that would ask to.
    if quiet_skip("task dispatcher", &process_env()) {
        return;
    }
    let (app, host) = (app.clone(), DispatcherHost { app: app.clone() });
    runtime.spawn(async move {
        let registry = app.services.find::<Registry>();
        let ready = tokio::task::spawn_blocking(move || registry.is_none_or(|r| r.wait_booted(super::chat::PROVIDERS_BOOT))).await;
        if !ready.unwrap_or(false) {
            eprintln!("[dispatcher] the providers are still being registered after {} s: going on without them", super::chat::PROVIDERS_BOOT.as_secs());
        }
        if host.is_active() {
            handle.reconcile(true).await;
        }
        let mut beat = tokio::time::interval(RECONCILE_BEAT);
        beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        beat.tick().await;
        let mut weighed: Option<tokio::time::Instant> = None;
        loop {
            beat.tick().await;
            if weighed.is_none_or(|at| at.elapsed() >= WEIGHT_EVERY) {
                weighed = Some(tokio::time::Instant::now());
                // Not waited for: the poll does not depend on a reading of the processes.
                let (app, handle) = (app.clone(), handle.clone());
                tokio::task::spawn_blocking(move || weigh_cards(&app, &handle));
            }
            let held = app.services.find::<DispatchHold>().is_some_and(|hold| hold.held(js::now_ms() as f64));
            if !held && host.is_active() {
                handle.reconcile(false).await;
            }
        }
    });
}

/// `onProjectResumed`: a person pressed "Continua", so what waited on the pause
/// starts now and not at the next beat.
fn follow_resumed_projects(held: &HeldTurns, handle: Arc<Handle>) {
    held.on_project_resumed(move |project| {
        let project = project.to_string();
        // Posted, not awaited: whoever closes the pause may hold what the engine waits for.
        drop(handle.run(move |engine| async move {
            if !engine.ports.is_quiet() {
                engine.on_project_resumed(&project);
            }
        }));
    });
}

/// The minute of `[memsig]`: the footprint of the server's whole tree, against the
/// cards in flight at that instant. Blocking.
fn weigh_cards(app: &App, handle: &Handle) {
    let kb = app.services.get::<Peaks>().tree_footprint_kb(std::process::id().into());
    handle.sample_card_weight(kb.map(|kb| kb * 1024.0 / 1e9));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_owner_names_come_from_the_profile_only_when_nobody_set_them() {
        let dir = std::env::temp_dir().join(format!("topics-owner-names-{}", std::process::id()));
        let data = dir.join("data");
        let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
        drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
        let file = topics_server_db::database_file_path(&data, false);
        let db = Connection::open(&file).unwrap();
        db.execute_batch("PRAGMA foreign_keys = OFF; DELETE FROM installation_owners; INSERT OR IGNORE INTO app_settings (id) VALUES (1); UPDATE app_settings SET owner_names_json = NULL").unwrap();
        let names = || owner_names_or_profile(&db);

        assert!(names().is_empty(), "no owner, no name");
        db.execute_batch("INSERT INTO people (id, display_name, created_at, origin, rev, updated_at) VALUES ('me', 'Sam Rossi', 1, 'local', 1, 1); INSERT INTO installation_owners (person_id, is_default, added_at) VALUES ('me', 1, 1)").unwrap();
        assert_eq!(names(), ["Sam", "Sam Rossi"]);
        assert!(resolve_owner_names(&get_app_settings(&db)).is_empty(), "nothing is written");
        db.execute_batch("UPDATE app_settings SET owner_names_json = '[\"Ada\"]'").unwrap();
        assert_eq!(names(), ["Ada"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The footprint the test puts on this process, in gigabytes; its children have none.
    static TREE_GB: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);

    fn footprint(pid: i64) -> Option<f64> {
        let gb = TREE_GB.load(std::sync::atomic::Ordering::SeqCst);
        (pid == i64::from(std::process::id())).then(|| f64::from(gb) * 1e9 / 1024.0)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_tree_of_the_server_weighs_the_cards_in_flight() {
        let root = std::env::temp_dir().join(format!("wire-weights-{}", std::process::id()));
        let data = root.join("data");
        let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
        drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = Ctx {
            db: topics_server_core::Db::new(Some(topics_server_db::database_file_path(&data, false)), [topics_server_core::SOLE_WRITER.to_string()]),
            home: root.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        let app = App::build(ctx, root.clone(), 1);
        app.services.swap(Arc::new(super::super::capacity::peaks_ledger(&app, footprint)));
        let cards = "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('c1','p','a','in_progress','x','x'), ('c2','p','a','in_progress','x','x'), ('c3','p','a','in_progress','x','x');";
        app.ctx.db.write(move |db| db.execute_batch(cards)).await.unwrap();
        let handle = Arc::new(Handle::spawn(Arc::new(DispatcherHost { app: app.clone() })).unwrap());

        let weighed = app.clone();
        let price = tokio::task::spawn_blocking(move || {
            // Nobody at work: what the server weighs by itself.
            weigh_cards(&weighed, &handle);
            TREE_GB.store(3, std::sync::atomic::Ordering::SeqCst);
            for card in ["c1", "c2", "c3"] {
                let slot = topics_server_dispatcher::types::RunSlot { session_key: "topic:x".into(), ..Default::default() };
                handle.call(move |engine| drop(engine.core.in_flight.borrow_mut().insert(card.to_string(), slot)));
                weigh_cards(&weighed, &handle);
                handle.call(move |engine| {
                    engine.core.in_flight.borrow_mut().clear();
                    engine.card_weight_finish(card);
                });
            }
            let meter = weighed.services.get::<std::sync::Mutex<topics_server_capacity::api::CardWeightMeter>>();
            let price = meter.lock().unwrap().measured_gb(Some("p"));
            price
        })
        .await
        .unwrap();
        assert_eq!(price, Some(2.0));
        let _ = std::fs::remove_dir_all(&root);
    }
}
