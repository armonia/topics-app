//! The timers: the server watch of BGVIS-08, the detector (which also follows
//! the background shells), the nice sweep, the orphan census and the reaper.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use topics_server_core::{dirs, js, Db};
use topics_server_fleet::api::commands::*;
use topics_server_fleet::api::processes as machine;
use topics_server_fleet::api::processes::TerminalsPort;
use topics_server_fleet::ports::processes as ports;
use topics_server_system_around::api::{ListenAddress, ServiceWatch};
use topics_server_system_around::processes::command_services::{is_service_candidate, ServiceCommand, ServiceProbes, ServiceRow};

use super::host::{block, guard, Probes};
use super::{terminals, Fleet};
use crate::App;

const SERVICE_WATCH_MIN: Duration = Duration::from_millis(2_000);
const NICE_EVERY: Duration = Duration::from_secs(20);
const CENSUS_FIRST: Duration = Duration::from_secs(15 * 60);
const CENSUS_EVERY: Duration = Duration::from_secs(6 * 60 * 60);

/// `TOPICS_QUIET=1`: nothing that reaches outside starts.
fn quiet(what: &str) -> bool {
    let on = std::env::var("TOPICS_QUIET").is_ok_and(|v| matches!(v.trim().to_lowercase().as_str(), "1" | "true" | "yes"));
    let kept = std::env::var("TOPICS_QUIET_KEEP").is_ok_and(|v| v.split(',').any(|f| !f.trim().is_empty() && what.to_lowercase().contains(&f.trim().to_lowercase())));
    if on && !kept {
        println!("[quiet] {what}: off (TOPICS_QUIET=1)");
    }
    on && !kept
}

pub(super) fn start(app: &Arc<App>, fleet: Arc<Fleet>) {
    watch_services(fleet.clone());
    detect(app.clone(), fleet.clone());
    nice_sweep(app.clone());
    census(app.clone());
    reaper(app.clone(), fleet);
}

pub(super) fn service_row(row: &ScriptProcess) -> ServiceRow {
    ServiceRow {
        process_id: row.process_id.clone(),
        script_name: row.script_name.clone(),
        command: row.command.clone(),
        started_at: row.started_at.clone(),
        status: match row.status {
            Status::Running => "running",
            Status::Done => "done",
            Status::Error => "error",
        }
        .into(),
        pid: row.pid,
        completed_at: row.completed_at.clone(),
        exit_code: row.exit_code,
        cmd: row.cmd.as_ref().map(|c| ServiceCommand { session_key: c.session_key.clone(), topic_id: c.topic_id.clone(), wake: c.wake, stopped: c.is_stopped() }),
    }
}

/// `servesHtml`: a 2xx in HTML at `/`, only the head read.
fn serves_html(address: &ListenAddress) -> bool {
    let host = match address.host.as_str() {
        "*" | "0.0.0.0" | "[::]" | "::" => "127.0.0.1",
        other => other,
    };
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    let limit = Duration::from_millis(800);
    let Some(target) = (bare, address.port).to_socket_addrs().ok().and_then(|mut a| a.next()) else { return false };
    let Ok(mut stream) = TcpStream::connect_timeout(&target, limit) else { return false };
    let asked = format!("GET / HTTP/1.1\r\nHost: {host}:{}\r\nAccept: text/html\r\nConnection: close\r\n\r\n", address.port);
    if stream.set_read_timeout(Some(limit)).is_err() || stream.write_all(asked.as_bytes()).is_err() {
        return false;
    }
    let mut head = Vec::new();
    let mut chunk = [0u8; 1024];
    while head.len() < 16 * 1024 && !head.windows(4).any(|w| w == b"\r\n\r\n") {
        match stream.read(&mut chunk) {
            Ok(n) if n > 0 => head.extend_from_slice(&chunk[..n]),
            _ => break,
        }
    }
    let head = String::from_utf8_lossy(&head).to_ascii_lowercase();
    let ok = head.split(' ').nth(1).is_some_and(|code| code.starts_with('2'));
    ok && head.lines().take_while(|l| !l.is_empty()).any(|l| l.starts_with("content-type:") && l.contains("text/html"))
}

struct Watcher<'a> {
    fleet: &'a Fleet,
    changed: Vec<String>,
}

