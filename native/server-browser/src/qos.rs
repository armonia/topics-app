//! THE ONE PIECE OF AN AGENT'S WORK THE PRIORITY GOVERNOR COULD NOT COVER
//! (`server/lib/browser-qos.ts`, KANBAN-78).
//!
//! Everything Topics runs for an agent is demoted at spawn time, and that is
//! enough for a process born for one owner. The headless Chromium is not one of
//! those: there is ONE for the whole server, the agents drive it through their
//! browser tools, and the browser panes of whoever uses the app drive the very
//! same process. `nice` is the wrong knob on macOS (a process cannot take its
//! own nice back without root); the QoS band goes both ways. So it is toggled on
//! every event that can change WHO is using the browser, and only when the
//! verdict actually moves.
//!
//! This is the state and the transition; the rule and the toggle are
//! `browser_should_be_background` and `set_background_tree` of
//! `topics_server_shared::server::low_priority`. Bun reads the pid back from the
//! process table; here the engine holds the process and says it.

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};

use tokio::sync::{mpsc, oneshot};

use crate::cdp::lock;

pub type PidFuture = Pin<Box<dyn Future<Output = Option<u32>> + Send>>;

pub struct QosDeps {
    /// May the browser go to the background, given who is using it now?
    pub wanted: Box<dyn Fn() -> bool + Send + Sync>,
    /// The browser process, or `None` while there is none here.
    pub browser_pid: Box<dyn Fn() -> PidFuture + Send + Sync>,
    /// The toggle on the whole process tree; the pids it touched. Blocking.
    pub apply: Arc<dyn Fn(i64, bool) -> Result<Vec<i64>, String> + Send + Sync>,
    pub log: Box<dyn Fn(String) + Send + Sync>,
}

enum Job {
    Move { on: bool, reason: String },
    Settled(oneshot::Sender<()>),
}

/// What the browser is set to right now; `None`: unknown, never set.
type Band = Arc<Mutex<Option<bool>>>;

pub struct QosGovernor {
    deps: Arc<QosDeps>,
    band: Band,
    /// One worker: two verdicts in a row must not race on one tree.
    queue: OnceLock<mpsc::UnboundedSender<Job>>,
}

async fn work(deps: Arc<QosDeps>, band: Band, mut jobs: mpsc::UnboundedReceiver<Job>) {
    while let Some(job) = jobs.recv().await {
        let (on, reason) = match job {
            Job::Move { on, reason } => (on, reason),
            Job::Settled(done) => {
                let _ = done.send(());
                continue;
            }
        };
        // No process to move: leave the band unknown so the next event retries
        // instead of believing a toggle that never happened.
        let Some(pid) = (deps.browser_pid)().await.filter(|pid| *pid > 0) else {
            *lock(&band) = None;
            continue;
        };
        let apply = deps.apply.clone();
        let touched = tokio::task::spawn_blocking(move || apply(i64::from(pid), on)).await.map_err(|e| e.to_string()).and_then(|done| done);
        match touched {
            // One line per TRANSITION: this runs on every context create and destroy.
            Ok(touched) => (deps.log)(format!(
                "[BrowserService] Chromium QoS: {} ({reason}; pid {pid} + {} child process(es))",
                if on { "background" } else { "foreground" },
                touched.len().saturating_sub(1),
            )),
            Err(error) => {
                *lock(&band) = None;
                eprintln!("[BrowserService] QoS toggle failed: {error}");
            }
        }
    }
}

impl QosGovernor {
    pub fn new(deps: QosDeps) -> Self {
        Self { deps: Arc::new(deps), band: Arc::default(), queue: OnceLock::new() }
    }

    /// The worker starts with the first verdict, on the runtime of its caller.
    fn queue(&self) -> Option<&mpsc::UnboundedSender<Job>> {
        if self.queue.get().is_none() {
            let runtime = tokio::runtime::Handle::try_current().ok()?;
            self.queue.get_or_init(|| {
                let (tx, rx) = mpsc::unbounded_channel();
                runtime.spawn(work(self.deps.clone(), self.band.clone(), rx));
                tx
            });
        }
        self.queue.get()
    }

