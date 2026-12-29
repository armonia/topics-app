//! Scheduled jobs and the other scheduler without Bun: `/api/scheduled-jobs*`,
//! `/api/cron/*`, the engine, the delivery of outcomes and their timers.
//!
//! Neighbours are looked up in the registry when they are needed. Where one
//! offers nothing usable, the call answers `not wired: <crate>::<function>`.

mod chat;
pub(crate) mod chat_switch;
mod ports;
mod routes;
mod timers;
mod unsigned;

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};

use axum::Router;
use topics_server_core::rusqlite::{Connection, OpenFlags};
use topics_server_core::js::iso_time;
use topics_server_core::Ctx;
use topics_server_dispatcher::api::Dispatch;
use topics_server_dispatcher::engine::Handle;
use topics_server_metering::schedule::agent::{AgentAction, Store};
use topics_server_metering::schedule::card_action::CardAction;
use topics_server_metering::schedule::cards::CardsService;
use topics_server_metering::schedule::chat_door::ChatDoor;
use topics_server_metering::schedule::command::CommandAction;
use topics_server_metering::schedule::command_runner::CommandRunner;
use topics_server_metering::schedule::deliver::adapter::{SpawnAdapter, ADAPTER_TIMEOUT_MS};
use topics_server_metering::schedule::deliver::owner_alert::OwnerAlert;
use topics_server_metering::schedule::deliver::run_delivery::RunDelivery;
use topics_server_metering::schedule::deliver::send::Sender;
use topics_server_metering::schedule::engine::{Engine, Executor, TickResult, DEFAULT_MAX_CONCURRENT};
use topics_server_metering::schedule::jobs::JobsService;
use topics_server_metering::schedule::ports::{Board, ScheduleHost};
use topics_server_metering::schedule::store::Fail;
use topics_server_providers::registry::Registry;
use topics_server_tasks::side::cards::wake::release_waking_tasks;
use topics_server_tasks::TaskError;

use crate::App;

/// Everything this group keeps alive.
struct Schedule {
    app: Weak<App>,
    db: SchedDb,
    host: Arc<dyn ScheduleHost>,
    /// The instant a test pins the scheduler to, `NO_CLOCK` for the real one.
    test_now: Arc<AtomicI64>,
    board: Arc<dyn Board>,
    engine: Arc<Engine>,
    jobs: Arc<JobsService>,
    agent: Arc<AgentAction>,
    command: Arc<CommandAction>,
    delivery: Arc<RunDelivery>,
    tick_queued: AtomicBool,
    /// How many syncs of the run history ended, and what the last one answered.
    cron_sync: Mutex<(u64, Option<routes::SyncAnswer>)>,
    /// `currentWakeStatus()`, published after each wake tick so a read never
    /// waits for `pmset`.
    wake_status: Mutex<serde_json::Value>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

/// The writing connection of this group. The engine opens its own
/// transactions and the delivery sweep takes the database only around each
/// write, which `Db::write` (one `'static` closure) cannot express.
struct SchedDb {
    ctx: Ctx,
    connection: Mutex<Option<Connection>>,
}

impl SchedDb {
    fn open(&self) -> Result<Connection, Fail> {
        let file: String = self
            .ctx
            .db
            .read_blocking(|db| db.query_row("PRAGMA database_list", [], |r| r.get(2)))
            .map_err(|e| e.to_string())?;
        let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(|e| e.to_string())?;
        db.busy_timeout(std::time::Duration::from_secs(10)).map_err(|e| e.to_string())?;
        db.pragma_update(None, "foreign_keys", true).map_err(|e| e.to_string())?;
        db.pragma_update(None, "synchronous", "NORMAL").map_err(|e| e.to_string())?;
        Ok(db)
    }

    fn run<T>(&self, work: impl FnOnce(&Connection) -> Result<T, Fail>) -> Result<T, Fail> {
        let mut slot = lock(&self.connection);
        if slot.is_none() {
            *slot = Some(self.open()?);
        }
        let Some(db) = slot.as_ref() else { return Err("no database".into()) };
        let answer = work(db);
        // A transaction left open would hold the write lock for everybody.
        if !db.is_autocommit() {
            let _ = db.execute_batch("ROLLBACK");
        }
        answer
    }
}

impl Store for SchedDb {
    fn with(&self, work: &mut dyn FnMut(&Connection) -> Result<(), Fail>) -> Result<(), Fail> {
        self.run(|db| work(db))
    }
}

impl Schedule {
    /// The postponed cards that are due, one engine tick, then what leaves the database lock.
    fn tick(self: &Arc<Self>) -> TickResult {
        self.release_waking();
        let done = match self.db.run(|db| self.engine.tick(db)) {
            Ok(done) => {
                self.announce(&done.created);
                done
            }
            Err(error) => {
                eprintln!("[scheduled-jobs] tick failed: {error}");
                TickResult::default()
            }
        };
        self.after_tick();
        done
    }