impl ServiceProbes for Watcher<'_> {
    fn listeners_of(&mut self, pids: &[i64]) -> Option<HashMap<i64, Vec<ListenAddress>>> {
        let ports = listening_ports(SERVICE_WATCH_MIN / 2);
        let handle = &self.fleet.host.handle;
        let mut out = HashMap::new();
        for pid in pids {
            let Ok(root) = u32::try_from(*pid) else { continue };
            let tree = block(handle, machine::descendant_pids(root, false))?;
            out.insert(*pid, ports.iter().filter(|p| tree.contains(&p.pid)).map(|p| ListenAddress { host: p.host.clone(), port: p.port }).collect());
        }
        Some(out)
    }

    fn alive(&mut self, pid: i64) -> bool {
        u32::try_from(pid).is_ok_and(machine::is_pid_alive)
    }

    fn on_change(&mut self, row: &ServiceRow) {
        self.changed.push(row.process_id.clone());
    }

    fn serves_html(&mut self, address: &ListenAddress) -> bool {
        serves_html(address)
    }
}

/// One pass of the watcher; the wait before the next, `None` to sleep until a kick.
pub(super) fn watch_pass(fleet: &Fleet, watch: &mut ServiceWatch) -> Option<u64> {
    for id in std::mem::take(&mut *guard(&fleet.host.forgotten)) {
        watch.forget(&id);
    }
    let (running, _) = fleet.commands.service_snapshot();
    let rows: Vec<ServiceRow> = running.iter().map(service_row).collect();
    let mut probes = Watcher { fleet, changed: Vec::new() };
    let next = watch.on_timer(&rows, &mut probes, js::now_ms());
    {
        let mut listen = guard(&fleet.host.listen);
        for row in rows.iter().filter(|r| is_service_candidate(r)) {
            match watch.listen_of(&row.process_id) {
                Some(found) => listen.insert(row.process_id.clone(), found.clone()),
                None => listen.remove(&row.process_id),
            };
        }
    }
    for id in probes.changed {
        if let Some(cmd) = running.iter().find(|r| r.process_id == id).and_then(|r| r.cmd.as_ref()) {
            fleet.commands.broadcast_scripts_update();
            topics_server_fleet::ports::commands::Host::push_background_changed(fleet.host.as_ref(), &cmd.session_key, cmd.topic_id.as_deref());
        }
    }
    next
}

fn watch_services(fleet: Arc<Fleet>) {
    tokio::spawn(async move {
        let mut watch = ServiceWatch::new();
        let mut wait = Some(SERVICE_WATCH_MIN.as_millis() as u64);
        loop {
            match wait {
                Some(ms) => {
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(ms)) => {}
                        _ = fleet.host.kick.notified() => {
                            // The fast cadence again, after the port had time to open.
                            watch.kick();
                            tokio::time::sleep(SERVICE_WATCH_MIN).await;
                        }
                    }
                }
                None => {
                    fleet.host.kick.notified().await;
                    watch.kick();
                    tokio::time::sleep(SERVICE_WATCH_MIN).await;
                }
            }
            let pass = fleet.clone();
            let done = tokio::task::spawn_blocking(move || {
                let next = watch_pass(&pass, &mut watch);
                (watch, next)
            })
            .await;
            let Ok((back, next)) = done else { return };
            (watch, wait) = (back, next);
        }
    });
}

/// One cycle of the detector. True when the list changed.
fn detection_pass(app: &App, fleet: &Fleet, ghost_probed_at: &mut i64) -> bool {
    let probes = Probes { handle: fleet.host.handle.clone() };
    // Shells are reconciled always: one need not listen on a port to be alive.
    let mut changed = fleet.commands.reconcile_background_shells(&probes);
    fleet.commands.settle_dead_stop_failed_commands();
    if changed {
        fleet.commands.broadcast_scripts_update();
    }
    let Some(terminals) = terminals::find(app) else { return changed };
    let sessions = terminals.0.agent_sessions();
    let interested = js::now_ms() < fleet.interested_until.load(Ordering::Relaxed);
    let mut ghosts = false;
    let worktrees = std::env::var_os("TOPICS_WORKTREES_DIR").map_or_else(|| dirs::topics_home().join("worktrees"), Into::into);
    if !sessions.is_empty() && fleet.commands.has_ghost_candidates(&worktrees) && js::now_ms() - *ghost_probed_at >= GHOST_CWD_PROBE_MIN_INTERVAL_MS {
        *ghost_probed_at = js::now_ms();
        ghosts = fleet.commands.reap_ghost_scripts(&worktrees, ghost_reap_armed(), &probes);
    }
    let found = fleet.commands.detect_servers(&sessions, &dirs::home(), app.port, interested, &probes);
    changed |= found || ghosts;
    if changed {
        fleet.commands.broadcast_scripts_update();
    }
    changed
}

