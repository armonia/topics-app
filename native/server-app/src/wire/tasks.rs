//! `native/server-tasks` in the server without Bun: the card service on this
//! process's database, with its ports answered by the neighbours.

use topics_server_tasks::side::runs::ask_routing::RoutedAsks;
use std::cell::Cell;
use std::sync::Arc;

use axum::Router;
use serde_json::Value;
use tokio::runtime::Handle;
use topics_server_core::rusqlite::{self, Connection};
use topics_server_core::{Ctx, Db};
use topics_server_landing::records::DeliveryGenerations;
use topics_server_tasks::ports::Clock;
use topics_server_tasks::{Task, TaskError, TaskService};

use crate::App;

mod around;
mod cards;
mod claims;
mod close_asked;
mod comment;
mod evidence;
pub(crate) mod query;
pub(crate) mod reconciler;
mod review_signals;
pub(crate) mod review_waits;
mod runs;
mod status;
#[cfg(test)]
mod tests;
mod thread;
mod worktree;
mod write;

/// How many times a wait asks git again for a card that keeps moving.
const WAIT_ASKS: usize = 5;

thread_local! {
    /// Set while this thread holds the one writer for [`Board::write`].
    static WRITING: Cell<bool> = const { Cell::new(false) };
    /// SQLite in memory: random ids and date arithmetic without a dependency.
    static SCRATCH: Option<Connection> = Connection::open_in_memory().ok();
}

pub(crate) use close_asked::close_asked_session;
pub(crate) use thread::asks_only_approval;

/// The board as the rest of the wiring reaches it: `app.services.get::<Board>()`.
///
/// It implements every port of `server-tasks` (see the files in `tasks/`). A port
/// that receives a `Connection` must use it; a port without one must never call
/// [`Board::write`] (the writer is already held: deadlock): it reads through
/// [`Board::side`] and hands writes to [`Board::later`].
pub struct Board {
    pub app: Arc<App>,
    /// A second pool of readers for the ports that get no connection: they run
    /// inside a read or a write of the first one, and waiting for one of its four
    /// readers from there can deadlock. Nothing run here nests again.
    side: Db,
    /// How many times each card was delivered, for the claim note that waits on git.
    claims: Arc<DeliveryGenerations>,
    /// The runtime of the start: collectors and clocks call from bare threads.
    runtime: Option<Handle>,
}

impl Board {
    pub fn new(app: Arc<App>) -> Self {
        let path = app
            .ctx
            .db
            .read_blocking(|c| c.query_row("SELECT file FROM pragma_database_list WHERE name = 'main'", [], |r| r.get::<_, String>(0)))
            .ok()
            .filter(|p| !p.is_empty());
        Self { app, side: Db::new(path.map(Into::into), Vec::new()), claims: Arc::default(), runtime: Handle::try_current().ok() }
    }

    /// One read. Blocks: call it off the async threads.
    pub fn read<T>(&self, f: impl FnOnce(&TaskService) -> topics_server_tasks::Result<T>) -> Result<T, TaskError> {
        self.app
            .ctx
            .db
            .read_blocking(|c: &Connection| Ok(f(&TaskService::new(c, self))))
            .unwrap_or_else(|e| Err(TaskError::new("database", e.to_string())))
    }

    /// The runtime of this thread, else the one of the start.
    pub(crate) fn runtime(&self) -> Option<Handle> {
        Handle::try_current().ok().or_else(|| self.runtime.clone())
    }

