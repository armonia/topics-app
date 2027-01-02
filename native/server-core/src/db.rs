//! Bun's database. Reads go through a small pool of connections that cannot
//! write; writes through one connection that may touch only the tables Rust owns.

use std::cell::Cell;
use std::collections::HashSet;
use std::future::Future;
use std::panic::Location;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use rusqlite::{Connection, OpenFlags, Transaction, TransactionBehavior};

use crate::off_loop::off_the_loop_of;
use crate::slow_sql;
use crate::writer_watch::{held_here, inside_a_write, AskedWrite, WriterHold};

/// `PRAGMA busy_timeout` of `scripts/lib/db/db.ts`.
const BUSY_TIMEOUT: Duration = Duration::from_secs(10);
const READERS: usize = 4;
/// Page cache of one reader, in KiB. It holds what the file map cannot: the pages
/// still in the write-ahead log. Each reader of each pool has its own, and filled
/// they are memory of the server that nothing gives back.
const READER_CACHE_KIB: i64 = 4_000;
/// The same for the pool that serves the chats, whose rows are the largest.
const CHAT_READER_CACHE_KIB: i64 = 8_000;
/// How many prepared statements a connection keeps. One read of the board is about forty
/// different ones: with the sixteen of the library each pushed out the one asked next.
const KEPT_STATEMENTS: usize = 64;
/// How much of the database file a reader maps instead of copying into its cache.
/// The mapped pages are the system's file cache: one copy for every reader, and
/// the system takes them back when memory runs short. The whole file has to fit:
/// what lies past the map is read with one system call per page, and the newest rows
/// are the ones at the end.
const MAPPED_BYTES: i64 = 16 << 30;

#[derive(Debug)]
pub enum DbError {
    /// The front does not know where the database is.
    Unavailable,
    /// A write to a table no switched-on slice declares as its own.
    NotOwned(String),
    Sqlite(rusqlite::Error),
    Stopped(String),
    /// A write asked for from inside another one of the same [`Db`]: who holds the
    /// writer, and who asked.
    Nested(&'static Location<'static>, &'static Location<'static>),
}

impl std::fmt::Display for DbError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DbError::Unavailable => f.write_str("no database"),
            DbError::NotOwned(table) => write!(f, "table {table} is not owned by Rust: ask Bun to write it"),
            DbError::Sqlite(error) => write!(f, "database: {error}"),
            DbError::Stopped(why) => write!(f, "database task stopped: {why}"),
            DbError::Nested(held, asked) => write!(f, "the write of {asked} was asked from inside the write of {held}, which would wait for it for ever"),
        }
    }
}

impl std::error::Error for DbError {}

impl From<rusqlite::Error> for DbError {
    fn from(error: rusqlite::Error) -> Self {
        DbError::Sqlite(error)
    }
}

/// The pragmas a writer may run with an argument.
const SCHEMA_READS: [&str; 5] = ["table_info", "table_xinfo", "index_list", "index_info", "foreign_key_list"];

/// Handed to [`Db::new`] in place of the tables, when no other process writes them.
pub const SOLE_WRITER: &str = "*";

