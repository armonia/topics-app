//! The services of the three areas and what Bun does once at boot: the swap
//! freezer's thaw, the pane repair, the first `ui_state` snapshot, the end of a
//! release, and one line for each job left off.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::Value;
use topics_server_agents_around::machine::protected_app_data;
use topics_server_agents_around::terminals::swap_freeze_ledger::{FileLedgerIo, SwapFreezeLedger};
use topics_server_core::{dirs, js, Events};
use topics_server_system_around::housekeeping::bundle::{BundleProbe, BundleReload, PROBE_REPEAT_MS};
use topics_server_system_around::housekeeping::ports::ProjectWatchHost;
use topics_server_system_around::housekeeping::publish::publish_bundle;
use topics_server_system_around::housekeeping::ui_state;
use topics_server_system_around::housekeeping::watcher::ProjectWatchers;
use topics_server_system_around::integrations::jsx;
use topics_server_system_around::integrations::mac_bridge_relay::relay_switches;
use topics_server_system_around::integrations::production_release::{finish_pending_release, read_pending_release};
use topics_server_system_around::integrations::release_deploy::MainRelease;
use topics_server_system_around::processes::command_runs::CommandRuns;
use topics_server_system_around::processes::command_services::ServiceWatch;
use topics_server_system_around::processes::probes::capture_with_deadline;

use super::quiet_skip;
use crate::wire::db::Panes;
use crate::App;

/// The watchers of the open projects: the files crate asks for this type and
/// calls `watch` on every listing, `unwatch` when a project goes.
type Watchers = ProjectWatchers<Arc<dyn ProjectWatchHost>>;

struct WatchHost {
    home: String,
    events: Events,
    generation: AtomicU64,
}

impl ProjectWatchHost for WatchHost {
    fn reaches_protected_app_data(&self, path: &str) -> bool {
        protected_app_data::reaches_protected_app_data(path, &self.home)
    }
    fn invalidate_git_cache(&self, path: &str) -> u64 {
        topics_server_files::invalidate_status(std::path::Path::new(path));
        self.generation.fetch_add(1, Ordering::Relaxed) + 1
    }
    // The files crate's status cache has no watched mode to switch.
    fn set_git_status_watcher(&self, _path: &str, _active: bool) {}
    fn refresh_git_status(&self, _path: &str, _generation: u64) {}
    fn broadcast(&self, frame: Value) {
        self.events.publish(frame);
    }
}

pub(super) fn install(app: &Arc<App>) {
    super::census::install(app);
    super::freezer::install(app);
    app.services.put(Arc::new(Mutex::new(CommandRuns::default())));
    app.services.put(Arc::new(Mutex::new(ServiceWatch::new())));
    app.services.put(Arc::new(MainRelease::default()));
    app.services.put(Arc::new(super::release::Releases::read(&app.root)));

    let host: Arc<dyn ProjectWatchHost> =
        Arc::new(WatchHost { home: app.ctx.home.to_string_lossy().into_owned(), events: app.ctx.events.clone(), generation: AtomicU64::new(0) });
    let watchers: Watchers = ProjectWatchers::new(Arc::new(host), |path, watched| {
        if watched.is_none() {
            topics_server_files::invalidate_file_tree(std::path::Path::new(path));
        }
    });
    app.services.put(Arc::new(watchers));

    let public = app.public_dir();
    app.services.put(Arc::new(Mutex::new(BundleProbe::new(public.clone(), PROBE_REPEAT_MS, js::now_ms()))));
    // Only where the flag file switches hot delivery on.
    if let Some(reload) = BundleReload::start(public, &dirs::state_dir(&app.root)) {
        app.services.put(Arc::new(Mutex::new(reload)));
    }

    #[cfg(unix)]
    {
        use topics_server_system_around::integrations::webrtc_bridge::{resolve_bin, socket_path, Bridge};
        let env: jsx::Env = std::env::vars().collect();
        let data_dir = std::env::var("DATA_DIR").ok();
        let socket = socket_path(&env, &app.root.to_string_lossy(), data_dir.as_deref());
        // Lazy: the sidecar starts at the first offer.
        app.services.put(Arc::new(Bridge::new(resolve_bin(&env, &app.root), socket)));
    }
}

