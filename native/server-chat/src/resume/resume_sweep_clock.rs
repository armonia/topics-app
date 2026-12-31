//! `server/lib/resume-sweep-clock.ts`: when the resume sweep runs outside the
//! boot. One thread: a periodic sweep chained to the previous one, and one
//! pending nudge at a time.

use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

pub const RESUME_SWEEP: Duration = Duration::from_secs(5 * 60);
pub const RESUME_NUDGE: Duration = Duration::from_secs(20);

#[derive(Default)]
struct Clock {
    nudge_at: Option<Instant>,
    tick_at: Option<Instant>,
    stopped: bool,
}

struct Shared {
    clock: Mutex<Clock>,
    changed: Condvar,
    nudge: Duration,
    period: Duration,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, Clock> {
        self.clock.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

#[derive(Clone)]
pub struct ResumeSweepClock(Arc<Shared>);

impl ResumeSweepClock {
    pub fn new(period: Duration, nudge: Duration, mut sweep: impl FnMut() + Send + 'static) -> Self {
        let shared = Arc::new(Shared { clock: Mutex::default(), changed: Condvar::new(), nudge, period });
        let thread = shared.clone();
        std::thread::Builder::new().name("resume-clock".into()).spawn(move || loop {
            let mut clock = thread.lock();
            if clock.stopped {
                return;
            }
            let now = Instant::now();
            let periodic = clock.tick_at.is_some_and(|at| at <= now);
            let nudged = clock.nudge_at.is_some_and(|at| at <= now);
            if periodic || nudged {
                if nudged {
                    clock.nudge_at = None;
                }
                if periodic {
                    clock.tick_at = None;
                }
                drop(clock);
                // A sweep that panics must not stop the clock.
                if std::panic::catch_unwind(std::panic::AssertUnwindSafe(&mut sweep)).is_err() {
                    eprintln!("[ripresa] sweep failed");
                }
                if periodic {
                    thread.lock().tick_at = Some(Instant::now() + thread.period);
                }
                continue;
            }
            let next = [clock.nudge_at, clock.tick_at].into_iter().flatten().min();
            match next {
                Some(at) => drop(thread.changed.wait_timeout(clock, at.saturating_duration_since(now))),
                None => drop(thread.changed.wait(clock)),
            }
        }).expect("a thread starts");
        Self(shared)
    }

    /// Runs the sweep within the nudge delay unless one is already pending.
    pub fn nudge(&self) {
        let mut clock = self.0.lock();
        if clock.nudge_at.is_none() && !clock.stopped {
            clock.nudge_at = Some(Instant::now() + self.0.nudge);
            self.0.changed.notify_all();
        }
    }

    /// Begins the periodic sweep, a period from now.
    pub fn start(&self) {
        let mut clock = self.0.lock();
        if !clock.stopped {
            clock.tick_at = Some(Instant::now() + self.0.period);
            self.0.changed.notify_all();
        }
    }

    pub fn stop(&self) {
        let mut clock = self.0.lock();
        *clock = Clock { stopped: true, ..Clock::default() };
        self.0.changed.notify_all();
    }
}

static LIVE: Mutex<Option<ResumeSweepClock>> = Mutex::new(None);

/// The boot names the clock whose sweep resends cut turns.
pub fn register_resume_nudge(clock: Option<ResumeSweepClock>) {
    *LIVE.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = clock;
}

/// Asks the live sweep to run early; nothing in a process that runs no sweep.
pub fn nudge_resume_soon() {
    if let Some(clock) = LIVE.lock().unwrap_or_else(std::sync::PoisonError::into_inner).as_ref() {
        clock.nudge();
    }
}