fn detect(app: Arc<App>, fleet: Arc<Fleet>) {
    tokio::spawn(async move {
        if terminals::find(&app).is_none() {
            eprintln!("[detect] not wired: terminals::TerminalsHandle; servers started in a terminal are not listed");
        }
        let mut wait = DETECTION_INTERVAL_MS;
        let mut ghost_probed_at = 0;
        loop {
            let (app, pass) = (app.clone(), fleet.clone());
            let done = tokio::task::spawn_blocking(move || {
                let changed = detection_pass(&app, &pass, &mut ghost_probed_at);
                (changed, ghost_probed_at)
            })
            .await;
            let Ok((changed, probed)) = done else { return };
            ghost_probed_at = probed;
            wait = next_detection_delay(wait, changed);
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(wait)) => {}
                _ = fleet.detect_now.notified() => wait = DETECTION_INTERVAL_MS,
            }
        }
    });
}

struct Capture;

impl ports::Capture for Capture {
    fn capture<'a>(&'a self, argv: &'a [&'a str], timeout: Duration, env: &'a [(&'a str, &'a str)]) -> ports::BoxFuture<'a, Option<String>> {
        Box::pin(async move {
            let argv: Vec<String> = argv.iter().map(|a| a.to_string()).collect();
            let mut full: HashMap<String, String> = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect();
            full.extend(env.iter().map(|(k, v)| (k.to_string(), v.to_string())));
            let done = machine::run_bounded(&argv, machine::SpawnOptions { timeout, env: Some(full), ..Default::default() }).await;
            (!done.spawn_failed && !done.timed_out && done.exit_code.is_some()).then_some(done.stdout)
        })
    }
}

/// `lowerPriority` of `lib/low-priority.ts`.
struct Nice;

impl ports::Priority for Nice {
    fn agent_nice(&self) -> i64 {
        15
    }

    fn lower_priority(&self, pid: u32) {
        let run = |program: &str, args: &[&str]| {
            if std::path::Path::new(program).exists() {
                let _ = std::process::Command::new(program).args(args).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status();
            }
        };
        let pid = pid.to_string();
        run("/usr/bin/renice", &["-n", "15", "-p", &pid]);
        if cfg!(target_os = "macos") {
            run("/usr/sbin/taskpolicy", &["-c", "utility", "-p", &pid]);
        }
    }
}

/// The agents' CLI trees run below the server.
fn nice_sweep(app: Arc<App>) {
    tokio::spawn(async move {
        let mut every = tokio::time::interval_at(tokio::time::Instant::now() + NICE_EVERY, NICE_EVERY);
        loop {
            every.tick().await;
            let mut pids: Vec<u32> = topics_server_providers::core::procs::list_session_cli_pids().into_values().collect();
            if let Some(terminals) = terminals::find(&app) {
                pids.extend(terminals.0.agent_sessions().iter().map(|s| s.pty_pid));
            }
            machine::sweep_fleet_nice(&pids, &Capture, &Nice).await;
        }
    });
}

struct CensusPorts {
    db: Db,
    terminals: Arc<TerminalsPort>,
}

impl ports::Census for CensusPorts {
    fn sessions(&self) -> Vec<(String, bool, bool)> {
        self.terminals.0.roster()
    }

    fn ui_state_values(&self) -> Vec<String> {
        // Zero rows means "did not look": the park rule then does nothing.
        self.db
            .read_blocking(|db| {
                let mut statement = db.prepare("SELECT value FROM ui_state")?;
                let values: Vec<String> = statement.query_map([], |r| r.get::<_, Option<String>>(0))?.map(|v| v.map(Option::unwrap_or_default)).collect::<Result<_, _>>()?;
                // `.filter(Boolean)`: an empty row is no layout that was read.
                Ok(values.into_iter().filter(|v| !v.is_empty()).collect())
            })
            .unwrap_or_default()
    }

    fn referenced_session_ids(&self, value: &str) -> HashSet<String> {
        topics_server_chat::external::orphan_sessions::referenced_session_ids_in(value).into_iter().collect()
    }

    fn scan(&self, input: ports::OrphanScanInput) -> ports::OrphanScan {
        use topics_server_chat::external::orphan_sessions::{scan_orphan_sessions, OrphanScanInput};
        let found = scan_orphan_sessions(&OrphanScanInput {
            live_session_ids: input.live_session_ids,
            referenced_ids: input.referenced_ids,
            attached_ids: input.attached_ids,
            sub_agent_ids: input.sub_agent_ids,
        });
        let spared = found.spared_reasons.iter().map(|(why, n)| (why.clone(), n.as_u64().unwrap_or(0))).collect();
        ports::OrphanScan { examined: found.examined, orphans: found.orphans, spared_reasons: spared }
    }

