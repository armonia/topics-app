//! The timers Bun arms at boot for these areas, under the same conditions.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{dirs, js, Ctx};
use topics_server_fleet::primary::role::PrimaryRole;
use topics_server_system_around::housekeeping::bundle::{bundle_breakage_reason, BundleProbe, BundleReload, PROBE_EVERY_MS, RELOAD_DEBOUNCE_MS};
use topics_server_system_around::housekeeping::database::{load1, load_per_core, run_incremental_vacuum, VacuumLimits, VACUUM_EVERY};
use topics_server_system_around::housekeeping::keep_awake::{helper_command, spawn_helper, KeepAwake};
use topics_server_system_around::housekeeping::loop_health::{LagSample, LagSampler, THRESHOLD_MS, TICK_MS};
use topics_server_system_around::housekeeping::media_cleanup::{self, MediaCleanupPaths};
use topics_server_system_around::housekeeping::trash::move_to_trash;
use topics_server_system_around::housekeeping::{temp_hygiene, ui_state};
use topics_server_system_around::processes::census::{Census, Working};
use topics_server_system_around::processes::probes::capture_with_deadline;
use topics_server_system_around::processes::system_load::{LoadTopReporter, PS_DEADLINE_MS, PS_TABLE_ARGV};

use super::e2e;
use crate::App;

const KEEP_AWAKE_EVERY: Duration = Duration::from_secs(30);
const NOT_WIRED_CENSUS: &str = "not wired: chat/dispatcher::whatIsStillWorking";

/// `setTimeout` then `setInterval`: the job runs off the async threads, and a
/// round that is still going delays the next one.
fn every(first: Duration, period: Duration, job: impl FnMut() + Send + 'static) {
    tokio::spawn(async move {
        tokio::time::sleep(first).await;
        let mut job = job;
        loop {
            match tokio::task::spawn_blocking(move || {
                job();
                job
            })
            .await
            {
                Ok(back) => job = back,
                Err(error) => return eprintln!("[timers] a job stopped: {error}"),
            }
            tokio::time::sleep(period).await;
        }
    });
}

/// Only the principal machine tidies up; a role nobody installed does not veto.
fn is_primary(app: &App) -> bool {
    app.services.find::<PrimaryRole>().is_none_or(|role| role.is_primary())
}

fn census(app: &App) -> Result<Working, String> {
    static SAID: AtomicBool = AtomicBool::new(false);
    match app.services.find::<Census>() {
        Some(census) => census.0.still_working(),
        None => {
            if !SAID.swap(true, Ordering::Relaxed) {
                println!("[keep-awake] and [incremental-vacuum] hold: {NOT_WIRED_CENSUS}");
            }
            Err(NOT_WIRED_CENSUS.into())
        }
    }
}

