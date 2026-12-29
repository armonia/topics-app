//! `lib/db-incremental-vacuum.ts` and `lib/db-slow-log.ts`.

use std::collections::HashMap;
use std::time::Duration;

use serde::Serialize;
use topics_server_core::rusqlite::{self, Connection};

use super::util::{js_round, to_fixed2};

pub const VACUUM_EVERY: Duration = Duration::from_secs(10 * 60);
pub const VACUUM_STEP_PAGES: i64 = 512;
pub const VACUUM_MAX_PAGES: i64 = 16_384;
/// load1 per core above which a round is skipped.
pub const VACUUM_MAX_LOAD: f64 = 1.0;
pub const VACUUM_SLOW_STEP_MS: f64 = 50.0;
const AUTO_VACUUM_INCREMENTAL: i64 = 2;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum VacuumOutcome {
    Skipped { reason: String },
    #[serde(rename_all = "camelCase")]
    Vacuumed { pages: i64, remaining: i64, stopped_by: Option<String> },
}

pub struct VacuumLimits {
    pub step_pages: i64,
    pub max_pages: i64,
    pub max_load: f64,
    pub slow_step_ms: f64,
}

impl Default for VacuumLimits {
    fn default() -> Self {
        Self { step_pages: VACUUM_STEP_PAGES, max_pages: VACUUM_MAX_PAGES, max_load: VACUUM_MAX_LOAD, slow_step_ms: VACUUM_SLOW_STEP_MS }
    }
}

/// load1 divided by the cores.
pub fn load_per_core() -> f64 {
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
    load1() / cores as f64
}

/// `os.loadavg()[0]`; 0 where the system has none.
pub fn load1() -> f64 {
    #[cfg(unix)]
    {
        let mut load = [0f64; 1];
        // SAFETY: the array holds the one element asked for.
        if unsafe { libc::getloadavg(load.as_mut_ptr(), 1) } == 1 {
            return load[0];
        }
    }
    0.0
}

fn pragma(db: &Connection, name: &str) -> rusqlite::Result<i64> {
    db.query_row(&format!("PRAGMA {name}"), [], |r| r.get(0))
}

/// What a round asks of the database, one thing at a time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VacuumStep {
    /// The `auto_vacuum` of the file.
    Mode,
    /// How many pages are free.
    Free,
    /// Gives back up to this many pages; answers how many are still free.
    Release(i64),
}

/// `Release` needs a connection allowed to write; no table is touched.
pub fn vacuum_step(db: &Connection, step: VacuumStep) -> rusqlite::Result<i64> {
    let pages = match step {
        VacuumStep::Mode => return pragma(db, "auto_vacuum"),
        VacuumStep::Free => return pragma(db, "freelist_count"),
        VacuumStep::Release(pages) => pages,
    };
    // Every row of the pragma is one page: it must be stepped to the end.
    let mut statement = db.prepare(&format!("PRAGMA incremental_vacuum({pages})"))?;
    let mut rows = statement.query([])?;
    while rows.next()?.is_some() {}
    drop(rows);
    drop(statement);
    pragma(db, "freelist_count")
}

/// One round: free pages go back to the disk in steps, while nobody works.
///
/// `ask` runs one step and lets the database go before it returns: whoever `busy`
/// asks may be waiting to write, and would never answer.
pub fn run_incremental_vacuum<E>(
    mut ask: impl FnMut(VacuumStep) -> Result<i64, E>,
    limits: &VacuumLimits,
    load: f64,
    mut busy: impl FnMut() -> Option<String>,
    clock: impl Fn() -> f64,
    log: impl Fn(&str),
) -> Result<VacuumOutcome, E> {
    if load > limits.max_load {
        return Ok(VacuumOutcome::Skipped { reason: format!("load {} per core > {}", to_fixed2(load), topics_server_core::js::number(limits.max_load)) });
    }
    let mode = ask(VacuumStep::Mode)?;
    if mode != AUTO_VACUUM_INCREMENTAL {
        return Ok(VacuumOutcome::Skipped { reason: format!("auto_vacuum is {mode}, not INCREMENTAL") });
    }
    let mut free = ask(VacuumStep::Free)?;
    if free == 0 {
        return Ok(VacuumOutcome::Skipped { reason: "no free pages".into() });
    }
    let (mut released, mut stopped_by) = (0, None);
    while free > 0 && released < limits.max_pages {
        if let Some(holder) = busy() {
            stopped_by = Some(holder);
            break;
        }
        let started = clock();
        let after = ask(VacuumStep::Release(limits.step_pages.min(limits.max_pages - released)))?;
        let step_ms = clock() - started;
        if after >= free {
            break;
        }
        released += free - after;
        free = after;
        if step_ms > limits.slow_step_ms {
            stopped_by = Some(format!("slow step {} ms", js_round(step_ms)));
            break;
        }
        std::thread::yield_now();
    }
    if released == 0 {
        if let Some(reason) = stopped_by {
            return Ok(VacuumOutcome::Skipped { reason });
        }
    }
    if released > 0 {
        let stopped = stopped_by.as_ref().map_or(String::new(), |s| format!(" (stopped: {s})"));
        log(&format!("[incremental-vacuum] released {released} pages, {free} still free{stopped}"));
    }
    Ok(VacuumOutcome::Vacuumed { pages: released, remaining: free, stopped_by })
}

pub const SLOW_SQL_MS: f64 = 250.0;
const REPEAT_MS: f64 = 60_000.0;
const SQL_CHARS: usize = 200;

/// One line per slow statement per minute. The wiring calls [`SlowSql::observe`]
/// around each statement it runs.
pub struct SlowSql {
    threshold_ms: f64,
    last: HashMap<String, (f64, u64)>,
}

impl SlowSql {
    pub fn new(threshold_ms: f64) -> Self {
        Self { threshold_ms, last: HashMap::new() }
    }

    /// `end` is the clock when the statement returned, `rows` for an `all`.
    pub fn observe(&mut self, sql: &str, method: &str, ms: f64, rows: Option<usize>, end: f64) -> Option<String> {
        if ms < self.threshold_ms {
            return None;
        }
        let seen = self.last.get_mut(sql);
        let mut skipped = 0;
        if let Some(seen) = seen {
            if end - seen.0 < REPEAT_MS {
                seen.1 += 1;
                return None;
            }
            skipped = seen.1;
        }
        self.last.insert(sql.to_owned(), (end, 0));
        let rows = rows.map_or(String::new(), |n| format!(" rows={n}"));
        let skipped = if skipped > 0 { format!(" (+{skipped} slow in the last minute)") } else { String::new() };
        let spaced = sql.split(|c: char| c.is_whitespace() || c == '\u{feff}').filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
        let cut: Vec<u16> = spaced.encode_utf16().take(SQL_CHARS).collect();
        Some(format!("[DB-SLOW] {}ms {method}{rows}{skipped} {}", js_round(ms), String::from_utf16_lossy(&cut)))
    }
}