    /// One write, on the one writer. Blocks: call it off the async threads.
    pub fn write<T: Send + 'static>(
        self: &Arc<Self>,
        f: impl FnOnce(&TaskService) -> topics_server_tasks::Result<T> + Send + 'static,
    ) -> Result<T, TaskError> {
        let board = self.clone();
        let db = self.app.ctx.db.clone();
        let runtime = self.runtime().ok_or_else(|| TaskError::new("database", "no tokio runtime to write on"))?;
        runtime
            .block_on(db.write(move |c| {
                let _held = Writing::mark();
                Ok(f(&TaskService::new(c, &*board)))
            }))
            .unwrap_or_else(|e| Err(TaskError::new("database", e.to_string())))
    }

    /// Puts a card to wait. Git says which branch it leaves behind before the write, which
    /// would keep every other one waiting. Blocks: call it off the async threads.
    pub fn defer_for_wait(self: &Arc<Self>, args: &Value) -> Result<Task, TaskError> {
        let id = args["taskId"].as_str().unwrap_or_default();
        let mut seat = self.read(|svc| svc.wait_seat(id))?;
        for _ in 0..WAIT_ASKS {
            let asked = seat.ask_branch(&**self);
            let args = args.clone();
            match self.write(move |svc| svc.defer_for_wait(&args, &asked))? {
                Ok(task) => return Ok(task),
                // Another chat: that branch is no longer the card's.
                Err(moved) => seat = moved,
            }
        }
        Err(TaskError::new("card_moved", format!("task {id} kept changing while it was put to wait")))
    }

    /// A read for a port that got no connection. It sees what is committed.
    pub(crate) fn side<T>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Option<T> {
        self.side.read_blocking(f).map_err(|e| eprintln!("[tasks] read: {e}")).ok()
    }

    /// A write from a port that got no connection: it waits for the writer on a
    /// thread of its own, so it lands after whatever write is running now.
    pub(crate) fn later(&self, what: &'static str, f: impl FnOnce(&Connection) + Send + 'static) {
        let db = self.app.ctx.db.clone();
        let Some(runtime) = self.runtime() else {
            eprintln!("[tasks] {what}: no runtime to write on");
            return;
        };
        std::thread::spawn(move || {
            let done = runtime.block_on(db.write(move |c| {
                let _held = Writing::mark();
                f(c);
                Ok(())
            }));
            if let Err(error) = done {
                eprintln!("[tasks] {what}: {error}");
            }
        });
    }

    /// Whether this thread is inside [`Board::write`], where no port may write.
    pub(crate) fn writing() -> bool {
        WRITING.with(Cell::get)
    }
}

struct Writing(bool);

impl Writing {
    fn mark() -> Self {
        Writing(WRITING.with(|w| w.replace(true)))
    }
}

impl Drop for Writing {
    fn drop(&mut self) {
        let before = self.0;
        WRITING.with(|w| w.set(before));
    }
}

/// Epoch milliseconds of a date string, as SQLite reads it.
pub(crate) fn date_ms(text: &str) -> Option<f64> {
    SCRATCH.with(|c| {
        c.as_ref()?.query_row("SELECT (julianday(?) - 2440587.5) * 86400000.0", [text], |r| r.get::<_, Option<f64>>(0)).ok().flatten()
    })
}

impl Clock for Board {
    /// `crypto.randomUUID()`: a version 4 id on SQLite's generator.
    fn uuid(&self) -> String {
        let mut b = SCRATCH
            .with(|c| c.as_ref()?.query_row("SELECT randomblob(16)", [], |r| r.get::<_, [u8; 16]>(0)).ok())
            // SQLite in memory does not fail short of no memory at all.
            .expect("random bytes for an id");
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
        format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
    }
}

pub fn install(app: &Arc<App>) {
    app.services.put(Arc::new(Board::new(app.clone())));
    // One registry per server: the questions of agents now in a card's thread.
    app.services.put(Arc::new(RoutedAsks::default()));
}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

/// The boot passes Bun runs over cards on every start (neither the E2E bench nor
/// quiet mode turns them off). The dispatcher's, the landing and review sweeps
/// and the scheduled wake belong to their areas.
pub fn start(app: &Arc<App>) {
    reconciler::start(app);
    use topics_server_tasks::side::runs::tab_teardown::{sweep_archived_task_browser_state, Live};
    let board = app.services.get::<Board>();
    // `boot/browser.ts`: tabs left behind by archived cards. No client is
    // connected yet, so nothing is broadcast or destroyed.
    let pass = board.detached();
    board.later("boot sweep of archived card tabs", move |db| match sweep_archived_task_browser_state(db, &pass, Live::No) {
        Ok(swept) if !swept.keys_deleted.is_empty() => println!(
            "[Startup] archived card tabs: {} ui_state key(s) removed ({} bytes, {} cards)",
            swept.keys_deleted.len(),
            swept.bytes_freed,
            swept.task_ids.len()
        ),
        Ok(_) => {}
        Err(error) => eprintln!("[Startup] archived card tabs sweep failed: {error}"),
    });
    // `boot/dispatch-prep.ts`: delivery notes a stopped process did not write.
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        eprintln!("[tasks] no runtime at start: delivery notes not rechecked");
        return;
    };
    runtime.spawn_blocking(move || {
        let since = topics_server_core::js::iso_time(topics_server_core::js::now_ms() - 10 * 60_000);
        if let Err(error) = board.write(move |svc| svc.recheck_recent_deliveries(&since)) {
            eprintln!("[tasks] delivery notes not rechecked at boot: {error}");
        }
    });
}
