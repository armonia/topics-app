//! Blocking work reached from an async thread. The server has two of them: one
//! that waits for the disk, for git or for a reader of the database stops half of
//! what the server is doing.

use std::collections::BTreeMap;
use std::panic::Location;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tokio::runtime::{Handle, RuntimeFlavor};

/// Runs `work` here, after handing the other tasks of this async thread to another
/// one. Off the async threads it only runs it.
#[track_caller]
pub fn off_the_loop<T>(work: impl FnOnce() -> T) -> T {
    off_the_loop_of(Location::caller(), work)
}

/// The same for work asked for at `at`, the line [`open_paths`] shows.
pub(crate) fn off_the_loop_of<T>(at: Place, work: impl FnOnce() -> T) -> T {
    let _open = OpenPath::note(at);
    // The one-thread runtime of a test has nobody to hand them to, and refuses.
    match Handle::try_current() {
        Ok(runtime) if runtime.runtime_flavor() == RuntimeFlavor::MultiThread => tokio::task::block_in_place(work),
        _ => work(),
    }
}

type Place = &'static Location<'static>;

/// The next id, and what is open now.
static OPEN: Mutex<(u64, BTreeMap<u64, (Place, Instant)>)> = Mutex::new((0, BTreeMap::new()));

fn open() -> MutexGuard<'static, (u64, BTreeMap<u64, (Place, Instant)>)> {
    OPEN.lock().unwrap_or_else(|p| p.into_inner())
}

/// A stretch that may block, listed by [`open_paths`] until it is dropped.
pub struct OpenPath(u64);

impl OpenPath {
    pub fn note(at: Place) -> Self {
        let mut open = open();
        let id = open.0;
        open.0 += 1;
        open.1.insert(id, (at, Instant::now()));
        Self(id)
    }
}

impl Drop for OpenPath {
    fn drop(&mut self) {
        open().1.remove(&self.0);
    }
}

/// The stretches open now, the oldest first: where each began, and how long ago.
pub fn open_paths() -> Vec<(Place, Duration)> {
    open().1.values().map(|(at, since)| (*at, since.elapsed())).collect()
}
