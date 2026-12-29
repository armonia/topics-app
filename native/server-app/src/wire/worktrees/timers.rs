//! The timed roads of the cleanup, armed as Bun arms them
//! (`server/boot/delivery-audit.ts`, `dispatch-prep.ts`): the collector after the
//! boot and then on its period, the reaper of finished sessions, and a cap pass
//! after a create. The native chats have their own timer (`chat/sweeps.rs`).
//! A quiet copy shares the folders with the real server: it arms none of them.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use topics_server_core::rusqlite::params;
use topics_server_core::{js, Db};
use topics_server_shared::server::boot_timer_delay::boot_timer_delay;
use topics_server_worktrees::api::{self as wt, GcRunner, Repeating, WorktreeManager};
use topics_server_worktrees::cleanup::disk::process_env;
use topics_server_worktrees::cleanup::{GC_BOOT_DELAY, GC_INTERVAL};
use topics_server_worktrees::ports::SessionPorts;

use super::gate::cleanup_gate;
use super::host::{Checkouts, Neighbours};
use crate::App;

const REAP_FIRST_AFTER: Duration = Duration::from_secs(10 * 60);

/// In the registry once the cleanup is armed: the timers live as long as it does,
/// and a create runs its cap pass only then.
pub struct Armed {
    pub(super) _timers: Vec<Repeating>,
}

fn first(delay: Duration) -> Duration {
    Duration::from_millis(boot_timer_delay(delay.as_millis() as f64, &topics_server_shared::api::process_env()) as u64)
}

/// `dir`: the cleanup's report folder. Call on a thread of the runtime.
pub fn arm(app: &Arc<App>, quiet: bool, dir: &Path) {
    if quiet {
        return;
    }
    // The nightly command runs in another environment: a `list` written only in this one must hold it too.
    if let Err(error) = wt::record_server_env_mode(dir, &process_env) {
        eprintln!("[worktree-gc] the server's mode could not be written for the nightly command: {error}");
    }
    let mut timers = Vec::new();
    let mut every = |first_after: Duration, period: Duration, round: Box<dyn Fn() + Send>| match Repeating::start(first_after, period, round) {
        Ok(timer) => timers.push(timer),
        Err(error) => eprintln!("[worktree-gc] a cleanup timer could not start: {error}"),
    };
    if let Some(runner) = app.services.find::<GcRunner>() {
        let db = app.ctx.db.clone();
        let report_dir = dir.to_path_buf();
        let closer = app.services.find::<wt::CardCloser>();
        every(first(GC_BOOT_DELAY), GC_INTERVAL, Box::new(move || {
            runner.run_worktree_gc();
            empty_topics_trash(&db, &report_dir);
            // The evidence of cards closed and chats archived while the server was down.
            if let Some(closer) = &closer {
                closer.close_leftovers();
            }
        }));
    }
    let neighbours = Neighbours::new(app);
    every(first(REAP_FIRST_AFTER), wt::SESSION_REAP_INTERVAL, Box::new(move || reap_round(&neighbours)));
    app.services.put(Arc::new(Armed { _timers: timers }));
}

/// Deletes for good what has been in Topics' own Trash long enough
/// (`server/services/topics-trash.ts`). `list` does not stop it, like the ends of
/// a card that fill it; the switch-off file does.
fn empty_topics_trash(db: &Db, report_dir: &Path) {
    if wt::idle_sweep_off_reason(&process_env, report_dir).is_some() {
        return;
    }
    let dir = wt::topics_trash_dir(&process_env);
    let floor_gb = disk_floor_gb(db);
    wt::expire_topics_trash(&wt::ExpireDeps { dir: dir.clone(), now_ms: js::now_ms(), floor_gb, free_gb: &|| wt::free_gb_of(&dir) });
}

/// `resolveWorktreeDiskFloorGb`: the range and default of `worktree-settings.ts`.
fn disk_floor_gb(db: &Db) -> f64 {
    let saved = db.read_blocking(|c| c.query_row("SELECT worktree_disk_floor_gb FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<f64>>(0)));
    saved.ok().flatten().filter(|v| v.is_finite()).map_or(12.0, |v| v.clamp(1.0, 500.0))
}

/// One round over the finished sessions, through the gate of its road.
fn reap_round(neighbours: &Arc<Neighbours>) {
    let ports = Checkouts(neighbours.clone());
    let gate = cleanup_gate(&neighbours.db, wt::CleanupRoad::SessionEnd);
    let host = Sessions { neighbours: neighbours.clone(), gate: &gate, removing: Mutex::default() };
    wt::SessionReap {
        db: &neighbours.db,
        ports: &ports,
        host: &host,
        roots: vec![neighbours.root().to_string_lossy().into_owned()],
        now_ms: None,
        env: &process_env,
        switch_dir: None,
        open_paths: &wt::machine_open_paths,
        stop_inside: &wt::stop_with_grace,
        gate: Some(&gate),
    }
    .round();
}

struct Sessions<'a> {
    neighbours: Arc<Neighbours>,
    gate: &'a wt::CleanupGate,
    /// Checkouts being taken away with their ref kept, by row.
    removing: Mutex<HashMap<String, wt::ArchivedRemoval>>,
}

impl SessionPorts for Sessions<'_> {
    fn list_only(&self) -> bool {
        self.gate.list_only()
    }
    fn chat_active(&self, session_key: &str) -> bool {
        self.neighbours.chat_active(session_key)
    }
    fn begin_removal(&self, row_id: &str, checkout_ref: &str) -> Result<(), String> {
        let manager = self.neighbours.find::<WorktreeManager>().ok_or("not wired: server-worktrees::WorktreeManager")?;
        let removal = manager.begin_archived_removal(row_id, checkout_ref).map_err(|e| e.to_string())?;
        self.removing.lock().unwrap_or_else(|p| p.into_inner()).insert(row_id.to_owned(), removal);
        Ok(())
    }
    fn finish_removal(&self, row_id: &str, removed: bool) {
        let removal = self.removing.lock().unwrap_or_else(|p| p.into_inner()).remove(row_id);
        if let Some(Err(error)) = removal.map(|r| r.finish(removed)) {
            eprintln!("[worktree-reap] the archived ref of {row_id} could not be cleared: {error}");
        }
    }
    fn forget_row(&self, row_id: &str) {
        let id = row_id.to_owned();
        // The collector clears a ghost row if this fails.
        let _ = self.neighbours.block_on(self.neighbours.db.write(move |c| c.execute("DELETE FROM worktrees WHERE id = ?", params![id])));
    }
    fn log(&self, message: &str) {
        println!("{message}");
    }
}

/// `afterCreate`: a cap pass for the project, off the caller's thread. Nothing
/// where the cleanup is not armed.
pub fn after_create(app: &App, project_id: &str) {
    let (Some(_), Some(runner)) = (app.services.find::<Armed>(), app.services.find::<GcRunner>()) else { return };
    let project = project_id.to_owned();
    std::thread::spawn(move || {
        runner.enforce_cap(Some(&project));
    });
}
