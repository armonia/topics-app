//! The start and the end of the server without Bun (`server.ts`, `server/boot/*`).
//! Front mode (with Bun) never comes here.
//!
//! The order of the start, and why:
//! 1. environment: a server of a dispatch worktree moves to its own home and
//!    port, the old gateway token leaves ([`prepare_environment`], before any
//!    thread exists);
//! 2. signals: until the start is over, SIGTERM and SIGINT just exit;
//! 3. a checkout with migrations the binary does not embed is refused, then the
//!    single-instance lock, before anything is opened or touched;
//! 4. a primary switch left pending is applied, before the database opens;
//! 5. the database: opened or created, migrated;
//! 6. the port, then every service (`native/server-app`), the repairs that only
//!    touch the database and the timers (`wire/db.rs`, `wire/shared.rs`), and
//!    the write fence of a handed over primary;
//! 7. requests are accepted and `daemon-state.json` is written.
//!
//! The end: tell the clients, stop accepting, run what the services registered
//! (`ShutdownHooks`), checkpoint and close the database, remove the state file
//! and the lock.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;
use topics_server_core::dirs;
use topics_server_app::wire::restart::RestartSoon;
use topics_server_db::Database;
use topics_server_fleet::ports::primary::{InstanceEntry, InstanceFiles};
use topics_server_fleet::primary::fence::receive_checks_for;
use topics_server_fleet::primary::markers::{read_retired, RetiredPhase};
use topics_server_fleet::primary::switch::{PendingChange, Switch};
use topics_server_shared::api::process_env;
use topics_server_shared::server::shutdown_hooks::ShutdownHooks;
use topics_server_shared::services::daemon_state::{self, LockError};
use tokio::sync::watch;

use crate::config::Config;
use crate::watchdog::ServiceWatchdog;
use crate::upstream::Upstream;
use crate::{assets, daemon, gate, listen, proxy, slices, solo, App, Error};

/// How long one registered step of the shutdown may take: the widest window a
/// provider of Bun gives its children (`stopAllProviders`), with room.
const STEP_LIMIT: Duration = Duration::from_secs(5);

/// Everything that changes the environment of the process. Call it from `main`
/// before the runtime starts: no other thread may be reading the environment.
pub fn prepare_environment() {
    // The old gateway token is good for nothing: no child inherits it.
    std::env::remove_var("GATEWAY_TOKEN");
    // Started by a chat's command (a restart), this server is not that chat's
    // process, and what it starts later must not be either (`chat_procs`).
    std::env::remove_var("TOPICS_PROC_CALL");
    let env = process_env();
    if env.get("TOPICS_ALLOW_WORKTREE_PROD").is_some_and(|v| !v.is_empty()) {
        return;
    }
    let Ok(root) = Config::from_env().map(|c| c.root) else { return };
    let (Some(base), Some(home)) = (root.to_str(), dirs::home().to_str().map(str::to_string)) else { return };
    let Some(isolated) = daemon_state::worktree_isolation_home(base, &home, has_owner_marker(&root)) else { return };
    for (name, value) in daemon_state::worktree_isolation_env(&env, &isolated) {
        match value {
            Some(value) => std::env::set_var(name, value),
            None => std::env::remove_var(name),
        }
    }
    let port = std::env::var("PORT").unwrap_or_default();
    println!(
        "[Daemon] worktree server isolated → TOPICS_HOME={}, PORT={}, tunnel {} (won't touch production)",
        dirs::topics_home().display(),
        if port == "0" { "ephemeral" } else { &port },
        std::env::var("TOPICS_TUNNEL_PORT").unwrap_or_else(|_| "off".into())
    );
}