    /// Recompute and, only if the verdict moved, toggle the band.
    pub fn refresh(&self, reason: &str) {
        let wanted = (self.deps.wanted)();
        let Some(queue) = self.queue() else { return };
        let mut band = lock(&self.band);
        if *band == Some(wanted) {
            return;
        }
        *band = Some(wanted);
        let _ = queue.send(Job::Move { on: wanted, reason: reason.to_owned() });
    }

    /// The process the band belonged to is gone: decide from scratch next time.
    pub fn reset(&self) {
        *lock(&self.band) = None;
    }

    /// Resolves when the toggles asked so far are done (tests).
    pub async fn settled(&self) {
        let Some(queue) = self.queue.get() else { return };
        let (done, told) = oneshot::channel();
        if queue.send(Job::Settled(done)).is_ok() {
            let _ = told.await;
        }
    }
}

#[cfg(test)]
mod tests {
    //! The cases of `browser-qos.test.ts`: when the band moves, when it must NOT
    //! move, and what happens when the process cannot be found. The rule (who is
    //! an agent) is tested with `low_priority`; here the state machine around it.
    use super::*;

    #[derive(Clone, Default)]
    struct Seen {
        background: Arc<Mutex<bool>>,
        applied: Arc<Mutex<Vec<(i64, bool)>>>,
        lines: Arc<Mutex<Vec<String>>>,
    }

    fn harness(pid: Option<u32>) -> (QosGovernor, Seen) {
        let seen = Seen::default();
        let (wanted, applied, lines) = (seen.background.clone(), seen.applied.clone(), seen.lines.clone());
        let governor = QosGovernor::new(QosDeps {
            wanted: Box::new(move || *lock(&wanted)),
            browser_pid: Box::new(move || Box::pin(async move { pid })),
            apply: Arc::new(move |p, on| {
                lock(&applied).push((p, on));
                Ok(vec![p, p + 1])
            }),
            log: Box::new(move |line| lock(&lines).push(line)),
        });
        (governor, seen)
    }

    async fn ask(governor: &QosGovernor, seen: &Seen, background: bool, reason: &str) {
        *lock(&seen.background) = background;
        governor.refresh(reason);
        governor.settled().await;
    }

    #[tokio::test]
    async fn agents_only_go_to_the_background_once_with_one_line() {
        let (governor, seen) = harness(Some(100));
        ask(&governor, &seen, true, "context created: a").await;
        assert_eq!(*lock(&seen.applied), [(100, true)]);
        let lines = lock(&seen.lines).clone();
        assert_eq!(lines, ["[BrowserService] Chromium QoS: background (context created: a; pid 100 + 1 child process(es))"]);
    }

    #[tokio::test]
    async fn a_verdict_that_did_not_move_does_and_says_nothing() {
        let (governor, seen) = harness(Some(100));
        for reason in ["first", "sweep", "sweep"] {
            ask(&governor, &seen, true, reason).await;
        }
        assert_eq!((lock(&seen.applied).len(), lock(&seen.lines).len()), (1, 1));
    }

    #[tokio::test]
    async fn a_person_arrives_then_leaves() {
        let (governor, seen) = harness(Some(100));
        for (background, reason) in [(true, "agent opened a context"), (false, "viewer joined"), (true, "viewer left")] {
            ask(&governor, &seen, background, reason).await;
        }
        assert_eq!(lock(&seen.applied).iter().map(|a| a.1).collect::<Vec<_>>(), [true, false, true]);
        assert_eq!(lock(&seen.lines).iter().map(|l| l.contains("background")).collect::<Vec<_>>(), [true, false, true]);
    }

    #[tokio::test]
    async fn with_no_process_nothing_is_claimed_and_the_next_event_tries_again() {
        let (governor, seen) = harness(None);
        ask(&governor, &seen, true, "launch").await;
        assert!(lock(&seen.applied).is_empty() && lock(&seen.lines).is_empty());
        assert_eq!(*lock(&governor.band), None);
    }

    #[tokio::test]
    async fn after_a_relaunch_the_band_is_decided_from_scratch() {
        let (governor, seen) = harness(Some(100));
        ask(&governor, &seen, true, "launch").await;
        governor.reset();
        ask(&governor, &seen, true, "launch again").await;
        assert_eq!(*lock(&seen.applied), [(100, true), (100, true)]);
    }
}
