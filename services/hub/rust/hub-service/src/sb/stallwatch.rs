//! What the serving thread was doing while it stood still. The heartbeat in `sweep` only learns of a stall once it is
//! over; this runs on a thread of its own and, while the beat is overdue, has `/usr/bin/sample` photograph the process.
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

const OVERDUE: Duration = Duration::from_secs(4);
const EVERY: Duration = Duration::from_secs(10 * 60);
const KEEP: usize = 6;

/// The last beat, in ms of the monotonic clock: it stops while the Mac sleeps, so a wake is not a stall.
pub struct Beat {
    born: Instant,
    at: AtomicU64,
}

impl Beat {
    pub fn tick(&self) {
        self.at.store(self.born.elapsed().as_millis() as u64, Ordering::Relaxed);
    }

    fn age(&self) -> Duration {
        self.born.elapsed().saturating_sub(Duration::from_millis(self.at.load(Ordering::Relaxed)))
    }
}

/// Starts the watch; it ends when the returned beat is dropped. One photograph per stall, at most one every `EVERY`.
pub fn watch(dir: PathBuf) -> Arc<Beat> {
    let beat = Arc::new(Beat { born: Instant::now(), at: AtomicU64::new(0) });
    let weak = Arc::downgrade(&beat);
    std::thread::spawn(move || run(weak, &dir, OVERDUE));
    beat
}

fn run(beat: Weak<Beat>, dir: &Path, overdue: Duration) {
    let mut last: Option<Instant> = None;
    loop {
        std::thread::sleep(Duration::from_millis(500));
        let Some(age) = beat.upgrade().map(|b| b.age()) else { return };
        if age < overdue || last.is_some_and(|t| t.elapsed() < EVERY) {
            continue;
        }
        last = Some(Instant::now());
        let _ = std::fs::create_dir_all(dir);
        let file = dir.join(format!("{}.txt", super::acct::now_ms() as i64));
        let ok = std::process::Command::new("/usr/bin/sample")
            .args([&std::process::id().to_string(), "1", "-mayDie", "-file"])
            .arg(&file)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        // Not through `Sb::log`: the stalled thread may be the one holding its lock.
        eprintln!("[{}] stall-sample: {} {}", super::acct::now_ms() as i64, if ok { "written" } else { "failed" }, file.display());
        prune(dir);
    }
}

fn prune(dir: &Path) {
    let Ok(read) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<PathBuf> = read.flatten().map(|e| e.path()).collect();
    files.sort();
    for old in files.iter().rev().skip(KEEP) {
        let _ = std::fs::remove_file(old);
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn a_blocked_thread_is_photographed_once() {
        let dir = std::env::temp_dir().join(format!("sb-stallwatch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let beat = Arc::new(Beat { born: Instant::now(), at: AtomicU64::new(0) });
        let (weak, out) = (Arc::downgrade(&beat), dir.clone());
        let t = std::thread::spawn(move || run(weak, &out, Duration::from_secs(1)));
        std::thread::sleep(Duration::from_secs(8)); // no tick: this thread stands still
        drop(beat);
        t.join().unwrap();
        let files: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().collect();
        assert_eq!(files.len(), 1);
        let text = std::fs::read_to_string(files[0].path()).unwrap();
        assert!(text.contains("Call graph") && text.contains("sleep"), "{}", &text[..text.len().min(600)]);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
