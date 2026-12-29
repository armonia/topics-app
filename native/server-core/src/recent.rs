//! One reading of the machine shared by whoever asks for it at the same moment.
//! Each reading is a process: the callers do not know about each other, so
//! without this ten of them start ten.

use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

/// The last answer of one reading and when it came in.
pub struct Recent<T>(Mutex<Option<(Instant, Option<T>)>>);

impl<T: Clone> Recent<T> {
    pub const fn new() -> Self {
        Self(Mutex::new(None))
    }

    /// The answer younger than `ttl`, else `read`'s. Who asks while a reading is
    /// under way waits for it and takes what it says, a failure included. A
    /// failure is never kept for who asks later.
    pub fn get(&self, ttl: Duration, read: impl FnOnce() -> Option<T>) -> Option<T> {
        let asked = Instant::now();
        let mut last = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((came_in, answer)) = &*last {
            if *came_in > asked || (answer.is_some() && came_in.elapsed() < ttl) {
                return answer.clone();
            }
        }
        let answer = read();
        *last = Some((Instant::now(), answer.clone()));
        answer
    }
}

impl<T: Clone> Default for Recent<T> {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;

    use super::*;

    const LONG: Duration = Duration::from_secs(3600);

    #[test]
    fn a_burst_starts_one_process_and_an_old_answer_is_read_again() {
        let (recent, started) = (Recent::new(), AtomicUsize::new(0));
        let ask = |ttl| recent.get(ttl, || Some(started.fetch_add(1, Ordering::SeqCst)));
        assert_eq!((0..20).map(|_| ask(LONG)).collect::<Vec<_>>(), vec![Some(0); 20]);
        assert_eq!(started.load(Ordering::SeqCst), 1);
        assert_eq!(ask(Duration::ZERO), Some(1));
    }

    #[test]
    fn who_asks_during_a_reading_takes_its_failure_and_who_asks_later_reads_again() {
        let (recent, started) = (Recent::<u8>::new(), AtomicUsize::new(0));
        let (began, begun) = mpsc::channel();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                recent.get(LONG, || {
                    started.fetch_add(1, Ordering::SeqCst);
                    let _ = began.send(());
                    std::thread::sleep(Duration::from_millis(300));
                    None
                })
            });
            begun.recv().expect("the first reading starts");
            for _ in 0..5 {
                scope.spawn(|| assert_eq!(recent.get(LONG, || Some(started.fetch_add(1, Ordering::SeqCst) as u8)), None));
            }
        });
        assert_eq!(started.load(Ordering::SeqCst), 1);
        assert_eq!(recent.get(LONG, || Some(7)), Some(7));
    }
}
