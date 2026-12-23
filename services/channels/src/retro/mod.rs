//! A retrospective for every finished job of a chat. It runs on a fork of the Topics chat: the original is only read, the
//! copy stays visible as a normal chat, and nothing can leave from it (`quiet.rs`). Off by default, all in `config.rs`.
//!
//! A thread is one job. The lines written outside a thread are divided into jobs once a day by a model (`split.rs`). `due.rs` says which
//! jobs are ready, `run.rs` does one retrospective at a time. The messages of guests (`guests`) go the same way on their own,
//! never with the others: their turns run outside Topics, so there is no chat to copy (`guest.rs`).
pub mod config;
pub mod diary;
pub mod due;
mod guest;
pub mod run;
pub mod split;

use crate::store::Db;
pub use config::Config;
use rusqlite::Connection;
use std::path::PathBuf;
use std::sync::atomic::AtomicI64;
use std::sync::{Arc, MutexGuard};

pub(crate) fn init(c: &Connection) -> rusqlite::Result<()> {
    diary::init(c)?;
    c.execute_batch(
        // touched_t: the last line that makes the job worth a (new) look. covered_t: the last line a retrospective has seen.
        "CREATE TABLE IF NOT EXISTS retro_jobs (
           id INTEGER PRIMARY KEY AUTOINCREMENT, conv TEXT NOT NULL, channel TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT,
           title TEXT NOT NULL, state TEXT NOT NULL, point TEXT NOT NULL DEFAULT '', corrections TEXT NOT NULL DEFAULT '[]',
           first_t INTEGER NOT NULL, last_t INTEGER NOT NULL, touched_t INTEGER NOT NULL, covered_t INTEGER NOT NULL DEFAULT 0,
           last_run INTEGER, hold_until INTEGER NOT NULL DEFAULT 0);
         CREATE INDEX IF NOT EXISTS retro_jobs_conv ON retro_jobs(conv) WHERE thread IS NULL;
         CREATE TABLE IF NOT EXISTS retro_job_turns (job INTEGER NOT NULL, turn_id INTEGER NOT NULL, PRIMARY KEY (job, turn_id));
         CREATE TABLE IF NOT EXISTS retro_splits (
           id INTEGER PRIMARY KEY AUTOINCREMENT, conv TEXT NOT NULL, from_t INTEGER NOT NULL, until_t INTEGER NOT NULL,
           topic TEXT, session_key TEXT, retried INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0, why TEXT,
           state TEXT NOT NULL DEFAULT 'open');
         -- one row per retrospective, kept: session_key is what the consumption is measured on
         CREATE TABLE IF NOT EXISTS retro_runs (
           id INTEGER PRIMARY KEY AUTOINCREMENT, conv TEXT NOT NULL, thread TEXT, parent_topic TEXT NOT NULL, name TEXT NOT NULL,
           jobs TEXT NOT NULL, state TEXT NOT NULL, topic TEXT, session_key TEXT, tries INTEGER NOT NULL DEFAULT 0,
           failures INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, ended INTEGER,
           outcome TEXT, kept_open INTEGER NOT NULL DEFAULT 0);",
    )?;
    // walled: messages of guests. A thread where guests and others both write is two jobs
    for table in ["job_diary", "retro_jobs", "retro_splits", "retro_runs"] {
        add_column(c, table, "walled", "INTEGER NOT NULL DEFAULT 0")?;
    }
    // the instant the copy starts from, when the beginning did not fit the model
    add_column(c, "retro_runs", "history_from", "TEXT")?;
    c.execute_batch(
        "DROP INDEX IF EXISTS retro_jobs_thread;
         CREATE UNIQUE INDEX IF NOT EXISTS retro_jobs_place ON retro_jobs(channel, chat, thread, walled) WHERE thread IS NOT NULL;",
    )
}

/// Another process may add the column at the same moment, so what counts is that it is there afterwards.
fn add_column(c: &Connection, table: &str, name: &str, kind: &str) -> rusqlite::Result<()> {
    let there = || c.query_row("SELECT EXISTS (SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)", [table, name], |r| r.get::<_, bool>(0));
    if there()? {
        return Ok(());
    }
    let added = c.execute(&format!("ALTER TABLE {table} ADD COLUMN {name} {kind}"), []);
    if there()? { Ok(()) } else { added.map(|_| ()) }
}

pub struct Retro {
    home: PathBuf,
    db: Db,
    cfg: Arc<Config>,
    /// After a failure of the model, no new question about a day before this time.
    split_wait: AtomicI64,
    /// Held for a whole round, the turn of the copy included.
    busy: tokio::sync::Mutex<()>,
}

/// How often the service looks for something to do.
pub const EVERY: std::time::Duration = std::time::Duration::from_secs(30);

impl Retro {
    pub fn new(home: PathBuf, db: Db, cfg: Arc<Config>) -> Self {
        Retro { home, db, cfg, split_wait: AtomicI64::new(0), busy: Default::default() }
    }

    fn c(&self) -> MutexGuard<'_, Connection> {
        self.db.lock().unwrap()
    }
}

/// How long jobs, divided days and outcomes stay: a job that comes back finds its previous retrospective.
const KEEP_JOBS_MS: i64 = 30 * 86_400_000;

/// Runs with the feature off too: switching it off must not keep the lines forever. The runs stay, without their text.
pub fn prune(db: &Db, keep_days: u32, now: i64) -> usize {
    let lines = now - i64::from(keep_days) * 86_400_000;
    let jobs = now - KEEP_JOBS_MS.max(i64::from(keep_days) * 86_400_000);
    let c = db.lock().unwrap();
    [
        ("DELETE FROM job_diary WHERE t < ?1", lines),
        ("DELETE FROM retro_jobs WHERE last_t < ?1", jobs),
        ("DELETE FROM retro_splits WHERE until_t < ?1 AND state <> 'open'", jobs),
        ("UPDATE retro_runs SET outcome = NULL WHERE ended < ?1 AND outcome IS NOT NULL", jobs),
    ]
    .iter()
    .map(|(q, t)| c.execute(q, [t]).unwrap_or(0))
    .sum::<usize>()
        + c.execute("DELETE FROM retro_job_turns WHERE job NOT IN (SELECT id FROM retro_jobs)", []).unwrap_or(0)
}

/// Topics is not there (a restart, an update): nothing went wrong with the request, the next round asks again.
fn unreachable(why: &str) -> bool {
    why.starts_with("Topics non risponde")
}

/// Runs a blocking call to Topics away from the runtime.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// The first instant of the local day of `now`.
fn day_start(now: i64) -> i64 {
    use crate::fuso::Zone;
    let at = chrono::DateTime::from_timestamp_millis(now).unwrap_or_default();
    let day = Zone::Device.date(at);
    // a midnight skipped by a clock change: the first hour that exists
    (0..3).find_map(|h| Zone::Device.from_wall(day.and_hms_opt(h, 0, 0)?)).map_or(now, |t| t.timestamp_millis())
}