    fn plan_park(&self, now: &[String], before: &HashSet<String>, ui_state_rows: usize, enabled: bool) -> ports::ParkPlan {
        use topics_server_fleet::nodes::orphan_tools::{format_orphan_park_plan, plan_orphan_park};
        let plan = plan_orphan_park(now, before, ui_state_rows as i64, enabled);
        let worth_saying = !plan.park.is_empty() || !plan.held.is_empty() || plan.blocked.is_some();
        let line = worth_saying.then(|| format_orphan_park_plan(&plan));
        ports::ParkPlan { park: plan.park, remember: plan.remember, line }
    }

    fn park(&self, ids: &[String]) {
        self.terminals.0.park(ids);
    }

    fn log(&self, line: &str) {
        println!("{line}");
    }
}

/// Ghost scripts are only reported until this is set.
fn ghost_reap_armed() -> bool {
    std::env::var("TOPICS_GHOST_REAP").is_ok_and(|v| v == "1")
}

/// On unless the variable says `0`.
fn orphan_park_enabled() -> bool {
    std::env::var("TOPICS_ORPHAN_PARK").unwrap_or_else(|_| "1".into()).trim() != "0"
}

fn census(app: Arc<App>) {
    tokio::spawn(async move {
        let Some(terminals) = terminals::find(&app) else {
            eprintln!("[orphan-census] not wired: terminals::TerminalsHandle; the census is off");
            return;
        };
        let enabled = orphan_park_enabled();
        let mut runner = machine::OrphanCensusRunner::new(CensusPorts { db: app.ctx.db.clone(), terminals }, enabled);
        let mut every = tokio::time::interval_at(tokio::time::Instant::now() + CENSUS_FIRST, CENSUS_EVERY);
        loop {
            every.tick().await;
            let done = tokio::task::spawn_blocking(move || {
                runner.run_once();
                runner
            })
            .await;
            let Ok(back) = done else { return };
            runner = back;
        }
    });
}

struct ReaperFacts {
    db: Db,
    fleet: Arc<Fleet>,
    terminals: Arc<TerminalsPort>,
    port: u16,
}

impl machine::ReaperServer for ReaperFacts {
    fn settings(&self) -> topics_server_fleet::processes::reaper_rules::Settings {
        let raw: Option<String> = self
            .db
            .read_blocking(|db| db.query_row("SELECT process_reaper_json FROM app_settings WHERE id = 1", [], |r| r.get(0)))
            .ok()
            .flatten();
        machine::parse_process_reaper_settings(raw.as_deref())
    }

    fn tracked_pids(&self) -> Vec<u32> {
        let mut pids = self.fleet.commands.list_running_script_pids();
        pids.extend(self.terminals.0.fleet_pids());
        pids
    }

    fn protected_ports(&self) -> Vec<u16> {
        vec![self.port]
    }

    async fn listeners(&self) -> Vec<(u32, u16)> {
        let read = tokio::task::spawn_blocking(|| listening_ports(PORT_CACHE_TTL)).await.unwrap_or_default();
        read.into_iter().map(|p| (p.pid, p.port)).collect()
    }

    fn log(&self, line: &str) {
        println!("{line}");
    }
}

fn reaper(app: Arc<App>, fleet: Arc<Fleet>) {
    if quiet("process reaper (signals leftover processes)") {
        return;
    }
    // Without the terminals' pids it could signal what a terminal runs.
    let Some(terminals) = terminals::find(&app) else {
        eprintln!("[process-reaper] not wired: terminals::TerminalsHandle; the reaper is off");
        return;
    };
    let facts = ReaperFacts { db: app.ctx.db.clone(), fleet, terminals, port: app.port };
    drop(machine::start_process_reaper(Arc::new(facts), topics_server_fleet::wiring::Processes));
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[test]
    fn the_variables_arm_the_ghost_reaper_and_stop_the_census() {
        std::env::remove_var("TOPICS_GHOST_REAP");
        std::env::remove_var("TOPICS_ORPHAN_PARK");
        assert!(!ghost_reap_armed() && orphan_park_enabled());
        std::env::set_var("TOPICS_GHOST_REAP", "1");
        std::env::set_var("TOPICS_ORPHAN_PARK", " 0 ");
        assert!(ghost_reap_armed() && !orphan_park_enabled());
        std::env::remove_var("TOPICS_GHOST_REAP");
        std::env::remove_var("TOPICS_ORPHAN_PARK");
    }
}
