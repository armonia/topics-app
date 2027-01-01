//! Heavy rounds nobody waits for: removing old checkouts, judging folders and branches,
//! auditing what has landed. Each has its own clock, and the clocks used to meet: at every
//! start, and now and then later, several ran together and the server was slow for whoever
//! was using it. Here they go one at a time, and not while a person is at work.

use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// A person who did something this recently is still at it.
const AT_WORK: Duration = Duration::from_secs(20);
/// A round is put off this long at most: a day of work must not leave the disk to fill.
const PUT_OFF: Duration = Duration::from_secs(10 * 60);

static LANE: Mutex<()> = Mutex::new(());
static PERSON: Mutex<Option<Instant>> = Mutex::new(None);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The turn of one round, until it is dropped. Never ask for another while holding one.
pub struct Turn(#[allow(dead_code)] MutexGuard<'static, ()>);

/// Waits for the round before this one, then for the person to pause. It blocks: for a thread
/// of its own, never for a task of the runtime.
pub fn turn() -> Turn {
    let lane = lock(&LANE);
    let asked = Instant::now();
    loop {
        // Let go before the wait: whoever acts meanwhile has to write here.
        let person = *lock(&PERSON);
        let Some(wait) = put_off(person, asked, Instant::now()) else { return Turn(lane) };
        std::thread::sleep(wait);
    }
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
