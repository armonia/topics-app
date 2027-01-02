//! There is one writer, so a write that never ends stops all the others, and from
//! outside they all look alike: waiting. This names the one that holds it.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::panic::Location;
use std::sync::{Mutex, MutexGuard, Once};
use std::time::{Duration, Instant};

use tokio::sync::Notify;

/// A write takes milliseconds.
const TOO_LONG: Duration = Duration::from_secs(5);
const LOOK_EVERY: Duration = Duration::from_secs(1);

struct Hold {
    at: &'static Location<'static>,
    since: Instant,
    told: bool,
}

/// The next id, and the writes running now.
static HOLDS: Mutex<(u64, BTreeMap<u64, Hold>)> = Mutex::new((0, BTreeMap::new()));

fn holds() -> MutexGuard<'static, (u64, BTreeMap<u64, Hold>)> {
    HOLDS.lock().unwrap_or_else(|p| p.into_inner())
}

thread_local! {
    /// The writes this thread is inside, each with its [`Db`](crate::Db): two databases
    /// can be written one in the other.
    static HERE: RefCell<Vec<(usize, &'static Location<'static>)>> = const { RefCell::new(Vec::new()) };
}

/// Is this thread inside a write: every other write waits for it, so it must wait for nobody.
pub fn inside_a_write() -> bool {
    HERE.with_borrow(|here| !here.is_empty())
}

/// `work` runs in a transaction that writes on `db`, a connection that belongs to no
/// [`Db`](crate::Db): marked as a write, so that a read asked from inside always finds a
/// reader, and named when it lasts.
#[track_caller]
pub fn holding_the_writer<T>(db: &rusqlite::Connection, work: impl FnOnce() -> T) -> T {
    let _hold = WriterHold::note(std::ptr::from_ref(db) as usize, Location::caller());
    work()
}

/// The write of `db` this thread is inside.
pub(crate) fn held_here(db: usize) -> Option<&'static Location<'static>> {
    HERE.with_borrow(|here| here.iter().find(|held| held.0 == db).map(|held| held.1))
}

/// The writer is held, from here until this is dropped, by the write asked for at `at`.
pub(crate) struct WriterHold(u64);

impl WriterHold {
    pub(crate) fn note(db: usize, at: &'static Location<'static>) -> Self {
        static WATCH: Once = Once::new();
        WATCH.call_once(|| {
            // Not a task: a write that never ends can stop the whole runtime.
            let watch = || loop {
                std::thread::sleep(LOOK_EVERY);
                overdue(TOO_LONG).iter().for_each(|line| eprintln!("{line}"));
            };
            if let Err(error) = std::thread::Builder::new().name("writer-watch".into()).spawn(watch) {
                eprintln!("[db] nobody watches who holds the writer: {error}");
            }
        });
        let mut holds = holds();
        let id = holds.0;
        holds.0 += 1;
        holds.1.insert(id, Hold { at, since: Instant::now(), told: false });
        HERE.with_borrow_mut(|here| here.push((db, at)));
        Self(id)
    }
}

impl Drop for WriterHold {
    fn drop(&mut self) {
        HERE.with_borrow_mut(Vec::pop);
        let ended = holds().1.remove(&self.0);
        if let Some(hold) = ended.filter(|hold| hold.told) {
            eprintln!("[db] the write of {}:{} let the writer go after {} ms", hold.at.file(), hold.at.line(), hold.since.elapsed().as_millis());
        }
    }
}

/// The next id, and the writes asked for and not ended, of every [`Db`](crate::Db): also
/// those in line for the writer and those no thread has started yet.
static ASKED: Mutex<(u64, BTreeMap<u64, &'static Location<'static>>)> = Mutex::new((0, BTreeMap::new()));
static ONE_ENDED: Notify = Notify::const_new();

fn asked() -> MutexGuard<'static, (u64, BTreeMap<u64, &'static Location<'static>>)> {
    ASKED.lock().unwrap_or_else(|p| p.into_inner())
}

/// A write was asked for at `at`, and has not ended until this is dropped.
pub(crate) struct AskedWrite(u64);

impl AskedWrite {
    pub(crate) fn note(at: &'static Location<'static>) -> Self {
        let mut asked = asked();
        let id = asked.0;
        asked.0 += 1;
        asked.1.insert(id, at);
        Self(id)
    }
}

impl Drop for AskedWrite {
    fn drop(&mut self) {
        asked().1.remove(&self.0);
        ONE_ENDED.notify_waiters();
    }
}

