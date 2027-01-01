//! Heavy rounds nobody waits for: removing old checkouts, judging folders and branches,
//! auditing what has landed. Each has its own clock, and the clocks used to meet: at every
//! start, and now and then later, several ran together and the server was slow for whoever
//! was using it. Here they go one at a time, and not while a person is at work.

use std::cell::Cell;
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// A person who did something this recently is still at it.
const AT_WORK: Duration = Duration::from_secs(20);
/// A person puts a round off this long at most, the time it stood in line included: a day of
/// work must not leave the disk to fill, nor add up over the rounds ahead.
const PUT_OFF: Duration = Duration::from_secs(10 * 60);

/// First come, first served: a plain lock may go back to whoever has just let it go, and the
/// sweep asks again at every checkout.
struct Line {
    /// The next number to give, and the one being served.
    numbers: Mutex<(u64, u64)>,
    moved: Condvar,
}

impl Line {
    const fn new() -> Self {
        Self { numbers: Mutex::new((0, 0)), moved: Condvar::new() }
    }

    /// Waits for everyone who asked before.
    fn wait(&'static self) -> Turn {
        let mut numbers = lock(&self.numbers);
        let mine = numbers.0;
        numbers.0 += 1;
        while numbers.1 != mine {
            numbers = self.moved.wait(numbers).unwrap_or_else(PoisonError::into_inner);
        }
        Turn(self)
    }

    /// Somebody stands behind the one being served.
    fn is_awaited(&self) -> bool {
        let numbers = lock(&self.numbers);
        numbers.0 > numbers.1 + 1
    }
}

static LINE: Line = Line::new();
static PERSON: Mutex<Option<Instant>> = Mutex::new(None);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The turn of one round, until it is dropped. Never ask for another while holding one.
pub struct Turn(&'static Line);

impl Drop for Turn {
    fn drop(&mut self) {
        lock(&self.0.numbers).1 += 1;
        self.0.moved.notify_all();
    }
}

/// Waits for the round before this one, then for the person to pause. It blocks: for a thread
/// of its own, never for a task of the runtime.
pub fn turn() -> Turn {
    let asked = Instant::now();
    let turn = LINE.wait();
    loop {
        // Let go before the wait: whoever acts meanwhile has to write here.
        let person = *lock(&PERSON);
        let Some(wait) = put_off(person, asked, Instant::now()) else { return turn };
        std::thread::sleep(wait);
    }
}

thread_local! {
    /// The turn of the round this thread runs, for the round to give way with.
    static MINE: Cell<Option<Turn>> = const { Cell::new(None) };
}

/// Runs a round in a turn of its own, that [`give_way`] can hand over between two of its steps.
pub fn in_turns<T>(round: impl FnOnce() -> T) -> T {
    struct Leave;
    impl Drop for Leave {
        fn drop(&mut self) {
            drop(MINE.take());
        }
    }
    MINE.set(Some(turn()));
    let _leave = Leave;
    round()
}

/// Between two steps of a long round: whoever stands in line goes first. True when they went,
/// and what the round had read before is old. False outside [`in_turns`], or with nobody in line.
pub fn give_way() -> bool {
    let Some(mine) = MINE.take() else { return false };
    let line = mine.0;
    if !line.is_awaited() {
        MINE.set(Some(mine));
        return false;
    }
    drop(mine);
    MINE.set(Some(line.wait()));
    true
}

/// A person has just used Topics.
pub fn person_acted() {
    *lock(&PERSON) = Some(Instant::now());
}

/// How long to wait yet for a round asked at `asked`.
fn put_off(person: Option<Instant>, asked: Instant, now: Instant) -> Option<Duration> {
    let quiet_at = person? + AT_WORK;
    let until = quiet_at.min(asked + PUT_OFF);
    until.checked_duration_since(now).filter(|left| !left.is_zero())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    /// @covers PERF-ROUNDS-01
    #[test]
    fn two_rounds_never_run_together() {
        let (inside, most) = (AtomicUsize::new(0), AtomicUsize::new(0));
        std::thread::scope(|scope| {
            for _ in 0..6 {
                scope.spawn(|| {
                    let _turn = turn();
                    most.fetch_max(inside.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(15));
                    inside.fetch_sub(1, Ordering::SeqCst);
                });
            }
        });
        assert_eq!(most.load(Ordering::SeqCst), 1);
    }

    /// Whoever asks again at once, as the sweep does, goes behind who was already waiting, and a
    /// round that panics leaves the line to the next.
    /// @covers PERF-ROUNDS-01
    #[test]
    fn a_round_in_line_is_not_overtaken_nor_stopped_by_one_that_falls() {
        static OWN: Line = Line::new();
        let order = Mutex::new(Vec::new());
        std::thread::scope(|scope| {
            let first = OWN.wait();
            let audit = scope.spawn(|| {
                let _turn = OWN.wait();
                lock(&order).push("audit");
                std::panic::resume_unwind(Box::new("the round falls"));
            });
            while lock(&OWN.numbers).0 < 2 {
                std::thread::yield_now();
            }
            drop(first);
            let _again = OWN.wait();
            lock(&order).push("sweep");
            assert!(audit.join().is_err());
        });
        assert_eq!(*lock(&order), ["audit", "sweep"]);
    }

    /// @covers PERF-ROUNDS-01
    #[test]
    fn a_long_round_lets_who_waits_go_between_two_steps() {
        assert!(!give_way(), "a round outside the line has nothing to give");
        let order = Mutex::new(Vec::new());
        std::thread::scope(|scope| {
            let (inside, told) = std::sync::mpsc::channel();
            let order = &order;
            let long = move || {
                in_turns(|| {
                    inside.send(()).expect("the other listens");
                    for _ in 0..100 {
                        std::thread::sleep(Duration::from_millis(5));
                        give_way();
                    }
                    lock(order).push("long");
                });
            };
            scope.spawn(long);
            told.recv().expect("the long round starts");
            let _turn = turn();
            lock(order).push("short");
        });
        assert_eq!(*lock(&order), ["short", "long"]);
    }

    /// @covers PERF-ROUNDS-01
    #[test]
    fn a_round_waits_for_the_person_but_not_for_ever() {
        let asked = Instant::now();
        let at = |seconds: u64| asked + Duration::from_secs(seconds);
        assert_eq!(put_off(None, asked, asked), None);
        assert_eq!(put_off(Some(asked), asked, at(5)), Some(AT_WORK - Duration::from_secs(5)));
        assert_eq!(put_off(Some(asked), asked, at(20)), None);
        // At work the whole time: the round goes all the same.
        assert_eq!(put_off(Some(at(599)), asked, at(600)), None);
    }
}