/// `readOwnerMarker(dir) !== null` (`server/services/worktree-owner.ts`): the
/// marker Topics writes in the git admin folder of a worktree it made.
fn has_owner_marker(dir: &Path) -> bool {
    let Ok(dot_git) = std::fs::read_to_string(dir.join(".git")) else { return false };
    let Some(admin) = dot_git.lines().find_map(|l| l.strip_prefix("gitdir:")).map(str::trim).filter(|a| !a.is_empty()) else { return false };
    let Ok(raw) = std::fs::read(dir.join(admin).join("topics-owner")) else { return false };
    serde_json::from_slice::<serde_json::Value>(&raw).is_ok_and(|v| v["worktreeId"].is_string() && v["projectId"].is_string())
}

/// Turns `true` when the process is asked to stop: by signal, or by
/// `POST /__daemon/shutdown`.
pub type Stop = Arc<watch::Sender<bool>>;

/// Listens for the signals from now on. Before `started` is set nothing is owned
/// yet (no child, no client), so a signal ends the process at once, as in Bun.
fn watch_signals(started: Arc<AtomicBool>) -> Result<Stop, Error> {
    let stop: Stop = Arc::new(watch::Sender::new(false));
    let ask = stop.clone();
    let heard = move |name: &str| {
        if !started.load(Ordering::SeqCst) {
            println!("[Shutdown] {name} received during init — exiting cleanly (nothing owned yet)");
            std::process::exit(0);
        }
        if ask.send_replace(true) {
            println!("[Shutdown] {name} received while already shutting down — ignored");
        } else {
            println!("[Shutdown] Received {name}");
        }
    };
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut term = signal(SignalKind::terminate())?;
        let mut int = signal(SignalKind::interrupt())?;
        tokio::spawn(async move {
            loop {
                tokio::select! { _ = term.recv() => heard("SIGTERM"), _ = int.recv() => heard("SIGINT") }
            }
        });
    }
    #[cfg(not(unix))]
    tokio::spawn(async move {
        while tokio::signal::ctrl_c().await.is_ok() {
            heard("SIGINT");
        }
    });
    Ok(stop)
}

/// The single-instance lock. A second server exits before it touches anything.
fn take_lock(home: &str) -> Result<(), Error> {
    match daemon_state::acquire_lock(home) {
        Ok(_) => Ok(()),
        Err(error @ LockError::Live(_)) => {
            eprintln!("[Daemon] {error}");
            eprintln!("[Daemon] If the other process is dead, delete ~/.topics/daemon-process.lock manually.");
            std::process::exit(1);
        }
        Err(error) => Err(format!("lock: {error}").into()),
    }
}

/// What a switch reads about the files of an instance (`server/lib/instance-files.ts`).
struct Instance;

impl InstanceFiles for Instance {
    fn entries(&self) -> Vec<InstanceEntry> {
        use topics_server_shared::server::instance_files::INSTANCE_ENTRIES;
        // The two crates name the same fields: through JSON, one becomes the other.
        INSTANCE_ENTRIES.iter().filter_map(|e| serde_json::to_value(e).and_then(serde_json::from_value).ok()).collect()
    }
    fn id_segment(&self) -> String {
        topics_server_shared::server::instance_files::ID_SEGMENT.to_string()
    }
    fn find_cli_transcript(&self, session_id: &str, projects_dir: &Path) -> Option<PathBuf> {
        topics_server_agents_around::agents::subagent_migration::find_cli_transcript(session_id, projects_dir)
    }
    fn decode_column(&self, blob: &[u8]) -> Option<String> {
        topics_server_chat::turn::shared_message_blob::decode_col(topics_server_core::rusqlite::types::ValueRef::Blob(blob)).ok().flatten()
    }
}