fn keep_awake(app: &Arc<App>) {
    let platform = if cfg!(target_os = "macos") { "darwin" } else if cfg!(windows) { "win32" } else { "linux" };
    let mut awake = KeepAwake::new(helper_command(platform, std::process::id()), Box::new(spawn_helper));
    let app = app.clone();
    every(KEEP_AWAKE_EVERY, KEEP_AWAKE_EVERY, move || {
        // `resolveKeepAwakeEnabled`: on unless switched off. The lead time before a
        // scheduled job needs `services/power-schedule.ts`, not wired: usage.
        let enabled = app.ctx.db.read_blocking(|db| {
            db.query_row("SELECT keep_awake_enabled FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<i64>>(0)).optional()
        });
        let enabled = enabled.ok().flatten().flatten() != Some(0);
        if let Some(line) = awake.tick(enabled, false, || census(&app).map(|w| w.working)) {
            println!("{line}");
        }
    });
}

/// Free database pages go back to the disk while nothing computes.
fn incremental_vacuum(app: &Arc<App>) {
    let app = app.clone();
    let runtime = tokio::runtime::Handle::current();
    every(VACUUM_EVERY, VACUUM_EVERY, move || {
        let busy_app = app.clone();
        let started = std::time::Instant::now();
        let round = app.ctx.db.write(move |db| {
            let busy = || match census(&busy_app) {
                Ok(w) if !w.working_busy => None,
                Ok(_) => Some("work in flight".to_string()),
                Err(unknown) => Some(unknown),
            };
            run_incremental_vacuum(db, &VacuumLimits::default(), load_per_core(), busy, || started.elapsed().as_secs_f64() * 1000.0, |line| println!("{line}"))
        });
        if let Err(error) = runtime.block_on(round) {
            eprintln!("[incremental-vacuum] round skipped: {error}");
        }
    });
}

/// `loop-lag-sampler.ts` with `load-top.ts`: what a stalled server leaves in its
/// log. The memory readings and the JS profile are Bun's own.
fn loop_lag() {
    tokio::spawn(async move {
        let mut sampler = LagSampler::new(js::now_ms(), TICK_MS, THRESHOLD_MS);
        let top = Arc::new(Mutex::new(LoadTopReporter::new(i64::from(std::process::id()))));
        loop {
            tokio::time::sleep(Duration::from_millis(TICK_MS as u64)).await;
            let sample = LagSample { load1: load1(), ..Default::default() };
            let load = sample.load1;
            let Some(stall) = sampler.tick(js::now_ms(), sample, &[], "") else { continue };
            println!("{}", stall.line);
            let top = top.clone();
            tokio::task::spawn_blocking(move || {
                let mut read_ps = || capture_with_deadline(&PS_TABLE_ARGV, PS_DEADLINE_MS, &[]).map(|c| c.text);
                // The session of each pid is not wired: providers::listSessionCliPids.
                let line = top.lock().unwrap_or_else(PoisonError::into_inner).report(load, js::now_ms(), &mut read_ps, &[]);
                if let Some(line) = line {
                    println!("{line}");
                }
            });
        }
    });
}

fn bundle(app: &Arc<App>) {
    let probe = app.services.get::<Mutex<BundleProbe>>();
    let public = app.root.join("public");
    every(Duration::ZERO, Duration::from_millis(PROBE_EVERY_MS as u64), move || {
        let line = probe.lock().unwrap_or_else(PoisonError::into_inner).check(bundle_breakage_reason(&public), js::now_ms());
        if let Some(line) = line {
            eprintln!("{line}");
        }
    });
    let Some(reload) = app.services.find::<Mutex<BundleReload>>() else { return };
    let events = app.ctx.events.clone();
    // Bun watches the folder and waits for the writes to settle; one look per
    // settling time says the same.
    let period = Duration::from_millis(RELOAD_DEBOUNCE_MS);
    every(period, period, move || {
        if let Some(frame) = reload.lock().unwrap_or_else(PoisonError::into_inner).settled(js::now_ms()) {
            events.publish(frame);
        }
    });
}

fn ui_state_backup(ctx: &Ctx) {
    let db = ctx.db.clone();
    every(ui_state::BACKUP_EVERY, ui_state::BACKUP_EVERY, move || {
        let done = db.read_blocking(|db| Ok(ui_state::snapshot(db, &dirs::topics_home(), js::now_ms())));
        match done {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => eprintln!("[UiStateBackup] snapshot failed: {error}"),
            Err(error) => eprintln!("[UiStateBackup] snapshot failed: {error}"),
        }
    });
}

/// Off until the rule is turned on; useless files go to the Trash.
fn media_cleanup_job(app: &Arc<App>) {
    let paths = MediaCleanupPaths {
        media_dir: dirs::app_data_dir().join("media"),
        uploads_dir: dirs::state_dir(&app.root).join("uploads"),
        data_dir: dirs::app_data_dir(),
    };
    let app = app.clone();
    every(media_cleanup::FIRST_ROUND, media_cleanup::SIX_HOURS, move || {
        if !is_primary(&app) {
            return;
        }
        let done = app.ctx.db.read_blocking(|db| Ok(media_cleanup::run_media_cleanup(db, &paths, js::now_ms(), |p| move_to_trash(p, true).ok)));
        match done {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => eprintln!("[media-cleanup] round failed: {error}"),
            Err(error) => eprintln!("[media-cleanup] round failed: {error}"),
        }
    });
}

/// Off until someone turns it on; only direct children with a listed prefix.
fn temp_hygiene_job(app: &Arc<App>) {
    let app = app.clone();
    every(temp_hygiene::FIRST_ROUND, temp_hygiene::EVERY, move || {
        if !is_primary(&app) {
            return;
        }
        let tmp = std::env::temp_dir().to_string_lossy().into_owned();
        let rule = temp_hygiene::read_rule(&dirs::app_data_dir(), &tmp);
        let report = temp_hygiene::run(&rule, js::now_ms() as f64, temp_hygiene::holds_open_file, |p| std::fs::remove_dir_all(p));
        if !report.removed.is_empty() {
            println!("[temp-hygiene] removed {} folders, {:.0} MB freed", report.removed.len(), report.freed_bytes as f64 / 1_048_576.0);
        }
    });
}

pub(super) fn start(app: &Arc<App>) {
    loop_lag();
    bundle(app);
    ui_state_backup(&app.ctx);
    keep_awake(app);
    incremental_vacuum(app);
    // The test server tidies nothing.
    if !e2e() {
        media_cleanup_job(app);
        temp_hygiene_job(app);
    }
}