/// Who is told which rows a write touched, as `(table, rowid)`.
type Told = Box<dyn Fn(Vec<(&'static str, i64)>) + Send + Sync>;

/// The rows of some tables, followed through every write of a [`Db`].
#[derive(Default)]
struct Watch {
    of: OnceLock<(&'static [&'static str], Told)>,
    touched: Mutex<Vec<(&'static str, i64)>>,
}

impl Watch {
    /// SQLite calls it for each row, before the commit: it only takes note.
    fn note(&self, table: &str, row: i64) {
        let Some(table) = self.of.get().and_then(|(tables, _)| tables.iter().find(|t| **t == table)) else { return };
        let mut touched = lock(&self.touched);
        if touched.last() != Some(&(*table, row)) {
            touched.push((*table, row));
        }
    }

    /// After the commit, with the writer given back. A row whose write was rolled back is told too.
    fn tell(&self) {
        let touched = std::mem::take(&mut *lock(&self.touched));
        if let Some((_, told)) = self.of.get().filter(|_| !touched.is_empty()) {
            told(touched);
        }
    }
}

#[derive(Clone)]
pub struct Db {
    inner: Arc<Inner>,
}

struct Inner {
    path: Option<PathBuf>,
    owned: Arc<HashSet<String>>,
    reader_cache_kib: i64,
    /// Idle readers and how many exist.
    readers: Mutex<(Vec<Connection>, usize)>,
    returned: Condvar,
    writer: Mutex<Option<Connection>>,
    refused: Arc<Mutex<Option<String>>>,
    watch: Arc<Watch>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

thread_local! {
    /// How many readers this thread holds: a query may ask for another one.
    static HELD: Cell<usize> = const { Cell::new(0) };
}

/// Gives the connection back to the pool however the closure ends, a panic included.
struct Borrowed<'a> {
    inner: &'a Inner,
    db: Option<Connection>,
}

impl Drop for Borrowed<'_> {
    fn drop(&mut self) {
        HELD.set(HELD.get() - 1);
        let mut pool = lock(&self.inner.readers);
        match self.db.take().filter(|_| pool.1 <= READERS) {
            Some(db) => pool.0.push(db),
            None => pool.1 -= 1,
        }
        self.inner.returned.notify_one();
    }
}

impl Db {
    /// `owned`: the tables of the switched-on slices.
    pub fn new(path: Option<PathBuf>, owned: impl IntoIterator<Item = String>) -> Self {
        Self::with_reader_cache(path, owned, READER_CACHE_KIB)
    }

    /// The pool that serves the chats, the only one with the larger cache.
    pub fn for_chats(path: Option<PathBuf>, owned: impl IntoIterator<Item = String>) -> Self {
        Self::with_reader_cache(path, owned, CHAT_READER_CACHE_KIB)
    }

    fn with_reader_cache(path: Option<PathBuf>, owned: impl IntoIterator<Item = String>, reader_cache_kib: i64) -> Self {
        crate::write_fence::arm();
        Self {
            inner: Arc::new(Inner {
                path,
                reader_cache_kib,
                owned: Arc::new(owned.into_iter().map(|t| t.to_ascii_lowercase()).collect()),
                readers: Mutex::new((Vec::new(), 0)),
                returned: Condvar::new(),
                writer: Mutex::new(None),
                refused: Arc::default(),
                watch: Arc::default(),
            }),
        }
    }

    /// Follows the rows of `tables` through every write of this `Db`: the one place all of them
    /// pass. `told` runs on the thread that wrote, after the commit: it must not wait for anybody.
    /// One watcher per `Db`: the first stays, and `false` says it was not this one.
    pub fn watch_rows(&self, tables: &'static [&'static str], told: impl Fn(Vec<(&'static str, i64)>) + Send + Sync + 'static) -> bool {
        self.inner.watch.of.set((tables, Box::new(told))).is_ok()
    }

    /// The database file, for what is kept beside it.
    pub fn path(&self) -> Option<&std::path::Path> {
        self.inner.path.as_deref()
    }

    // Not an `async fn`: the line of its caller is known only until the first await.
    #[track_caller]
    pub fn read<T: Send + 'static>(
        &self,
        query: impl FnOnce(&Connection) -> rusqlite::Result<T> + Send + 'static,
    ) -> impl Future<Output = Result<T, DbError>> + Send {
        let (db, at) = (self.clone(), Location::caller());
        async move {
            let work = move || off_the_loop_of(at, || db.read_here(query));
            tokio::task::spawn_blocking(work).await.map_err(|e| DbError::Stopped(e.to_string()))?
        }
    }

    /// For code that is not async. Reached from an async thread it does not stop it.
    #[track_caller]
    pub fn read_blocking<T>(&self, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, DbError> {
        off_the_loop_of(Location::caller(), || self.read_here(query))
    }

    fn read_here<T>(&self, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, DbError> {
        let inner = &*self.inner;
        let path = inner.path.as_ref().ok_or(DbError::Unavailable)?;
        let mut pool = lock(&inner.readers);
        // Who holds a reader and asks for another gets one more: as many of them as there
        // are readers would wait for each other for ever. So does who holds the writer:
        // all the readers may be held by queries that wait to write.
        while pool.0.is_empty() && pool.1 >= READERS && HELD.get() == 0 && !inside_a_write() {
            pool = inner.returned.wait(pool).unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        let idle = pool.0.pop();
        if idle.is_none() {
            pool.1 += 1;
        }
        drop(pool);
        HELD.set(HELD.get() + 1);
        let mut borrowed = Borrowed { inner, db: idle };
        if borrowed.db.is_none() {
            let mut db = topics_gate::open_read_only(path)?;
            db.pragma_update(None, "cache_size", -inner.reader_cache_kib)?;
            db.pragma_update(None, "mmap_size", MAPPED_BYTES)?;
            db.set_prepared_statement_cache_capacity(KEPT_STATEMENTS);
            slow_sql::watch(&mut db, "read")?;
            borrowed.db = Some(db);
        }
        let Some(connection) = &borrowed.db else { return Err(DbError::Unavailable) };
        Ok(query(connection)?)
    }

    /// One writer at a time. A statement that touches a table Rust does not own
    /// fails with [`DbError::NotOwned`] and changes nothing.
    ///
    /// `change` runs while every other write of the server waits. It must not wait for
    /// anybody: another write, a lock, a turn or an answer of the dispatcher, each of
    /// which may be held by one of the writes that wait.
    #[track_caller]
    pub fn write<T: Send + 'static>(
        &self,
        change: impl FnOnce(&Connection) -> rusqlite::Result<T> + Send + 'static,
    ) -> impl Future<Output = Result<T, DbError>> + Send {
        let (db, at) = (self.clone(), Location::caller());
        // Counted from here and not from the first poll: the shutdown waits for what was asked.
        let asked = AskedWrite::note(at);
        async move {
            // Here too: the work runs on another thread, while this one waits inside its write.
            db.not_inside_its_own_write(at)?;
            let work = move || {
                // It goes with the work, which runs on even when nobody waits for its answer.
                let _asked = asked;
                off_the_loop_of(at, || db.write_here(at, change))
            };
            tokio::task::spawn_blocking(work).await.map_err(|e| DbError::Stopped(e.to_string()))?
        }
    }

    /// [`Db::write`] for code that is not async.
    #[track_caller]
    pub fn write_blocking<T>(&self, change: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, DbError> {
        let at = Location::caller();
        let _asked = AskedWrite::note(at);
        off_the_loop_of(at, || self.write_here(at, change))
    }

    /// The writer is not handed over twice: whoever holds it and waits for it waits for ever.
    fn not_inside_its_own_write(&self, at: &'static Location<'static>) -> Result<(), DbError> {
        let Some(held) = held_here(Arc::as_ptr(&self.inner) as usize) else { return Ok(()) };
        let refused = DbError::Nested(held, at);
        eprintln!("[db] {refused}");
        Err(refused)
    }

    fn write_here<T>(&self, at: &'static Location<'static>, change: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, DbError> {
        let inner = &*self.inner;
        let path = inner.path.as_ref().ok_or(DbError::Unavailable)?;
        self.not_inside_its_own_write(at)?;
        let mut writer = lock(&inner.writer);
        let hold = WriterHold::note(Arc::as_ptr(&self.inner) as usize, at);
        if writer.is_none() {
            *writer = Some(open_writer(path, inner.owned.clone(), inner.refused.clone(), inner.watch.clone())?);
        }
        let Some(connection) = writer.as_ref() else { return Err(DbError::Unavailable) };
        *lock(&inner.refused) = None;
        let answer = change(connection);
        // A transaction the closure left open would hold the lock for Bun too.
        if !connection.is_autocommit() {
            let _ = connection.execute_batch("ROLLBACK");
        }
        let refused = lock(&inner.refused).take();
        drop(hold);
        drop(writer);
        inner.watch.tell();
        match (answer, refused) {
            (_, Some(table)) => Err(DbError::NotOwned(table)),
            (answer, None) => Ok(answer?),
        }
    }
}

/// Runs `work` with the write lock taken before its first read, so that what it reads is still
/// true when it writes. Inside an open transaction it is a savepoint of that one.
///
/// Every other writer waits meanwhile: `work` only touches `db`.
pub fn write_transaction<T, E: From<rusqlite::Error>>(db: &Connection, work: impl FnOnce() -> Result<T, E>) -> Result<T, E> {
    if db.is_autocommit() {
        // Rolled back when dropped: a panic must not keep the lock for ever.
        let transaction = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
        let value = work()?;
        transaction.commit()?;
        return Ok(value);
    }
    db.execute_batch("SAVEPOINT write_transaction")?;
    match work() {
        Ok(value) => {
            db.execute_batch("RELEASE write_transaction")?;
            Ok(value)
        }
        Err(error) => {
            let _ = db.execute_batch("ROLLBACK TO write_transaction; RELEASE write_transaction");
            Err(error)
        }
    }
}

fn open_writer(path: &PathBuf, owned: Arc<HashSet<String>>, refused: Arc<Mutex<Option<String>>>, watch: Arc<Watch>) -> rusqlite::Result<Connection> {
    // Never creates the file: the schema and its migrations are Bun's.
    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    db.busy_timeout(BUSY_TIMEOUT)?;
    db.pragma_update(None, "foreign_keys", true)?;
    db.pragma_update(None, "synchronous", "NORMAL")?;
    db.set_prepared_statement_cache_capacity(KEPT_STATEMENTS);
    // The lock is taken when a transaction begins. Deferred, one that reads first and writes
    // after another connection committed is refused at once, whatever the busy timeout says.
    db.set_transaction_behavior(TransactionBehavior::Immediate);
    slow_sql::watch(&mut db, "write")?;
    db.update_hook(Some(move |_, _: &str, table: &str, row| watch.note(table, row)))?;
    db.authorizer(Some(move |context: AuthContext<'_>| {
        // What a trigger or a view of the schema does is the schema's, not the slice's.
        if context.accessor.is_some() {
            return Authorization::Allow;
        }
        let table = match context.action {
            AuthAction::Insert { table_name } | AuthAction::Delete { table_name } => table_name,
            AuthAction::Update { table_name, .. } => table_name,
            AuthAction::Read { .. }
            | AuthAction::Select
            | AuthAction::Function { .. }
            | AuthAction::Transaction { .. }
            | AuthAction::Savepoint { .. }
            | AuthAction::Recursive => return Authorization::Allow,
            AuthAction::Pragma { pragma_value: None, .. } => return Authorization::Allow,
            // These take a table or an index as their value and only read the schema.
            AuthAction::Pragma { pragma_name, .. } if SCHEMA_READS.contains(&pragma_name) => return Authorization::Allow,
            // Gives free pages back to the disk: no table and no setting changes.
            AuthAction::Pragma { pragma_name: "incremental_vacuum", .. } => return Authorization::Allow,
            // Schema changes, attached files and settings of the connection.
            _ => {
                *lock(&refused) = Some("(schema or connection)".into());
                return Authorization::Deny;
            }
        };
        // Without Bun this process is the one writer of every table (`SOLE_WRITER`).
        if owned.contains(SOLE_WRITER) || owned.contains(&table.to_ascii_lowercase()) {
            Authorization::Allow
        } else {
            *lock(&refused) = Some(table.to_string());
            Authorization::Deny
        }
    }))?;
    Ok(db)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("core-db-{name}-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let db = Connection::open(&path).unwrap();
        db.execute_batch("PRAGMA journal_mode = WAL; CREATE TABLE mine (v INTEGER); CREATE TABLE theirs (v INTEGER);").unwrap();
        path
    }

    /// @covers PERF-DB-01
    #[tokio::test(flavor = "multi_thread")]
    async fn a_reader_maps_a_database_of_several_gigabytes() {
        let db = Db::new(Some(fixture("mapped")), ["mine".to_string()]);
        let mapped: i64 = db.read(|c| c.query_row("PRAGMA mmap_size", [], |r| r.get(0))).await.unwrap();
        // SQLite's own limit cuts any request at 2 GB unless the build raises it.
        assert!(mapped >= 8 << 30, "mapped {mapped}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_write_reaches_owned_tables_only() {
        let db = Db::new(Some(fixture("owned")), ["mine".to_string()]);
        db.write(|c| c.execute("INSERT INTO mine VALUES (1)", [])).await.unwrap();
        let refused = db.write(|c| c.execute("INSERT INTO theirs VALUES (1)", [])).await;
        assert!(matches!(refused, Err(DbError::NotOwned(table)) if table == "theirs"));
        assert!(matches!(db.write(|c| c.execute_batch("DROP TABLE mine")).await, Err(DbError::NotOwned(_))));
        let rows: i64 = db.read(|c| c.query_row("SELECT (SELECT COUNT(*) FROM mine) * 10 + (SELECT COUNT(*) FROM theirs)", [], |r| r.get(0))).await.unwrap();
        assert_eq!(rows, 10);
    }

    #[test]
    fn whoever_watches_a_table_is_told_its_rows_after_the_commit() {
        let db = Db::new(Some(fixture("watched")), ["mine".to_string(), "theirs".to_string()]);
        let (tell, told) = std::sync::mpsc::channel();
        let reader = db.clone();
        assert!(db.watch_rows(&["mine"], move |rows| {
            let seen: i64 = reader.read_blocking(|c| c.query_row("SELECT COUNT(*) FROM mine", [], |r| r.get(0))).unwrap();
            tell.send((rows, seen)).unwrap();
        }));
        db.write_blocking(|c| c.execute("INSERT INTO theirs VALUES (1)", [])).unwrap();
        db.write_blocking(|c| c.execute("INSERT INTO mine VALUES (1)", [])).unwrap();
        assert_eq!(told.try_recv().unwrap(), (vec![("mine", 1)], 1));
        assert!(told.try_recv().is_err());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_reader_cannot_write_and_an_open_transaction_does_not_survive() {
        let db = Db::new(Some(fixture("readers")), ["mine".to_string()]);
        assert!(db.read(|c| c.execute("INSERT INTO mine VALUES (1)", [])).await.is_err());
        db.write(|c| c.execute_batch("BEGIN; INSERT INTO mine VALUES (2)")).await.unwrap();
        let rows: i64 = db.read(|c| c.query_row("SELECT COUNT(*) FROM mine", [], |r| r.get(0))).await.unwrap();
        assert_eq!(rows, 0);
    }

    #[test]
    fn the_writer_gives_free_pages_back() {
        let path = std::env::temp_dir().join(format!("core-db-vacuum-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        Connection::open(&path).unwrap().execute_batch("PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL; CREATE TABLE mine (v BLOB)").unwrap();
        let db = Db::new(Some(path), ["mine".to_string()]);
        let free = |db: &Connection| db.query_row("PRAGMA freelist_count", [], |r| r.get::<_, i64>(0));
        db.write_blocking(|c| c.execute_batch("INSERT INTO mine VALUES (randomblob(100000)); DELETE FROM mine")).unwrap();
        assert!(db.read_blocking(free).unwrap() > 0);
        db.write_blocking(|c| c.prepare("PRAGMA incremental_vacuum(1000)")?.query([])?.mapped(|_| Ok(())).collect::<rusqlite::Result<Vec<_>>>()).unwrap();
        assert_eq!(db.read_blocking(free).unwrap(), 0);
        assert!(matches!(db.write_blocking(|c| c.pragma_update(None, "auto_vacuum", 0)), Err(DbError::NotOwned(_))));
    }

    /// Every reader held by a query that asks for one more: nobody would give one back.
    #[test]
    fn a_query_inside_a_query_does_not_wait_for_a_reader() {
        let db = Db::new(Some(fixture("nested")), []);
        let all_hold_one = Arc::new(std::sync::Barrier::new(READERS));
        let (told, answers) = std::sync::mpsc::channel();
        for _ in 0..READERS {
            let (db, all_hold_one, told) = (db.clone(), all_hold_one.clone(), told.clone());
            std::thread::spawn(move || {
                let inside = db.read_blocking(|_| {
                    all_hold_one.wait();
                    Ok(db.read_blocking(|c| c.query_row("SELECT 7", [], |r| r.get::<_, i64>(0))).unwrap())
                });
                told.send(inside.unwrap()).unwrap();
            });
        }
        for _ in 0..READERS {
            assert_eq!(answers.recv_timeout(Duration::from_secs(20)).expect("the readers wait for each other"), 7);
        }
        let pool = lock(&db.inner.readers);
        assert!(pool.0.len() <= READERS && pool.1 == pool.0.len(), "{} idle of {}", pool.0.len(), pool.1);
    }

    /// @covers RUSTSRV-14
    #[test]
    fn what_a_reader_reads_is_not_copied_into_the_server() {
        let path = fixture("mapped");
        // 40 MB of rows, all of them moved from the log into the file.
        Connection::open(&path)
            .unwrap()
            .execute_batch(
                "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000) INSERT INTO mine SELECT randomblob(4000) FROM n;
                 PRAGMA wal_checkpoint(TRUNCATE);",
            )
            .unwrap();
        let db = Db::for_chats(Some(path), []);
        let (bytes, cached) = db
            .read_blocking(|c| {
                let bytes: i64 = c.query_row("SELECT sum(length(hex(v))) FROM mine", [], |r| r.get(0))?;
                let (mut now, mut high) = (0, 0);
                // SAFETY: the handle lives as long as `c`, and the call only reads its counters.
                unsafe { rusqlite::ffi::sqlite3_db_status(c.handle(), rusqlite::ffi::SQLITE_DBSTATUS_CACHE_USED, &mut now, &mut high, 0) };
                Ok((bytes, now))
            })
            .unwrap();
        assert_eq!(bytes, 80_000_000);
        assert!(cached < 4_000_000, "{cached} bytes of the file stayed in the cache of one reader");
    }

    /// One read of the board asks about forty different queries, then the same again.
    #[test]
    fn a_connection_keeps_the_statements_of_a_whole_board() {
        let db = Db::new(Some(fixture("statements")), ["mine".to_string()]);
        let kept = |c: &Connection| -> rusqlite::Result<usize> {
            for n in 0..40 {
                c.prepare_cached(&format!("SELECT v + {n} FROM mine"))?.query([])?.next()?;
            }
            let (mut kept, mut statement) = (0, std::ptr::null_mut());
            loop {
                // SAFETY: the handle lives as long as `c`, and nothing prepares or drops a statement meanwhile.
                statement = unsafe { rusqlite::ffi::sqlite3_next_stmt(c.handle(), statement) };
                if statement.is_null() {
                    return Ok(kept);
                }
                kept += 1;
            }
        };
        assert!(db.read_blocking(kept).unwrap() >= 40, "a reader");
        assert!(db.write_blocking(kept).unwrap() >= 40, "the writer");
    }

    /// Every reader held by a query that waits to write, and the write that runs asks for
    /// a reader of the same file, from its own pool or from another one.
    ///
    /// @covers RUSTSRV-10
    #[test]
    fn a_write_does_not_wait_for_the_readers_that_wait_for_it() {
        let path = fixture("writer-reads");
        let db = Db::new(Some(path.clone()), ["mine".to_string()]);
        let side = Db::new(Some(path), []);
        let (inside, began) = std::sync::mpsc::channel();
        let (go_on, wait) = std::sync::mpsc::channel::<()>();
        let (told, answers) = std::sync::mpsc::channel();
        let (writer, pools, ended) = (db.clone(), [db.clone(), side.clone()], told.clone());
        std::thread::spawn(move || {
            let read = writer.write_blocking(|_| {
                inside.send(()).unwrap();
                wait.recv().unwrap();
                Ok(pools.map(|pool| pool.read_blocking(|c| c.query_row("SELECT 7", [], |r| r.get::<_, i64>(0))).unwrap()))
            });
            ended.send(read.unwrap() == [7, 7]).unwrap();
        });
        began.recv_timeout(Duration::from_secs(20)).unwrap();
        let held = Arc::new(std::sync::Barrier::new(2 * READERS + 1));
        for pool in [&db, &side].into_iter().flat_map(|pool| [pool; READERS]) {
            let (pool, db, held, told) = (pool.clone(), db.clone(), held.clone(), told.clone());
            std::thread::spawn(move || {
                let wrote = pool.read_blocking(|_| {
                    held.wait();
                    Ok(db.write_blocking(|c| c.execute("INSERT INTO mine VALUES (1)", [])).unwrap())
                });
                told.send(wrote.unwrap() == 1).unwrap();
            });
        }
        held.wait();
        go_on.send(()).unwrap();
        for _ in 0..=2 * READERS {
            assert_eq!(answers.recv_timeout(Duration::from_secs(20)), Ok(true), "the writer and the readers wait for each other");
        }
        assert!(!inside_a_write());
        for pool in [&db, &side] {
            let pool = lock(&pool.inner.readers);
            assert!(pool.0.len() <= READERS && pool.1 == pool.0.len(), "{} idle of {}", pool.0.len(), pool.1);
        }
    }

    /// A write asked from inside a write of the same `Db`, in both ways: refused at once with
    /// both lines, while the outer one ends and the writer serves the next. Another
    /// database is written as before.
    ///
    /// @covers RUSTSRV-10
    #[test]
    fn a_write_inside_a_write_of_the_same_database_is_refused() {
        let db = Db::new(Some(fixture("nested-write")), ["mine".to_string()]);
        let other = Db::new(Some(fixture("nested-other")), ["mine".to_string()]);
        let (told, answer) = std::sync::mpsc::channel();
        let outer = db.clone();
        std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(1).build().unwrap();
            let add = |c: &Connection| c.execute("INSERT INTO mine VALUES (1)", []);
            let first = line!() + 1;
            let wrote = outer.write_blocking(|c| {
                add(c)?;
                let inner = [outer.write_blocking(add), runtime.block_on(outer.write(add))];
                Ok((inner, other.write_blocking(add).unwrap()))
            });
            told.send((first, wrote.unwrap())).unwrap();
        });
        let (first, (inner, elsewhere)) = answer.recv_timeout(Duration::from_secs(20)).expect("the inner write waits for the outer one");
        for refused in inner {
            assert!(matches!(refused, Err(DbError::Nested(held, asked)) if held.line() == first && asked.line() == first + 2), "{refused:?}");
        }
        assert_eq!(elsewhere, 1);
        assert_eq!(db.write_blocking(|c| c.execute("INSERT INTO mine VALUES (2)", [])).unwrap(), 1);
        assert_eq!(db.read_blocking(|c| c.query_row("SELECT COUNT(*) FROM mine", [], |r| r.get::<_, i64>(0))).unwrap(), 2);
    }

    /// Two async threads, both asked for a slow read: the rest of the server goes on.
    #[test]
    fn a_blocking_read_on_an_async_thread_does_not_stop_the_others() {
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        let db = Db::new(Some(fixture("loop")), []);
        let (go_on, wait) = std::sync::mpsc::channel::<()>();
        let wait = Arc::new(Mutex::new(wait));
        let (told, reading) = std::sync::mpsc::channel();
        let reads = [(); 2].map(|()| {
            let (db, wait, told) = (db.clone(), wait.clone(), told.clone());
            runtime.spawn(async move {
                db.read_blocking(|_| {
                    told.send(()).unwrap();
                    Ok(lock(&wait).recv_timeout(Duration::from_secs(5)).is_ok())
                })
            })
        });
        (0..2).for_each(|_| reading.recv_timeout(Duration::from_secs(20)).unwrap());
        // Only another task of the same runtime lets the two reads end.
        runtime.spawn(async move { (0..2).for_each(|_| go_on.send(()).unwrap()) });
        for read in reads {
            assert!(runtime.block_on(read).unwrap().unwrap(), "nothing else ran while the reads were waiting");
        }
    }

    /// A transaction that reads before it writes holds the lock from its start: nobody
    /// commits in between, which SQLite answers with "database is locked" and no wait.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_transaction_that_reads_first_can_still_write() {
        let path = fixture("reads-first");
        let db = Db::new(Some(path.clone()), ["mine".to_string()]);
        let other_wrote = db
            .write(move |c| {
                let tx = c.unchecked_transaction()?;
                tx.query_row("SELECT COUNT(*) FROM mine", [], |r| r.get::<_, i64>(0))?;
                let other = Connection::open(&path)?;
                other.busy_timeout(Duration::ZERO)?;
                let wrote = other.execute("INSERT INTO theirs VALUES (1)", []).is_ok();
                tx.execute("INSERT INTO mine VALUES (1)", [])?;
                tx.commit()?;
                Ok(wrote)
            })
            .await
            .unwrap();
        assert!(!other_wrote);
    }
}