/// `bootPrimaryChange`: a switch finishes here, before the database is opened
/// (restore the shipped database, or set this one aside). A failure is said and
/// the server starts on what is there, still fenced if a marker says so.
fn apply_pending_primary_change(config: &Config) {
    let env: std::collections::HashMap<String, String> = process_env().into_iter().collect();
    let data_dir = dirs::data_dir(&config.root);
    let state_dir = dirs::state_dir(&config.root);
    let secrets = topics_server_shared::server::data_dir::resolve_secrets_dir(&state_dir.to_string_lossy(), &process_env(), "");
    let checks = receive_checks_for(secrets.into(), dirs::app_data_dir(), &data_dir, &dirs::home(), &env);
    let change = PendingChange {
        state_dir,
        secrets_dir: checks.secrets_dir,
        db_path: checks.db_path,
        app_data_dir: checks.app_data_dir,
        projects_dir: checks.projects_dir,
        replica: checks.replica,
        holders_of: checks.holders_of,
        now: checks.now,
        log: Box::new(|line| println!("{line}")),
    };
    let applied = Switch::new(Arc::new(Instance)).and_then(|switch| switch.apply_pending_primary_change(&change));
    if let Err(error) = applied {
        eprintln!("[primary] the pending primary change could not be applied: {error}");
    }
    if let Some(fence) = read_retired(&dirs::app_data_dir()) {
        eprintln!(
            "[primary] this server handed the primary over to {} at epoch {} ({}): client writes are refused",
            fence.to_name.as_deref().unwrap_or(&fence.to_machine_id),
            fence.epoch,
            fence.phase.as_str()
        );
    }
}

/// `restartThisServerSoon`: the answer of the request leaves first, then this
/// process stops for its supervisor to start it again.
fn restart_soon(stop: Stop) -> RestartSoon {
    let runtime = tokio::runtime::Handle::current();
    RestartSoon(Box::new(move || {
        let stop = stop.clone();
        runtime.spawn(async move {
            tokio::time::sleep(Duration::from_millis(500)).await;
            eprintln!("[primary] stopping now, for the supervisor to start this server again");
            stop.send_replace(true);
        });
    }))
}

/// `git rev-parse HEAD` of the checkout, read once.
fn boot_commit(root: &Path) -> Option<String> {
    let out = std::process::Command::new("git").arg("-C").arg(root).args(["rev-parse", "HEAD"]).output().ok()?;
    let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))).then_some(sha)
}

/// `probePort`, which knows Topics by the shape of `/api/system/presence`.
/// While that route is not ported, a Topics without Bun says so in its 501, and
/// that answer is Topics too: without this the start would call itself a
/// stranger.
async fn who_answers(port: u16) -> topics_server_mcp::squatter::PortVerdict {
    use topics_server_mcp::squatter::{probe_port, PortVerdict, ProbePortDeps, RealProbeDeps, PROBE_ROUTE};
    let deps = RealProbeDeps { own_pid: std::process::id().into() };
    let outcome = probe_port(port, &deps).await;
    if !matches!(outcome, PortVerdict::Stranger { .. }) {
        return outcome;
    }
    for scheme in ["https", "http"] {
        if let Ok(Some(answer)) = deps.ask(&format!("{scheme}://127.0.0.1:{port}{PROBE_ROUTE}")).await {
            return if answer.body.contains(&format!("not ported: GET {PROBE_ROUTE}")) { PortVerdict::Ours } else { outcome };
        }
    }
    outcome
}

/// The listeners, with Bun's answer to a taken port: a confirmed stranger earns
/// an ephemeral one, another Topics or an unknown holder ends the start.
async fn bind(config: &mut Config) -> Result<listen::Listeners, Error> {
    use topics_server_mcp::squatter::PortVerdict;
    use topics_server_shared::ports::PortVerdict as Said;
    let error = match listen::bind(config).await {
        Ok(listeners) => return Ok(listeners),
        Err(error) => error,
    };
    let configured = config.port;
    if configured == 0 || error.downcast_ref::<listen::PortInUse>().is_none_or(|taken| taken.port != configured) {
        return Err(error);
    }
    let outcome = match who_answers(configured).await {
        PortVerdict::Stranger { pid, command } => {
            eprintln!(
                "[Daemon] port {configured} is held by a foreign process (pid {}, {}): moving to an ephemeral port",
                pid.map_or_else(|| "?".into(), |p| p.to_string()),
                command.unwrap_or_default()
            );
            config.port = 0;
            return listen::bind(config).await;
        }
        PortVerdict::Ours => Said::Nostro,
        PortVerdict::Silence => Said::Silenzio,
        PortVerdict::Unknown { why } => Said::Ignoto { perche: why },
    };
    eprintln!("[Daemon] {}", daemon_state::port_taken_message(configured, &outcome));
    std::process::exit(1);
}

