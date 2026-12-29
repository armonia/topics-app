//! There is one writer, so a write that never ends stops all the others, and from
//! outside they all look alike: waiting. This names the one that holds it.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::panic::Location;
use std::sync::{Mutex, MutexGuard, Once};
use std::time::{Duration, Instant};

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
        assert!(!holds().1.values().any(|hold| hold.at.file() == file!()), "let go");
    }
}