    /// `releaseWakingCards`: a card postponed with `wakeAt` goes back to Todo when its time comes.
    fn release_waking(&self) {
        let Some(app) = self.app.upgrade() else { return };
        let Some(board) = app.services.find::<crate::wire::tasks::Board>() else { return };
        let now = iso_time(self.host.now_ms());
        let released = board.write(move |svc| release_waking_tasks(svc.db, svc, &now).map_err(|e| TaskError::new("database", e.to_string())));
        match released {
            Ok(cards) => {
                for card in cards {
                    app.ctx.events.publish(serde_json::json!({ "type": "task:updated", "projectId": card.project_id, "task": card }));
                    if card.status == "todo" {
                        enter_todo(&app, &card.project_id, &card.id);
                    }
                }
            }
            Err(error) => eprintln!("[wake-card] beat failed: {}", error.message),
        }
    }

    /// `announceTick`: the cards a tick created reach the windows like a person's new card.
    fn announce(&self, created: &[String]) {
        if created.is_empty() {
            return;
        }
        let Some(app) = self.app.upgrade() else { return };
        let Some(board) = app.services.find::<crate::wire::tasks::Board>() else { return };
        match board.read(|service| service.cards_by_ids(created)) {
            Ok(cards) => {
                for card in cards {
                    if card.status == "todo" {
                        enter_todo(&app, &card.project_id, &card.id);
                    }
                    app.ctx.events.publish(serde_json::json!({ "type": "task:created", "projectId": card.project_id, "task": card }));
                }
            }
            Err(error) => eprintln!("[schedule] the new cards are not announced: {error}"),
        }
    }

    /// The queued agent turns and the outcomes that leave the app (R22 to R24).
    fn after_tick(self: &Arc<Self>) {
        for pump in self.agent.take_pumps() {
            let me = self.clone();
            tokio::task::spawn_blocking(move || me.agent.pump(&me.db, &pump));
        }
        let me = self.clone();
        tokio::task::spawn_blocking(move || {
            if let Err(error) = me.delivery.sweep(&me.db) {
                eprintln!("[schedule] delivery sweep failed: {error}");
            }
        });
    }

