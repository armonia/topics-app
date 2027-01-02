//! What runs by itself, with Bun's conditions: none of these is held by
//! `TOPICS_E2E`, a quiet copy keeps the engine and the wake off.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::time::interval;
use topics_server_fleet::api::commands::Commands;
use topics_server_metering::schedule::command::CommandEnd;
use topics_server_metering::schedule::deliver::registry::recover_at_boot;
use topics_server_metering::schedule::engine::TICK_INTERVAL_MS;
use topics_server_metering::schedule::power::{next_due_instant, normalize_pre_job_awake_minutes, WakeHost, WakeScheduler};
use topics_server_metering::schedule::store::Fail;

use super::ports::{quiet, setting};
use super::{channel_settle, lock, routes, Schedule};

const WAKE_EVERY: Duration = Duration::from_secs(30);
const CRON_FIRST: Duration = Duration::from_secs(30);
const CRON_EVERY: Duration = Duration::from_secs(5 * 60);
const PMSET_LIMIT: Duration = Duration::from_secs(10);

pub fn start(schedule: Arc<Schedule>) {
    tokio::spawn(run(schedule.clone()));

    // Keeps the run history fresh; a missing scheduler is only a skipped cycle.
    if std::env::var("NODE_ENV").as_deref() != Ok("test") {
        let me = schedule.clone();
        tokio::spawn(async move {
            tokio::time::sleep(CRON_FIRST).await;
            let mut every = interval(CRON_EVERY);
            loop {
                every.tick().await;
                let me = me.clone();
                let _ = tokio::task::spawn_blocking(move || routes::sync_once(&me)).await;
            }
        });
    }

    if !quiet("pmset wake before scheduled jobs") {
        tokio::spawn(async move {
            let scheduler = Arc::new(Mutex::new(WakeScheduler::default()));
            let mut every = interval(WAKE_EVERY);
            every.tick().await;
            loop {
                every.tick().await;
                let (me, scheduler) = (schedule.clone(), scheduler.clone());
                let _ = tokio::task::spawn_blocking(move || {
                    let mut scheduler = lock(&scheduler);
                    scheduler.tick(&Wake(me.clone()));
                    *lock(&me.wake_status) = scheduler.status();
                })
                .await;
            }
        });
    }
}

async fn run(schedule: Arc<Schedule>) {
    let me = schedule.clone();
    let _ = tokio::task::spawn_blocking(move || {
        // A send cut by the previous process may have gone out: judged once, never started again.
        if let Err(error) = me.db.run(|db| recover_at_boot(db, me.host.now_ms())) {
            eprintln!("[schedule] deliveries not recovered at boot: {error}");
        }
        listen_to_commands(&me);
    })
    .await;
    // The first tick is immediate: a command that was running when the server stopped is read again now (R12).
    let mut every = interval(Duration::from_millis(TICK_INTERVAL_MS as u64));
    loop {
        every.tick().await;
        if quiet("scheduled jobs") {
            continue;
        }
        // Beside the beat: the reviewer can take longer than the time between two.
        tokio::spawn(channel_settle::settle(schedule.clone()));
        let me = schedule.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let _ = me.tick();
        })
        .await;
    }
}

/// The registry reports the end of a scheduled command, those that ended while the server was down too.
fn listen_to_commands(schedule: &Arc<Schedule>) {
    let Some(app) = schedule.app.upgrade() else { return };
    let Some(commands) = app.services.find::<Commands>() else {
        eprintln!("[schedule] not wired: server-fleet::Commands, scheduled commands fail to start");
        return;
    };
    let me = schedule.clone();
    let runtime = tokio::runtime::Handle::current();
    commands.set_job_command_end_listener(Some(Arc::new(move |end| {
        // Off the registry's thread: the report can arrive while the database is held.
        let me = me.clone();
        runtime.spawn_blocking(move || {
            let report = CommandEnd { process_id: &end.process_id, run_id: &end.run_id, exit_code: end.exit_code, stopped: end.stopped, timed_out: end.timed_out };
            if let Err(error) = me.db.run(|db| me.command.ended(db, &report)) {
                eprintln!("[schedule] the end of a command was not recorded: {error}");
            }
        });
    })));
}

struct Wake(Arc<Schedule>);

impl WakeHost for Wake {
    fn enabled(&self) -> bool {
        setting::<i64>(&self.0.db.ctx, "schedule_wake_enabled") == Some(1)
    }
    fn lead_minutes(&self) -> f64 {
        normalize_pre_job_awake_minutes(setting::<f64>(&self.0.db.ctx, "pre_job_awake_minutes")) as f64
    }
    fn next_due(&self, now: i64) -> Result<Option<i64>, Fail> {
        self.0.db.run(|db| next_due_instant(db, now))
    }
    fn now_ms(&self) -> i64 {
        self.0.host.now_ms()
    }
    fn device_zone(&self) -> String {
        self.0.host.device_zone()
    }
    fn run(&self, cmd: &str, args: &[String]) -> (bool, String) {
        let spawned = std::process::Command::new(cmd)
            .args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn();
        let mut child = match spawned {
            Ok(child) => child,
            Err(error) => return (false, error.to_string()),
        };
        let deadline = Instant::now() + PMSET_LIMIT;
        while matches!(child.try_wait(), Ok(None)) {
            if Instant::now() >= deadline {
                let _ = child.kill();
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        match child.wait_with_output() {
            Ok(out) => {
                let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
                (out.status.success(), text.trim().to_string())
            }
            Err(error) => (false, error.to_string()),
        }
    }
    fn log(&self, line: &str) {
        println!("{line}");
    }
}
