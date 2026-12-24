//! The services of the three areas and what Bun does once at boot: the swap
//! freezer's thaw, the pane repair, the first `ui_state` snapshot, the end of a
//! release, and one line for each job left off.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::Value;
use topics_server_agents_around::machine::protected_app_data;
use topics_server_agents_around::terminals::swap_freeze_ledger::{FileLedgerIo, SwapFreezeLedger};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::{dirs, js, Events};
use topics_server_shared::server::canonical_project_path::canonical_project_path;
use topics_server_system_around::housekeeping::bundle::{BundleProbe, BundleReload, PROBE_REPEAT_MS};
use topics_server_system_around::housekeeping::ports::{KeyRename, PaneStore, ProjectWatchHost};
use topics_server_system_around::housekeeping::ui_state;
use topics_server_system_around::housekeeping::watcher::ProjectWatchers;
use topics_server_system_around::integrations::jsx;
use topics_server_system_around::integrations::mac_bridge_relay::relay_switches;
use topics_server_system_around::integrations::production_release::{finish_pending_release, read_pending_release};
use topics_server_system_around::integrations::release_deploy::MainRelease;
use topics_server_system_around::integrations::revisione_pr::read_pr_review_config;
use topics_server_system_around::processes::command_runs::CommandRuns;
use topics_server_system_around::processes::command_services::ServiceWatch;
use topics_server_system_around::processes::probes::capture_with_deadline;
use topics_server_system_around::processes::swap_freeze::SwapFreezer;
use topics_server_system_around::product::panes::{self, ProjectPathPair};
use topics_server_system_around::product::ports::PaneKeys;

use super::{e2e, quiet_skip};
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
    app.services.put(Arc::new(Mutex::new(SwapFreezer::new())));
    app.services.put(Arc::new(Mutex::new(CommandRuns::default())));
    app.services.put(Arc::new(Mutex::new(ServiceWatch::new())));
    app.services.put(Arc::new(MainRelease::default()));

    let host: Arc<dyn ProjectWatchHost> =
        Arc::new(WatchHost { home: app.ctx.home.to_string_lossy().into_owned(), events: app.ctx.events.clone(), generation: AtomicU64::new(0) });
    let watchers: Watchers = ProjectWatchers::new(Arc::new(host), |path, watched| {
        if watched.is_none() {
            topics_server_files::invalidate_file_tree(std::path::Path::new(path));
        }
    });
    app.services.put(Arc::new(watchers));

    let public = app.root.join("public");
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
    if let Err(error) = ledger.thaw_at_boot(lstart_of, signal, |line| eprintln!("{line}")) {
        eprintln!("[freeze] boot thaw failed: {error}");
    }
}

struct Panes<'a> {
    db: &'a Connection,
    home: String,
}

/// `projectPanesKey` of `shared/project-keys.ts`.
struct PanesKeys;

impl PaneKeys for PanesKeys {
    fn project_panes_key(&self, project_path: &str) -> String {
        let hash = project_path.encode_utf16().fold(0i32, |h, c| i32::from(c).wrapping_add((h << 5).wrapping_sub(h)));
        let mut n = i64::from(hash).unsigned_abs();
        let mut digits = Vec::new();
        loop {
            digits.push(char::from_digit((n % 36) as u32, 36).unwrap_or('0'));
            n /= 36;
            if n == 0 {
                break;
            }
        }
        format!("topics-project-panes-{}", digits.iter().rev().collect::<String>())
    }
}