    /// A run closed: a job waiting on it restarts right away (R9), never from
    /// inside the tick that closed it.
    fn queue_tick(self: &Arc<Self>) {
        if self.tick_queued.swap(true, Ordering::SeqCst) {
            return;
        }
        let me = self.clone();
        tokio::task::spawn_blocking(move || {
            me.tick_queued.store(false, Ordering::SeqCst);
            let _ = me.tick();
        });
    }
}

fn enter_todo(app: &App, project_id: &str, task_id: &str) {
    match app.services.find::<Handle>() {
        Some(dispatcher) => dispatcher.on_enter_todo(project_id, task_id),
        None => eprintln!("[schedule] not wired: server-dispatcher::engine::Handle (card {task_id} waits in Todo)"),
    }
}

/// R28: the switch of the primary stops and restarts the occurrences.
pub(in crate::wire) fn pause_starts(app: &App, paused: bool) {
    let Some(schedule) = app.services.find::<Schedule>() else { return };
    if paused {
        schedule.engine.pause_starts();
    } else {
        schedule.engine.resume_starts();
    }
}

/// The runs that hold a slot: `(run id, job id)`.
pub(in crate::wire) fn in_flight_runs(app: &App) -> Result<Vec<(String, String)>, String> {
    let schedule = app.services.find::<Schedule>().ok_or("not wired: server-metering::schedule")?;
    schedule.db.run(topics_server_metering::schedule::engine::in_flight_runs)
}

pub(in crate::wire) fn cancel_open_runs(app: &App, job_id: &str, reason: &str) -> Result<(), String> {
    let schedule = app.services.find::<Schedule>().ok_or("not wired: server-metering::schedule")?;
    schedule.db.run(|db| schedule.engine.cancel_open_runs(db, job_id, reason)).map(drop)
}

/// The test surface's clock and beat: with no instant the clock goes back to
/// the real one and nothing runs, so a late timer cannot tick in the past.
pub(in crate::wire) fn test_advance(app: &Arc<App>, now: Option<i64>) -> Option<TickResult> {
    let schedule = app.services.find::<Schedule>()?;
    schedule.test_now.store(now.unwrap_or(ports::NO_CLOCK), Ordering::SeqCst);
    Some(match now {
        Some(_) => schedule.tick(),
        None => TickResult::default(),
    })
}

fn process_env() -> BTreeMap<String, String> {
    std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect()
}

/// `withoutGatewayToken`.
fn child_env() -> BTreeMap<String, String> {
    let mut env = process_env();
    env.remove("GATEWAY_TOKEN");
    env.remove("TOPICS_SECRET_AGE_IDENTITY");
    env
}

fn build(app: &Arc<App>) -> Arc<Schedule> {
    let weak = Arc::downgrade(app);
    let test_now = Arc::new(AtomicI64::new(ports::NO_CLOCK));
    let host: Arc<dyn ScheduleHost> = Arc::new(ports::Host { ctx: app.ctx.clone(), test_now: test_now.clone() });
    let board: Arc<dyn Board> = Arc::new(ports::Board { app: weak.clone() });
    let on_closed = |weak: Weak<App>| {
        Box::new(move || {
            if let Some(schedule) = weak.upgrade().and_then(|app| app.services.find::<Schedule>()) {
                schedule.queue_tick();
            }
        }) as Box<dyn Fn() + Send + Sync>
    };

    let sender = Arc::new(Sender {
        host: host.clone(),
        runner: Arc::new(SpawnAdapter { timeout_ms: ADAPTER_TIMEOUT_MS, ..SpawnAdapter::default() }),
        env: child_env(),
        wait: Box::new(|ms| std::thread::sleep(std::time::Duration::from_millis(ms))),
    });
    let bell = Arc::new(ports::Bell { app: weak.clone() });
    let delivery = Arc::new(RunDelivery::new(OwnerAlert { sender: sender.clone(), bell: bell.clone() }));

    let runner = Arc::new(CommandRunner { registry: Arc::new(ports::Processes { app: weak.clone() }) });
    let command = Arc::new(CommandAction {
        host: host.clone(),
        runner,
        project_path: Box::new(ports::project_path),
        start_refusal: {
            let app = weak.clone();
            Box::new(move |db, job, action, cwd| {
                let root = app.upgrade()?.root.clone();
                let path = ports::project_path(db, job.project_id.as_deref());
                let production = crate::wire::fleet::processes::refusal::production_root(&root);
                unsigned::command_start_refusal(db, &job.id, job.project_id.as_deref(), path.as_deref(), action, cwd, production)
            })
        },
        on_closed: on_closed(weak.clone()),
    });
    let chat = Arc::new(chat::Chat { app: weak.clone(), host: host.clone() });
    let mut agent = AgentAction::new(ChatDoor { runtime: chat, host: host.clone() });
    agent.on_closed = on_closed(weak.clone());
    let providers = weak.clone();
    agent.provider = Box::new(move || {
        let found = providers.upgrade().and_then(|app| app.services.find::<Registry>()).and_then(|r| r.default_name());
        found.unwrap_or_else(|| "claude-code".into())
    });
    let agent = Arc::new(agent);

    let executors: Vec<(&'static str, Arc<dyn Executor>)> = vec![
        ("card", Arc::new(CardAction { board: board.clone() })),
        ("command", Arc::new(ports::CommandExecutor { app: weak.clone(), action: command.clone() })),
        ("agent", agent.clone()),
    ];
    let engine = Arc::new(
        Engine::new(host.clone(), executors)
            .with_max_concurrent(max_commands)
            // A quiet copy runs no writer of its own.
            .with_active(|| !ports::quiet("scheduled jobs")),
    );
    let jobs = Arc::new(JobsService {
        host: host.clone(),
        hooks: Arc::new(ports::Hooks { app: weak.clone(), sender: sender.clone(), agent: agent.clone(), bell }),
        engine: engine.clone(),
    });

    // What other areas reach for: the pause switch, the jobs, the board's
    // recurrences and the owner channel.
    app.services.put(engine.clone());
    app.services.put(jobs.clone());
    app.services.put(Arc::new(CardsService { host: host.clone() }));
    app.services.put(sender);
    app.services.put(delivery.clone());

    Arc::new(Schedule {
        app: weak,
        db: SchedDb { ctx: app.ctx.clone(), connection: Mutex::new(None) },
        host,
        test_now,
        board,
        engine,
        jobs,
        agent,
        command,
        delivery,
        tick_queued: AtomicBool::new(false),
        cron_sync: Mutex::new((0, None)),
        wake_status: Mutex::new(serde_json::json!({ "enabled": false, "scheduledFor": null, "blockedReason": null })),
    })
}

fn max_commands() -> i64 {
    std::env::var("TOPICS_SCHEDULE_MAX_COMMANDS").ok().and_then(|v| v.trim().parse::<i64>().ok()).filter(|v| *v > 0).unwrap_or(DEFAULT_MAX_CONCURRENT)
}

pub fn install(app: &Arc<App>) {
    let schedule = build(app);
    app.services.put(schedule);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    routes::router(app.services.get::<Schedule>())
}

pub fn start(app: &Arc<App>) {
    timers::start(app.services.get::<Schedule>());
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[test]
    fn scheduled_commands_run_as_many_at_once_as_the_variable_says() {
        std::env::set_var("TOPICS_SCHEDULE_MAX_COMMANDS", "9");
        assert_eq!(max_commands(), 9);
        std::env::remove_var("TOPICS_SCHEDULE_MAX_COMMANDS");
        assert_eq!(max_commands(), DEFAULT_MAX_CONCURRENT);
    }
}