/// Waits until every write asked for before this call has ended, at most `limit`, and
/// answers where the ones still open were asked. Later writes are not waited for: the
/// timers of the server ask for new ones all the time.
pub async fn asked_writes_end(limit: Duration) -> Vec<&'static Location<'static>> {
    let next = asked().0;
    let open = || asked().1.range(..next).map(|(_, at)| *at).collect::<Vec<_>>();
    let all_ended = async {
        loop {
            // Before the look: a write that ends between the two still wakes this.
            let one_ended = ONE_ENDED.notified();
            if open().is_empty() {
                return;
            }
            one_ended.await;
        }
    };
    let _ = tokio::time::timeout(limit, all_ended).await;
    open()
}

/// One line for each write past `limit`, said once.
fn overdue(limit: Duration) -> Vec<String> {
    let mut holds = holds();
    let late = holds.1.values_mut().filter(|hold| !hold.told && hold.since.elapsed() >= limit);
    late.map(|hold| {
        hold.told = true;
        format!("[db] the write of {}:{} has held the writer for {} ms: every other write waits for it", hold.at.file(), hold.at.line(), hold.since.elapsed().as_millis())
    })
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Db;
    use std::sync::mpsc;

    /// @covers RUSTSRV-10
    #[test]
    fn a_write_that_keeps_the_writer_is_named_once_by_the_line_that_asked_for_it() {
        let path = std::env::temp_dir().join(format!("core-writer-watch-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        rusqlite::Connection::open(&path).unwrap().execute_batch("PRAGMA journal_mode = WAL; CREATE TABLE mine (v INTEGER)").unwrap();
        let db = Db::new(Some(path), ["mine".to_string()]);
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        let (told, inside) = mpsc::channel();
        let (go_on, wait) = mpsc::channel::<()>();
        let line = line!() + 1;
        let slow = db.write(move |_| {
            told.send(()).unwrap();
            Ok(wait.recv().is_ok())
        });
        let slow = runtime.spawn(slow);
        inside.recv_timeout(Duration::from_secs(20)).unwrap();
        let here = format!("{}:{line} ", file!());
        let named = |lines: Vec<String>| lines.iter().filter(|said| said.contains(&here)).count();
        assert_eq!(named(overdue(Duration::from_secs(60))), 0, "not late yet");
        assert_eq!(named(overdue(Duration::ZERO)), 1);
        assert_eq!(named(overdue(Duration::ZERO)), 0, "said already");
        // The list of a silent runtime names it by the same line.
        assert!(crate::open_paths().iter().any(|(at, _)| at.file() == file!() && at.line() == line));
        go_on.send(()).unwrap();
        assert!(runtime.block_on(slow).unwrap().unwrap());
        assert!(!holds().1.values().any(|hold| hold.at.file() == file!() && hold.at.line() == line), "let go");
    }

    fn one_table(name: &str) -> Db {
        let path = std::env::temp_dir().join(format!("core-writer-{name}-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        rusqlite::Connection::open(&path).unwrap().execute_batch("PRAGMA journal_mode = WAL; CREATE TABLE mine (v INTEGER)").unwrap();
        Db::new(Some(path), ["mine".to_string()])
    }

    /// @covers RUSTSRV-10
    #[tokio::test(flavor = "multi_thread")]
    async fn the_wait_sees_the_end_of_the_writes_asked_before_it_and_of_no_other() {
        let db = one_table("asked");
        let (told, inside) = mpsc::channel();
        let (go_on, wait) = mpsc::channel::<()>();
        tokio::spawn(db.write(move |c| {
            told.send(()).unwrap();
            let _ = wait.recv();
            c.execute("INSERT INTO mine VALUES (1)", [])
        }));
        inside.recv_timeout(Duration::from_secs(20)).unwrap();
        tokio::spawn(db.write(|c| c.execute("INSERT INTO mine VALUES (2)", [])));
        let mut ending = std::pin::pin!(asked_writes_end(Duration::from_secs(20)));
        let early = tokio::select! { biased; _ = &mut ending => true, () = std::future::ready(()) => false };
        assert!(!early, "two writes are open");
        let later = db.write(|_| Ok(()));
        go_on.send(()).unwrap();
        assert_eq!(ending.await, Vec::<&Location>::new());
        drop(later);
        assert_eq!(db.read(|c| c.query_row("SELECT COUNT(*) FROM mine", [], |r| r.get::<_, i64>(0))).await.unwrap(), 2);
    }

    /// @covers RUSTSRV-10
    #[tokio::test(flavor = "multi_thread")]
    async fn a_write_counts_before_it_starts_and_not_after_a_panic_or_a_drop() {
        let db = one_table("dropped");
        let line = line!() + 1;
        let never_started = db.write(|_| Ok(()));
        let open = asked_writes_end(Duration::ZERO).await;
        assert!(open.iter().any(|at| at.file() == file!() && at.line() == line), "{open:?}");
        drop(never_started);
        assert!(db.write(|_| -> rusqlite::Result<()> { panic!("a write that panics") }).await.is_err());
        assert_eq!(asked_writes_end(Duration::from_secs(20)).await, Vec::<&Location>::new());
    }
}
