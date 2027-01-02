//! Slow SQL in the log (`scripts/lib/db/db-slow-log.ts`): every statement of every
//! connection of a [`Db`](crate::Db) is timed, and a slow one prints its text.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, PoisonError};

use rusqlite::trace::{TraceEvent, TraceEventCodes};
use rusqlite::Connection;

use crate::js;

pub const SLOW_SQL_MS: f64 = 250.0;
const REPEAT_MS: f64 = 60_000.0;
const SQL_CHARS: usize = 200;

/// One line per slow statement per minute.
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
        Some(format!("[DB-SLOW] {}ms {method}{rows}{skipped} {}", ms.round(), String::from_utf16_lossy(&cut)))
    }
}

/// One for the whole server: a statement slow on every reader is one line.
static SLOW: LazyLock<Mutex<SlowSql>> = LazyLock::new(|| Mutex::new(SlowSql::new(SLOW_SQL_MS)));

/// Times what runs on `db`. SQLite counts from the first step of a statement to
/// its end, so rows read slowly count too: the connection is theirs meanwhile.
/// The text is the one written in the code, without the values.
pub(crate) fn watch(db: &mut Connection, how: &'static str) -> rusqlite::Result<()> {
    watch_with(db, how, |line| eprintln!("{line}"))
}

fn watch_with(db: &mut Connection, how: &'static str, say: impl Fn(String) + Send + 'static) -> rusqlite::Result<()> {
    db.trace_v2(
        TraceEventCodes::SQLITE_TRACE_PROFILE,
        Some(move |event: TraceEvent<'_>| {
            let TraceEvent::Profile(statement, took) = event else { return };
            let ms = took.as_secs_f64() * 1000.0;
            if ms < SLOW_SQL_MS {
                return;
            }
            let line = SLOW.lock().unwrap_or_else(PoisonError::into_inner).observe(&statement.sql(), how, ms, None, js::now_ms() as f64);
            if let Some(line) = line {
                say(line);
            }
        }),
    )
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    use super::*;

    /// Counts up to a number that takes longer than the threshold on this machine.
    fn run_slowly(db: &Connection, sql: &str) {
        let mut rows = 200_000_i64;
        loop {
            let began = Instant::now();
            db.query_row(sql, [rows], |r| r.get::<_, i64>(0)).unwrap();
            if began.elapsed() > Duration::from_millis(SLOW_SQL_MS as u64 + 50) {
                return;
            }
            rows *= 2;
        }
    }

    /// @covers DBSLOW-01
    #[test]
    fn a_slow_statement_prints_its_text_once_and_a_fast_one_nothing() {
        let (told, lines) = mpsc::channel();
        let mut db = Connection::open_in_memory().unwrap();
        watch_with(&mut db, "read", move |line| told.send(line).unwrap()).unwrap();
        db.query_row("SELECT 1", [], |_| Ok(())).unwrap();
        let sql = "WITH RECURSIVE slow_by_hand(n) AS (\n  SELECT 1 UNION ALL SELECT n + 1 FROM slow_by_hand WHERE n < ?)\n SELECT max(n) FROM slow_by_hand";
        run_slowly(&db, sql);
        run_slowly(&db, sql);
        let said: Vec<String> = lines.try_iter().collect();
        assert_eq!(said.len(), 1, "{said:?}");
        assert!(said[0].starts_with("[DB-SLOW] ") && said[0].contains("ms read WITH RECURSIVE slow_by_hand(n) AS ( SELECT 1 UNION"), "{said:?}");
    }

    /// The connections of a [`Db`](crate::Db), not one made for the test.
    ///
    /// @covers DBSLOW-01
    #[test]
    fn the_readers_and_the_writer_of_the_server_are_timed() {
        let path = std::env::temp_dir().join(format!("core-slow-sql-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        Connection::open(&path).unwrap().execute_batch("PRAGMA journal_mode = WAL; CREATE TABLE mine (v INTEGER)").unwrap();
        let db = crate::Db::new(Some(path), ["mine".to_string()]);
        let known = |name: &str| SLOW.lock().unwrap().last.keys().any(|sql| sql.contains(name));
        db.read_blocking(|c| {
            run_slowly(c, "WITH RECURSIVE by_a_reader(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM by_a_reader WHERE n < ?) SELECT max(n) FROM by_a_reader");
            Ok(())
        })
        .unwrap();
        db.write_blocking(|c| {
            run_slowly(c, "WITH RECURSIVE by_the_writer(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM by_the_writer WHERE n < ?) SELECT max(n) FROM by_the_writer");
            Ok(())
        })
        .unwrap();
        assert!(known("by_a_reader") && known("by_the_writer"));
    }
}