/// `thawLedgerAtBoot`: what a dead server left stopped is continued.
fn thaw_what_was_frozen(state_dir: &std::path::Path) {
    let io = FileLedgerIo { path: state_dir.join(".state").join("swap-freeze.json"), log: |line: &str| eprintln!("{line}") };
    let mut ledger = SwapFreezeLedger::new(io);
    let lstart_of = |pids: &[i64]| -> Option<HashMap<i64, String>> {
        let list = pids.iter().map(i64::to_string).collect::<Vec<_>>().join(",");
        let answer = capture_with_deadline(&["/bin/ps", "-o", "pid=,lstart=", "-p", &list], 4_000, &[("LC_ALL", "C")])?;
        let line = |l: &str| {
            let (pid, start) = l.trim().split_once(char::is_whitespace)?;
            Some((pid.parse().ok()?, start.trim().to_string()))
        };
        Some(answer.text.lines().filter_map(line).collect())
    };
    let signal = |pid: i64| -> Result<(), String> {
        // 0, 1 and -1 would reach a whole group or init.
        if pid.unsigned_abs() <= 1 {
            return Err("refused".into());
        }
        let status = std::process::Command::new("kill").args(["-CONT", "--", &pid.to_string()]).stderr(std::process::Stdio::null()).status();
        match status {
            Ok(s) if s.success() => Ok(()),
            _ => Err("gone".into()),
        }
    };
    ledger.unslow_at_boot(lstart_of, |pid| topics_server_shared::server::low_priority::set_background(pid, false));
    if let Err(error) = ledger.thaw_at_boot(lstart_of, signal, |line| eprintln!("{line}")) {
        eprintln!("[freeze] boot thaw failed: {error}");
    }
}

/// The pane repair, then the first snapshot: what was there before any client
/// writes is kept on disk.
async fn repair_and_snapshot(app: Arc<App>) {
    let home = app.ctx.home.to_string_lossy().into_owned();
    let done = app
        .ctx
        .db
        .write(move |db| {
            match ui_state::repair_canonical_pane_state(&Panes { db, home: &home }, js::now_ms()) {
                Ok(report) if !report.pairs.is_empty() => println!(
                    "[Startup] ui_state canonical repair: {} project pane(s) resolved, {} per-project row(s) renamed, {} dropped",
                    report.pairs.len(),
                    report.renamed.len(),
                    report.dropped.len()
                ),
                Ok(_) => {}
                Err(error) => eprintln!("[Startup] ui_state canonical repair failed: {error}"),
            }
            match ui_state::snapshot(db, &dirs::topics_home(), js::now_ms()) {
                Ok(path) => println!("[UiStateBackup] initial snapshot written → {}", path.display()),
                Err(error) => eprintln!("[UiStateBackup] initial snapshot failed: {error}"),
            }
            Ok(())
        })
        .await;
    if let Err(error) = done {
        eprintln!("[Startup] ui_state boot: {error}");
    }
}

/// `publishBundle` as the release asks it: the reason when nothing whole is served.
pub(super) fn publish(staging: &str, public_dir: &str) -> Option<String> {
    match publish_bundle(std::path::Path::new(staging), std::path::Path::new(public_dir), js::now_ms()) {
        Ok(done) => done.broken,
        Err(error) => Some(error.to_string()),
    }
}

/// The half of a release that runs when the restarted server boots.
fn finish_release(root: &std::path::Path) {
    let work = dirs::topics_home().join("release");
    if read_pending_release(&work).is_none() {
        return;
    }
    let head = capture_with_deadline(&["git", "-C", &root.to_string_lossy(), "rev-parse", "HEAD"], 5_000, &[]);
    let head = head.map(|c| c.text.trim().to_string()).filter(|s| !s.is_empty());
    let out = finish_pending_release(&work, head.as_deref(), &|line| println!("{line}"), &publish);
    println!("[release] pending release: {}", out["status"].as_str().unwrap_or("?"));
}

/// Jobs Bun arms here that still need another crate, each said once and only
/// when this installation would have run it.
fn say_what_is_off() {
    let env: jsx::Env = std::env::vars().collect();
    if env.get("TOPICS_MAC_BRIDGE").is_some_and(|v| v == "1") && relay_switches(&env).on {
        println!("[mac-bridge] relay not opened: not wired: server-remote-agents::cloud::node::CloudNodeDeps::bridge (no card key is issued)");
    }
}

pub(super) fn start(app: &Arc<App>) {
    let state_dir = dirs::state_dir(&app.root);
    // It signals processes of this machine only, those its own ledger names.
    tokio::task::spawn_blocking(move || thaw_what_was_frozen(&state_dir));
    tokio::spawn(repair_and_snapshot(app.clone()));
    if !quiet_skip("production release") {
        let root = app.root.clone();
        tokio::task::spawn_blocking(move || finish_release(&root));
    }
    say_what_is_off();
    super::freezer::start(app);
    super::orphans::start(app);
    super::leftovers::start(app);
    super::discord::start(app);
    super::cards::start(app);
    super::follow::start(app);
}

#[cfg(test)]
mod tests {
    use crate::wire::db::Keys;
    use topics_server_system_around::product::ports::PaneKeys;

    #[test]
    fn a_project_keeps_the_key_the_client_writes() {
        // The vectors of `server-prefs`, taken from `shared/project-keys.ts`.
        assert_eq!(Keys.project_panes_key("/home/a/progetto è"), "topics-project-panes-1d9ln");
        assert_eq!(Keys.project_panes_key(""), "topics-project-panes-0");
    }
}
