//! The `processes` half of `native/server-fleet`: `run_command`, `run_script`,
//! the registry behind the Processes panel, its watchers and its reapers
//! (`routes/processes*.ts` of Bun).

mod git_ceiling;
mod host;
mod loops;
mod password;
#[cfg(unix)]
mod mac_service;
mod machine_readout;
pub(crate) use machine_readout::Readouts;
pub(crate) mod refusal;
mod routes;
mod wake;
mod terminals;

use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use axum::Router;
use topics_server_core::{dirs, Ctx, Db};
use topics_server_fleet::api::commands::{Commands, ScriptProcess};
#[cfg(unix)]
use topics_server_fleet::api::processes::reap_bounded_groups;
use topics_server_providers::openai::ports::{CommandWork, ProbeFailed};
use topics_server_shared::server::shutdown_hooks::ShutdownHooks;
use topics_server_system_around::api::ListenAddress;
use topics_server_system_around::processes::command_work::{self, CommandRef, CommandRow};
use topics_server_system_around::processes::command_services::services_over;

use crate::App;
use host::WireHost;

/// What the routes and the loops of this half share.
struct Fleet {
    commands: Arc<Commands>,
    host: Arc<WireHost>,
    /// Somebody looks at the panel until this instant: the detector runs fast.
    interested_until: AtomicI64,
    detect_now: tokio::sync::Notify,
}

/// How long after its last request the panel still counts as open. It asks every 15 seconds:
/// with a window of as much, every request looked like the panel opening.
const VIEW_OPEN_MS: i64 = 40_000;

impl Fleet {
    /// The panel asked for ports at `now`. Opening it wakes the detector; while it stays open
    /// the detector keeps its own pace, which slows down as long as nothing changes.
    fn panel_asked(&self, now: i64) {
        if self.interested_until.swap(now + VIEW_OPEN_MS, Ordering::Relaxed) <= now {
            self.detect_now.notify_one();
        }
    }
}

/// The registry's own handle, for the routes this wiring builds.
struct Installed(Arc<Fleet>);

/// `commandServices`: every chat's servers, running or just ended, with the
/// addresses the port watcher found. `None` before this half is installed.
pub(crate) fn command_services(app: &App) -> Option<serde_json::Value> {
    let fleet = app.services.find::<Installed>()?.0.clone();
    let (running, recent) = fleet.commands.service_snapshot();
    let rows = |list: &[ScriptProcess]| list.iter().map(loops::service_row).collect::<Vec<_>>();
    let listen = |id: &str| host::guard(&fleet.host.listen).get(id).cloned();
    Some(serde_json::json!(services_over(&rows(&running), &rows(&recent), &listen, topics_server_core::js::now_ms())))
}

/// `commandBackgroundWork`: the registry's rows and the watcher's addresses, read
/// together. A command that serves a port is a server and is left out.
pub(crate) struct RunningCommands {
    rows: Vec<CommandRow>,
    listen: HashMap<String, Vec<ListenAddress>>,
}

pub(crate) fn running_commands(app: &App) -> Option<RunningCommands> {
    let fleet = app.services.find::<Installed>()?.0.clone();
    let (running, _) = fleet.commands.listed_rows(None);
    let rows = running
        .iter()
        .map(|row| {
            let service = loops::service_row(row);
            CommandRow {
                process_id: service.process_id,
                script_name: service.script_name,
                started_at: service.started_at,
                status: service.status,
                cmd: service.cmd.map(|c| CommandRef { session_key: c.session_key, wake: c.wake }),
            }
        })
        .collect();
    let listen = host::guard(&fleet.host.listen).clone();
    Some(RunningCommands { rows, listen })
}

impl CommandWork for RunningCommands {
    fn sessions(&self) -> Result<Vec<String>, ProbeFailed> {
        Ok(command_work::command_sessions(&self.rows, &|id| self.listen.get(id).cloned()))
    }

    fn tasks(&self, session_key: &str) -> Result<Vec<serde_json::Value>, ProbeFailed> {
        let tasks = command_work::command_tasks(&self.rows, &|id| self.listen.get(id).cloned(), session_key);
        tasks.iter().map(|t| serde_json::to_value(t).map_err(|_| ProbeFailed)).collect()
    }
}

#[cfg(all(test, unix))]
mod tests;

pub fn install(app: &Arc<App>) {
    topics_server_fleet::processes::spawn::set_spawn_env_hook(Box::new(git_ceiling::GitCeiling));
    let host = Arc::new(WireHost::new(app));
    let commands = Commands::new(host.clone(), dirs::state_dir(&app.root).join(".state"));
    // The neighbours ask the registry: wake state, live commands, card stops.
    app.services.put(commands.clone());
    let fleet = Arc::new(Fleet { commands, host, interested_until: AtomicI64::new(0), detect_now: tokio::sync::Notify::new() });
    app.services.put(Arc::new(Installed(fleet)));
    machine_readout::install(app);
}

/// `resolveShellNow`: the process of a shell the CLI just announced, on a fresh table.
pub(crate) fn resolve_shell(commands: Arc<Commands>, id: String) {
    let handle = tokio::runtime::Handle::current();
    handle.clone().spawn_blocking(move || commands.resolve_shell(&id, &host::Probes { handle }));
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let fleet = app.services.get::<Installed>().0.clone();
    // A connection of its own for the start of a command: the host reads the
    // database while the start holds one, and one pool would deadlock.
    let path = app.ctx.db.read_blocking(|db| Ok(db.path().map(std::path::PathBuf::from))).ok().flatten();
    let own = Db::new(path, []);
    routes::router(app, fleet, own).merge(machine_readout::router(app))
}

pub fn start(app: &Arc<App>) {
    let fleet = app.services.get::<Installed>().0.clone();
    let attach = fleet.clone();
    let db = app.ctx.db.clone();
    tokio::task::spawn_blocking(move || {
        attach.commands.attach_router();
        attach.commands.settle_loaded_runs();
        if let Err(error) = db.read_blocking(|c| {
            drop(attach.commands.reconcile_closed_command_processes(c));
            Ok(())
        }) {
            eprintln!("[processes] closed cards not reconciled: {error}");
        }
    });
    fleet.host.wakes.start();
    loops::start(app, fleet);
    close_groups_on_shutdown(app);
}

/// `reapBoundedGroups` on exit: the groups of bounded spawns do not outlive the
/// server, and a save of the registry still pending is written. A step of the
/// shutdown, not a signal handler of its own: one that exits the process would
/// cut short every other step.
fn close_groups_on_shutdown(app: &App) {
    let Some(hooks) = app.services.find::<ShutdownHooks>() else { return };
    let commands = app.services.get::<Commands>();
    hooks.register("command groups", move || async move {
        commands.flush_state();
        #[cfg(unix)]
        reap_bounded_groups(None);
    });
}
