//! `server/boot/chat-leftovers-wiring.ts`: the live half of the closing of what
//! a stopped chat left listening, every ten minutes.

use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::runtime::Handle;
use topics_server_chat::api::TurnLedger;
use topics_server_core::dirs;
use topics_server_core::js::now_ms;
use topics_server_tasks::side::cards::text::date_ms;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_fleet::api::commands::Commands;
use topics_server_metering::api::Fleet;
use topics_server_metering::machine::fleet::proc_cwd;
use topics_server_review::ports::preview::PreviewHost;
use topics_server_review::preview::api::preview_port_range;
use topics_server_system_around::processes::leftover_previews::{sweep, LeftoverRow, LeftoverState, LeftoverWorld, LEFTOVER_IDLE_MS};
use topics_server_system_around::processes::probes::capture_with_deadline;
use topics_server_system_around::processes::tcp_watch::{read_tcp_table, TcpTable};

use crate::wire::review::ReviewHost;
use crate::App;

const EVERY: Duration = Duration::from_secs(10 * 60);
const KILL_GRACE: Duration = Duration::from_secs(5);

struct World {
    app: Arc<App>,
    runtime: Handle,
}

impl LeftoverWorld for World {
    fn now(&self) -> i64 {
        now_ms()
    }

    fn chat_still(&self, session_key: &str) -> bool {
        let open = self.app.services.find::<Mutex<TurnLedger>>().is_none_or(|l| l.lock().unwrap_or_else(|p| p.into_inner()).is_open(session_key, &[]));
        if open {
            return false;
        }
        let key = session_key.to_string();
        let last: Option<String> = self
            .app
            .ctx
            .db
            .read_blocking(move |db| {
                let sql = "SELECT MAX(m.timestamp) FROM messages m JOIN topics t ON t.session_key = m.session_key WHERE t.session_key = ?";
                Ok(db.query_row(sql, [key], |r| r.get::<_, Option<String>>(0)).optional()?.flatten())
            })
            .ok()
            .flatten();
        last.and_then(|at| date_ms(&at)).is_some_and(|at| now_ms() - at >= LEFTOVER_IDLE_MS)
    }

    fn cwd_of(&self, pid: i64) -> Option<String> {
        proc_cwd(pid)
    }

    fn kill(&mut self, pid: i64) -> Result<(), String> {
        let pid = u32::try_from(pid).ok().filter(|p| *p > 1).ok_or("not a pid to close")?;
        self.runtime.block_on(topics_server_fleet::processes::tree::kill_process_tree(pid, KILL_GRACE, false));
        Ok(())
    }

    fn say(&mut self, session_key: &str, text: &str) {
        let key = session_key.to_string();
        let topic = self.app.ctx.db.read_blocking(move |db| Ok(db.query_row("SELECT id FROM topics WHERE session_key = ?", [key], |r| r.get::<_, String>(0)).optional()?));
        let (Ok(Some(topic)), Some(host)) = (topic, self.app.services.find::<ReviewHost>()) else { return };
        if let Err(error) = self.runtime.block_on(host.post_chat_message(&topic, text, &[])) {
            eprintln!("[leftover-previews] the chat was not told: {error}");
        }
    }

    fn log(&mut self, message: &str) {
        println!("[leftover-previews] {message}");
    }
}

/// The server, its parent, what the Processes panel runs and, on macOS, what
/// launchd runs as a service. `None`: not knowing which are services is not
/// knowing that none is, so nothing is closed.
fn protected_pids(app: &App) -> Option<HashSet<i64>> {
    let commands = app.services.find::<Commands>()?;
    let mut pids: HashSet<i64> = HashSet::from([i64::from(std::process::id())]);
    #[cfg(unix)]
    pids.insert(i64::from(std::os::unix::process::parent_id()));
    pids.extend(commands.list_session_owned_processes().into_iter().map(|(_, pid)| i64::from(pid)));
    pids.extend(commands.list_unowned_script_pids().into_iter().map(i64::from));
    if cfg!(target_os = "macos") {
        let listed = capture_with_deadline(&["/bin/launchctl", "list"], 5_000, &[]).filter(|c| c.exit_code == Some(0))?;
        pids.extend(listed.text.lines().filter_map(|l| l.split('\t').next()?.trim().parse::<i64>().ok()).filter(|p| *p > 0));
    }
    Some(pids)
}

/// The preview pool belongs to the preview manager, which closes its own.
fn without_own(mut table: TcpTable, self_pid: i64) -> TcpTable {
    let (low, high) = preview_port_range(std::env::var("TOPICS_PREVIEW_PORTS").ok().as_deref());
    table.listeners.retain(|(pid, port)| *pid != self_pid && (*port < low || *port > high));
    table
}

fn state_file(app: &App) -> PathBuf {
    dirs::state_dir(&app.root).join(".state").join("chat-leftover-previews.json")
}

/// One round. Blocking.
fn round(app: &Arc<App>, runtime: Handle) {
    let Some(fleet) = app.services.find::<Fleet>() else { return };
    fleet.usage();
    let detached: BTreeMap<String, Vec<i64>> = fleet.detached_pids();
    // Unreadable connections are not "nobody is connected".
    let (Some(table), Some(protected), Some(rows)) = (read_tcp_table(4_000), protected_pids(app), fleet.last_table()) else { return };
    let rows: Vec<LeftoverRow> =
        rows.rows.into_iter().map(|r| LeftoverRow { pid: r.pid, ppid: r.ppid, cpu_seconds: r.cpu_seconds, command: r.command }).collect();
    let self_pid = i64::from(std::process::id());
    let path = state_file(app);
    let previous: LeftoverState = std::fs::read(&path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default();
    let mut world = World { app: app.clone(), runtime };
    let (next, _) = sweep(&mut world, &detached, &rows, &without_own(table, self_pid), &protected, self_pid, &previous);
    let temporary = path.with_extension("json.tmp");
    let written = path
        .parent()
        .map_or(Ok(()), std::fs::create_dir_all)
        .and_then(|()| std::fs::write(&temporary, serde_json::to_vec(&next).unwrap_or_default()))
        .and_then(|()| std::fs::rename(&temporary, &path));
    if let Err(error) = written {
        eprintln!("[leftover-previews] state not written: {error}");
    }
}

pub(super) fn start(app: &Arc<App>) {
    let weak = Arc::downgrade(app);
    tokio::spawn(async move {
        let mut beat = tokio::time::interval(EVERY);
        beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        beat.tick().await;
        loop {
            beat.tick().await;
            let Some(app) = weak.upgrade() else { return };
            let runtime = Handle::current();
            if let Err(error) = tokio::task::spawn_blocking(move || round(&app, runtime)).await {
                eprintln!("[leftover-previews] sweep failed: {error}");
            }
        }
    });
}
