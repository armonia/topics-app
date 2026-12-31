//! The files under a folder with their dates, read once for the readers that ask together.
//!
//! Two censuses of the sessions Topics did not start run every ten seconds each, and each
//! asked the date of ten thousand transcripts: 5% of a processor, half of it the same
//! answer read again (31/12).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, PartialEq)]
pub struct Listed {
    pub path: PathBuf,
    pub mtime_ms: f64,
    pub size: u64,
}

type Files = Arc<Vec<Listed>>;
type Slot = Arc<Mutex<Option<(Instant, Files)>>>;

/// One per folder, so that a long read of one keeps nobody waiting for another.
static KEPT: Mutex<BTreeMap<PathBuf, Slot>> = Mutex::new(BTreeMap::new());

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// What `read` finds under `root`, or what it found for another reader no longer than
/// `max_age` ago. With no `max_age` it always reads, and keeps nothing.
pub fn shared(root: &Path, max_age: Duration, read: impl FnOnce() -> Vec<Listed>) -> Files {
    if max_age.is_zero() {
        return Arc::new(read());
    }
    let slot = lock(&KEPT).entry(root.to_path_buf()).or_default().clone();
    // Held while reading: who asks meanwhile waits for this answer instead of reading too.
    let mut kept = lock(&slot);
    if let Some((_, files)) = kept.as_ref().filter(|(at, _)| at.elapsed() < max_age) {
        return files.clone();
    }
    // Dated before the read: what changes during it is not taken for known.
    let at = Instant::now();
    let files = Arc::new(read());
    *kept = Some((at, files.clone()));
    files
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn readers_that_ask_together_share_one_read() {
        let reads = Cell::new(0);
        let ask = |root: &str, max_age: Duration| {
            shared(Path::new(root), max_age, || {
                reads.set(reads.get() + 1);
                vec![Listed { path: root.into(), mtime_ms: f64::from(reads.get()), size: 1 }]
            })
        };
        let long = Duration::from_secs(60);
        assert_eq!(ask("/one", long), ask("/one", long));
        assert_eq!(reads.get(), 1);
        // Another folder, an answer too old and a reader that takes none are all read.
        ask("/two", long);
        std::thread::sleep(Duration::from_millis(5));
        ask("/one", Duration::from_millis(1));
        ask("/one", Duration::ZERO);
        assert_eq!(reads.get(), 4);
    }
}