pub async fn run(mut config: Config) -> Result<(), Error> {
    let mut watchdog = ServiceWatchdog::from_env();
    let started = Arc::new(AtomicBool::new(false));
    let stop = watch_signals(started.clone())?;
    solo::refuse_newer_checkout(&config.root)?;
    let home = dirs::topics_home().to_string_lossy().into_owned();
    take_lock(&home)?;
    apply_pending_primary_change(&config);

    let database = solo::open_database(&config)?;
    let phase = read_retired(&dirs::app_data_dir()).map(|fence| fence.phase);
    let fenced = phase.is_some_and(|p| p != RetiredPhase::SetAside);

    let listeners = bind(&mut config).await?;
    // As Bun does: the children started from here on read the port actually bound.
    std::env::set_var("PORT", listeners.port.to_string());

    let upstream = Upstream::none(solo::stand_in().await?)?;
    let info = solo::gate_info(&database);
    let ctx = slices::sole_context(&config, database, upstream.port, &upstream.secret, fenced);
    let solo_app = topics_server_app::App::build(ctx, config.root.clone(), listeners.port);
    let app = Arc::new(App {
        slices: None,
        proxy: proxy::Proxy::new(upstream.port, upstream.secret.clone()),
        assets: assets::Assets::new(config.public_dir.clone(), listeners.port),
        gate: Some(gate::Gate::from_info(&info).ok_or("the access gate cannot run, and nobody else would decide")?),
        solo: Some(solo_app.clone()),
        config,
    });
    solo_app.services.put(Arc::new(restart_soon(stop.clone())));
    let commit = boot_commit(&app.config.root);
    let control = daemon::Control::new(app.config.public_dir.clone(), home.clone(), commit, stop.clone(), solo_app.clone());
    let router = daemon::layer(slices::router(app.clone()), control);
    solo_app.start();
    let handle = solo_app.services.find::<Mutex<Option<Database>>>();
    // A server that handed the primary over: read-only now that the boot has run.
    if let Some(database) = handle.as_ref().and_then(|h| h.lock().unwrap_or_else(|p| p.into_inner()).as_mut().map(Database::apply_fenced_read_only)) {
        database.map_err(|e| format!("database fence: {e}"))?;
    }

    started.store(true, Ordering::SeqCst);
    let scheme = if app.config.tls.is_some() { "https" } else { "http" };
    let port = listeners.port;
    let doors = listen::accept_all(listeners, router);
    eprintln!("[front] listening on {scheme}://{}:{port} (without Bun)", app.config.host);
    println!("🚀 Topics App running at {scheme}://localhost:{port}");
    match daemon_state::write_state(&home, port) {
        Ok(state) => println!("[Daemon] state written → pid={} port={}", state.pid, state.port),
        Err(error) => {
            daemon_state::release_lock(&home);
            return Err(format!("state file: {error}").into());
        }
    }

    // Who really answers on our port: a more specific IPv4 bind of another
    // program takes the connections without any bind failing. Said, never killed.
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(2)).await;
        if let Some(message) = topics_server_mcp::squatter::verdict_message(port, &who_answers(port).await) {
            eprintln!("{message}");
        }
    });

    watchdog.arm();
    let _ = stop.subscribe().wait_for(|asked| *asked).await;
    watchdog.disarm();
    shutdown(&solo_app, doors, &home).await;
    std::process::exit(0);
}