impl PaneStore for Panes<'_> {
    fn canonical_snapshot(&self, snapshot: &Value, now: i64) -> (Value, Vec<(String, String)>) {
        let (value, pairs) = panes::canonical_pane_snapshot(snapshot, |p| canonical_project_path(p, &self.home), now);
        (value, pairs.into_iter().map(|p| (p.raw, p.canon)).collect())
    }
    fn key_renames(&self, pairs: &[(String, String)]) -> Vec<KeyRename> {
        let pairs: Vec<ProjectPathPair> = pairs.iter().map(|(raw, canon)| ProjectPathPair { raw: raw.clone(), canon: canon.clone() }).collect();
        panes::project_panes_key_renames(&pairs, &PanesKeys).into_iter().map(|(from, to)| KeyRename { from, to }).collect()
    }
    fn pane_store(&self) -> Option<String> {
        self.db.query_row("SELECT value FROM ui_state WHERE key = 'pane-store-v2'", [], |r| r.get(0)).optional().ok().flatten()
    }
    fn rewrite(&self, value: String, renames: &[KeyRename]) -> Result<(Vec<KeyRename>, Vec<String>), String> {
        let run = || -> rusqlite::Result<(Vec<KeyRename>, Vec<String>)> {
            let tx = self.db.unchecked_transaction()?;
            let seq: i64 = tx.query_row("SELECT COALESCE(MAX(server_seq), 0) FROM ui_state", [], |r| r.get(0))?;
            tx.execute(
                "UPDATE ui_state SET value = ?, payload_version = 2, server_seq = ?, updated_at = datetime('now') WHERE key = 'pane-store-v2'",
                rusqlite::params![value, seq + 1],
            )?;
            let exists = |key: &str| tx.query_row("SELECT 1 FROM ui_state WHERE key = ?", [key], |_| Ok(())).optional().map(|r| r.is_some());
            let (mut renamed, mut dropped) = (Vec::new(), Vec::new());
            for rename in renames {
                if !exists(&rename.from)? {
                    continue;
                }
                if exists(&rename.to)? {
                    tx.execute("DELETE FROM ui_state WHERE key = ?", [&rename.from])?;
                    dropped.push(rename.from.clone());
                } else {
                    tx.execute("UPDATE ui_state SET key = ? WHERE key = ?", [&rename.to, &rename.from])?;
                    renamed.push(rename.clone());
                }
            }
            tx.commit()?;
            Ok((renamed, dropped))
        };
        run().map_err(|e| e.to_string())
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
            match ui_state::repair_canonical_pane_state(&Panes { db, home }, js::now_ms()) {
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

/// The half of a release that runs when the restarted server boots.
fn finish_release(root: &std::path::Path) {
    let work = dirs::topics_home().join("release");
    let Some(pending) = read_pending_release(&work) else { return };
    let head = capture_with_deadline(&["git", "-C", &root.to_string_lossy(), "rev-parse", "HEAD"], 5_000, &[]);
    let head = head.map(|c| c.text.trim().to_string()).filter(|s| !s.is_empty());
    let has_bundle = pending.staging.as_deref().is_some_and(|s| std::path::Path::new(s).join("index.html").exists());
    // The publisher is `scripts/build-client-publish`: without it the staged
    // bundle is left where it is rather than thrown away as broken.
    if has_bundle && head.as_deref() == Some(pending.commit.as_str()) {
        eprintln!("[release] the staged client bundle is not published: not wired: scripts::publishBundle");
        return;
    }
    let out = finish_pending_release(&work, head.as_deref(), &|line| println!("{line}"), &|_, _| Some("not wired: scripts::publishBundle".into()));
    println!("[release] pending release: {}", out["status"].as_str().unwrap_or("?"));
}

/// Jobs Bun arms here that need another crate: said once, and only when this
/// installation would have run them.
async fn say_what_is_off(app: Arc<App>) {
    let env: jsx::Env = std::env::vars().collect();
    let settings = app
        .ctx
        .db
        .read(|db| {
            let flag = |sql: &str| db.query_row(sql, [], |r| r.get::<_, Option<i64>>(0)).optional().ok().flatten().flatten() == Some(1);
            Ok((
                flag("SELECT discord_presence_enabled FROM app_settings WHERE id = 1"),
                flag("SELECT 1 FROM board_settings WHERE backlog_triage = 1 LIMIT 1"),
            ))
        })
        .await;
    let (discord, triage) = settings.unwrap_or((false, false));
    if discord {
        println!("[discord] presence not armed: not wired: chat::activeStreams, terminals::countBusyAgentTerminals");
    }
    if !e2e() {
        if triage {
            println!("[backlog-triage] not armed: not wired: tasks::TaskService, providers::complete");
        }
        println!("[model-follow] not armed: not wired: providers::liveModels, providers::probe");
    }
    if env.get("TOPICS_MAC_BRIDGE").is_some_and(|v| v == "1") && relay_switches(&env).on {
        println!("[mac-bridge] relay not opened: not wired: fleet::cloudNode::launch (no card key is issued)");
    }
    if read_pr_review_config(&env, &dirs::app_data_dir()).is_some() {
        println!("[revisione-pr] not armed: not wired: tasks::TaskService::create");
    }
    println!("[freeze] swap freezer not armed: not wired: nodes::memSignal, providers::listSessionCliPids");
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
    tokio::spawn(say_what_is_off(app.clone()));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_project_keeps_the_key_the_client_writes() {
        // The vectors of `server-prefs`, taken from `shared/project-keys.ts`.
        assert_eq!(PanesKeys.project_panes_key("/home/a/progetto è"), "topics-project-panes-1d9ln");
        assert_eq!(PanesKeys.project_panes_key(""), "topics-project-panes-0");
    }
}
