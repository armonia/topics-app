//! The timed roads of the cleanup, armed as Bun arms them
//! (`server/boot/delivery-audit.ts`, `dispatch-prep.ts`): the collector after the
//! boot and then on its period, the reaper of finished sessions, and a cap pass
//! after a create. The native chats have their own timer (`chat/sweeps.rs`).
//! A quiet copy shares the folders with the real server: it arms none of them.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use topics_server_core::rusqlite::params;
use topics_server_shared::server::boot_timer_delay::boot_timer_delay;
use topics_server_worktrees::api::{self as wt, GcRunner, Repeating, WorktreeManager};
use topics_server_worktrees::cleanup::disk::process_env;
use topics_server_worktrees::cleanup::{GC_BOOT_DELAY, GC_INTERVAL};
use topics_server_worktrees::ports::SessionPorts;

use super::gate::{cleanup_gate, empty_own_trash};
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

/// The same round, never beside another heavy one: the clocks of the collector, of the reaper
/// and of the landing audit meet every half an hour.
fn taking_turns(round: Box<dyn Fn() + Send>) -> Box<dyn Fn() + Send> {
    Box::new(move || {
        // A panic would end the thread of this timer, and its rounds until the next start.
        let round = || std::panic::catch_unwind(std::panic::AssertUnwindSafe(&round));
        if topics_server_core::background::in_turns(round).is_err() {
            eprintln!("[worktree-gc] a round of the cleanup fell, the next one runs at its time");
        }
    })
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
    let mut every = |first_after: Duration, period: Duration, round: Box<dyn Fn() + Send>| match Repeating::start(first_after, period, taking_turns(round)) {
        Ok(timer) => timers.push(timer),
        Err(error) => eprintln!("[worktree-gc] a cleanup timer could not start: {error}"),
    };
    if let Some(runner) = app.services.find::<GcRunner>() {
        let (closer, db, reports) = (app.services.find::<wt::CardCloser>(), app.ctx.db.clone(), dir.to_path_buf());
        let clock = app.services.get::<wt::OwnTrashClock>();
        every(first(GC_BOOT_DELAY), GC_INTERVAL, Box::new(move || {
            runner.run_worktree_gc();
            // The evidence of cards closed and chats archived while the server was down.
            if let Some(closer) = &closer {
                closer.close_leftovers();
            }
            // `list` does not stop this, like the ends of a card that fill it; the switch-off file does.
            if wt::idle_sweep_off_reason(&process_env, &reports).is_none() {
                empty_own_trash(&db, &wt::own_trash_dir(&process_env), &clock);
            }
        }));
    }
    let neighbours = Neighbours::new(app);
    sweep_left_scratch(&neighbours, neighbours.root());
    every(first(REAP_FIRST_AFTER), wt::SESSION_REAP_INTERVAL, Box::new(move || reap_round(&neighbours)));
    app.services.put(Arc::new(Armed { _timers: timers }));
}

/// The throwaway checkouts (land, realign, integration, node proofs) an earlier
/// process was cut in the middle of: nothing of this one holds them yet, and
/// nothing else would ever remove them.
fn sweep_left_scratch(neighbours: &Arc<Neighbours>, root: PathBuf) -> Option<std::thread::JoinHandle<()>> {
    let ports = Checkouts(neighbours.clone());
    let sweep = move || match wt::sweep_scratch(&ports, &root, &wt::SWEPT_AT_BOOT) {
        Ok(gone) if !gone.is_empty() => println!("[scratch] {} checkout(s) left by the process before, removed", gone.len()),
        Ok(_) => {}
        Err(error) => eprintln!("[scratch] boot sweep failed: {error}"),
    };
    std::thread::Builder::new().name("scratch-sweep".into()).spawn(sweep).map_err(|e| eprintln!("[scratch] boot sweep not started: {e}")).ok()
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

#[cfg(test)]
mod tests {
    use topics_server_core::Ctx;

    use super::*;

    /// @covers PERF-ROUNDS-01
    #[test]
    fn a_round_of_the_cleanup_waits_for_the_heavy_one_before_it() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let ran: Arc<AtomicBool> = Arc::default();
        let (told, other) = (ran.clone(), topics_server_core::background::turn());
        let round = taking_turns(Box::new(move || told.store(true, Ordering::SeqCst)));
        let running = std::thread::spawn(round);
        std::thread::sleep(Duration::from_millis(60));
        assert!(!ran.load(Ordering::SeqCst), "two heavy rounds together");
        drop(other);
        running.join().expect("the round");
        assert!(ran.load(Ordering::SeqCst));
    }

    /// @covers PERF-ROUNDS-01
    #[test]
    fn a_round_that_falls_leaves_its_timer_and_the_line() {
        let round = taking_turns(Box::new(|| panic!("the round falls")));
        round();
        round();
        drop(topics_server_core::background::turn());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_checkout_left_by_the_process_before_is_swept() {
        let dir = std::env::temp_dir().join(format!("wire-scratch-{}", std::process::id()));
        let data = dir.join("data");
        let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
        drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
        let bun = topics_server_core::Bun::new(1, "test");
        let file = topics_server_db::database_file_path(&data, false);
        let ctx = Ctx {
            db: topics_server_core::Db::new(Some(file), [topics_server_core::SOLE_WRITER.to_string()]),
            home: dir.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        let app = App::build(ctx, dir.clone(), 1);
        // A root of the test's own: never the machine's worktrees.
        let root = dir.join("worktrees");
        let left = root.join("_scratch/land/cut-by-a-restart");
        std::fs::create_dir_all(&left).unwrap();
        sweep_left_scratch(&Neighbours::new(&app), root.clone()).expect("the sweep starts").join().unwrap();
        assert!(!left.exists());
        let _ = std::fs::remove_dir_all(dir);
    }
}