async fn shutdown(app: &topics_server_app::App, doors: Vec<tokio::task::JoinHandle<()>>, home: &str) {
    // Before anything closes: every client learns the outage is a restart.
    app.ctx.events.publish(json!({ "type": "server:restarting" }));
    // The frame leaves from its own task: give it a moment.
    tokio::time::sleep(Duration::from_millis(100)).await;
    for door in &doors {
        door.abort();
    }
    for door in doors {
        let _ = door.await;
    }
    if let Some(hooks) = app.services.find::<ShutdownHooks>() {
        hooks.run(STEP_LIMIT).await;
    }
    if let Some(handle) = app.services.find::<Mutex<Option<Database>>>() {
        let database = handle.lock().unwrap_or_else(|p| p.into_inner()).take();
        if let Some(database) = database {
            close(database);
        }
    }
    daemon_state::release_lock(home);
}

/// Every page in the main file and an empty log, then the handle goes.
fn close(database: Database) {
    let checkpoint = database.connection().query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get::<_, i64>(0));
    match checkpoint {
        Ok(0) => {}
        Ok(_) => eprintln!("[DB] checkpoint left work behind: the next start recovers it from the log"),
        Err(error) => eprintln!("[DB] checkpoint failed: {error}"),
    }
    if let Err(error) = database.close(&topics_server_db::SystemEnv) {
        eprintln!("[DB] close: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_marker_with_both_ids_makes_a_worktree_of_ours() {
        let dir = std::env::temp_dir().join(format!("boot-marker-{}", std::process::id()));
        let admin = dir.join("admin");
        std::fs::create_dir_all(&admin).unwrap();
        std::fs::write(dir.join(".git"), "gitdir: admin\n").unwrap();
        assert!(!has_owner_marker(&dir));
        std::fs::write(admin.join("topics-owner"), r#"{"worktreeId":"w"}"#).unwrap();
        assert!(!has_owner_marker(&dir));
        std::fs::write(admin.join("topics-owner"), r#"{"worktreeId":"w","projectId":"p"}"#).unwrap();
        assert!(has_owner_marker(&dir));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_instance_files_cross_from_one_crate_to_the_other_whole() {
        assert_eq!(Instance.entries().len(), topics_server_shared::server::instance_files::INSTANCE_ENTRIES.len());
    }

    /// In a process of its own: `prepare_environment` rewrites the environment.
    #[test]
    fn a_boot_drops_the_chat_mark_and_isolates_a_worktree_unless_told() {
        if std::env::var_os("BOOT_ENV_CHILD").is_some() {
            prepare_environment();
            println!("mark={:?} home={:?}", std::env::var_os("TOPICS_PROC_CALL"), std::env::var_os("TOPICS_HOME").is_some());
            return;
        }
        let dir = std::env::temp_dir().join(format!("boot-env-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("admin")).unwrap();
        std::fs::write(dir.join(".git"), "gitdir: admin\n").unwrap();
        std::fs::write(dir.join("admin/topics-owner"), r#"{"worktreeId":"w","projectId":"p"}"#).unwrap();
        let boot = |allow: &str| {
            let done = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["a_boot_drops_the_chat_mark_and_isolates_a_worktree_unless_told", "--nocapture"])
                .envs([("BOOT_ENV_CHILD", "1"), ("TOPICS_PROC_CALL", "chat-1"), ("TOPICS_ALLOW_WORKTREE_PROD", allow)])
                .env("TOPICS_FRONT_ROOT", &dir)
                .env_remove("TOPICS_HOME")
                .output()
                .unwrap();
            String::from_utf8_lossy(&done.stdout).into_owned()
        };
        let isolated = boot("");
        assert!(isolated.contains("mark=None home=true"), "{isolated}");
        let production = boot("1");
        assert!(production.contains("mark=None home=false"), "{production}");
        let _ = std::fs::remove_dir_all(dir);
    }
}
