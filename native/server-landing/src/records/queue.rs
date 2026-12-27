//! `landing-queue.ts`: a land asked for is never lost. One lane per project,
//! since every merge touches the same checkout; each land has a ticket that can
//! be asked for long after the request is over, and one that fails closes its own
//! ticket and lets the lane go on.

use std::collections::{HashMap, VecDeque};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};

use topics_server_core::js;

use crate::api::{LandOutcome, LandingPhase, LandingTicket};

/// How a land ended, when its job can tell.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LandResult {
    pub outcome: Option<LandOutcome>,
    pub reason: Option<String>,
}

type Job = Box<dyn FnOnce() -> Result<Option<LandResult>, String> + Send>;
type Clock = dyn Fn() -> String + Send + Sync;

struct Entry {
    number: u64,
    lane: String,
    ticket: Mutex<LandingTicket>,
}

impl Entry {
    fn ticket(&self) -> MutexGuard<'_, LandingTicket> {
        self.ticket.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

struct Queued {
    entry: Arc<Entry>,
    /// Taken when it starts.
    job: Option<Job>,
}

#[derive(Default)]
struct State {
    /// By lane, in order: the first one is running.
    lanes: HashMap<String, VecDeque<Queued>>,
    /// The last ticket of each card.
    entries: HashMap<String, Arc<Entry>>,
    /// Cards whose ticket closed, oldest first.
    history: VecDeque<String>,
    count: u64,
}

struct Inner {
    state: Mutex<State>,
    settled: Condvar,
    now: Box<Clock>,
    /// How many closed tickets can still be asked for.
    history_cap: usize,
}

#[derive(Clone)]
pub struct LandingQueue(Arc<Inner>);

impl Default for LandingQueue {
    fn default() -> Self {
        Self::new(200, || js::iso_time(js::now_ms()))
    }
}

fn is_open(ticket: &LandingTicket) -> bool {
    matches!(ticket.phase, LandingPhase::Queued | LandingPhase::Running)
}

impl State {
    fn snapshot(&self, entry: &Entry) -> LandingTicket {
        let ahead = self
            .lanes
            .get(&entry.lane)
            .and_then(|lane| lane.iter().position(|q| q.entry.number == entry.number))
            .unwrap_or(0);
        LandingTicket {
            ahead,
            ..entry.ticket().clone()
        }
    }

    fn of(&self, task: &str) -> Option<LandingTicket> {
        self.entries.get(task).map(|entry| self.snapshot(entry))
    }

    /// Forgets the oldest closed tickets past the cap, never an open one: a card
    /// landing again would lose the very outcome it waits for.
    fn retire(&mut self, task: &str, cap: usize) {
        self.history.push_back(task.to_string());
        while self.history.len() > cap {
            let Some(old) = self.history.pop_front().filter(|old| old != task) else {
                continue;
            };
            if self
                .entries
                .get(&old)
                .is_some_and(|entry| !is_open(&entry.ticket()))
            {
                self.entries.remove(&old);
            }
        }
    }
}

impl LandingQueue {
    pub fn new(history_cap: usize, now: impl Fn() -> String + Send + Sync + 'static) -> Self {
        Self(Arc::new(Inner {
            state: Mutex::default(),
            settled: Condvar::new(),
            now: Box::new(now),
            history_cap,
        }))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Puts the land of `task` at the end of `lane` and returns at once. A card
    /// already queued or running gets the ticket it has: two clicks are one land.
    pub fn enqueue(
        &self,
        lane: &str,
        task: &str,
        run: impl FnOnce() -> Result<Option<LandResult>, String> + Send + 'static,
    ) -> LandingTicket {
        let mut state = self.state();
        if let Some(open) = state.of(task).filter(is_open) {
            return open;
        }
        state.count += 1;
        let entry = Arc::new(Entry {
            number: state.count,
            lane: lane.to_string(),
            ticket: Mutex::new(LandingTicket {
                task_id: task.to_string(),
                phase: LandingPhase::Queued,
                ahead: 0,
                queued_at: (self.0.now)(),
                settled_at: None,
                error: None,
                outcome: None,
                reason: None,
            }),
        });
        state.entries.insert(task.to_string(), entry.clone());
        state
            .lanes
            .entry(lane.to_string())
            .or_default()
            .push_back(Queued {
                entry: entry.clone(),
                job: Some(Box::new(run)),
            });
        let ticket = state.snapshot(&entry);
        let starts = ticket.ahead == 0;
        drop(state);
        if starts {
            let (queue, name) = (self.clone(), lane.to_string());
            if std::thread::Builder::new()
                .name("landing".into())
                .spawn(move || queue.drain(&name))
                .is_err()
            {
                // No thread to be had: late is better than lost.
                self.drain(lane);
            }
        }
        ticket
    }

    /// Runs the jobs of a lane one at a time, until it is empty.
    fn drain(&self, lane: &str) {
        loop {
            let mut state = self.state();
            let Some(first) = state.lanes.get_mut(lane).and_then(VecDeque::front_mut) else {
                return;
            };
            let (entry, job) = (first.entry.clone(), first.job.take());
            entry.ticket().phase = LandingPhase::Running;
            drop(state);

            let ended = catch_unwind(AssertUnwindSafe(|| job.map_or(Ok(None), |run| run())))
                .unwrap_or_else(|panic| {
                    let said = panic
                        .downcast_ref::<&str>()
                        .map(|s| s.to_string())
                        .or_else(|| panic.downcast_ref::<String>().cloned());
                    Err(said.unwrap_or_else(|| "panic".into()))
                });
            let at = (self.0.now)();
            let mut state = self.state();
            let mut ticket = entry.ticket();
            match ended {
                Ok(result) => {
                    let result = result.unwrap_or_default();
                    (ticket.phase, ticket.outcome, ticket.reason) =
                        (LandingPhase::Settled, result.outcome, result.reason);
                }
                Err(why) => {
                    eprintln!("[landing-queue] land fallito per {}: {why}", ticket.task_id); // allow-italian: line of the server log
                    (ticket.phase, ticket.error) = (LandingPhase::Failed, Some(why));
                }
            }
            ticket.settled_at = Some(at);
            let task = ticket.task_id.clone();
            drop(ticket);
            // Same lock as the pop: a land arriving now finds the lane empty and starts it.
            let empty = state.lanes.get_mut(lane).is_none_or(|jobs| {
                jobs.pop_front();
                jobs.is_empty()
            });
            if empty {
                state.lanes.remove(lane);
            }
            state.retire(&task, self.0.history_cap);
            drop(state);
            self.0.settled.notify_all();
            if empty {
                return;
            }
        }
    }

    /// The last ticket of the card, closed ones included.
    pub fn status(&self, task: &str) -> Option<LandingTicket> {
        self.state().of(task)
    }

    /// Waits for the land under way of this card. `None` when there never was one.
    pub fn when_settled(&self, task: &str) -> Option<LandingTicket> {
        let mut state = self.state();
        // The ticket under way now, even if the card lands again meanwhile.
        let entry = state.entries.get(task)?.clone();
        loop {
            let ticket = state.snapshot(&entry);
            if !is_open(&ticket) {
                return Some(ticket);
            }
            state = self
                .0
                .settled
                .wait(state)
                .unwrap_or_else(PoisonError::into_inner);
        }
    }

    /// Lands queued on a lane, the running one included.
    pub fn pending(&self, lane: &str) -> usize {
        self.state().lanes.get(lane).map_or(0, VecDeque::len)
    }

    /// Lands queued or running on every lane: what a restart must wait for.
    pub fn in_flight(&self) -> usize {
        self.state().lanes.values().map(VecDeque::len).sum()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::time::Duration;

    /// A job that waits for its sender.
    fn gate() -> (
        mpsc::Sender<()>,
        impl FnOnce() -> Result<Option<LandResult>, String> + Send + 'static,
    ) {
        let (open, wait) = mpsc::channel();
        (open, move || {
            let _ = wait.recv();
            Ok(None)
        })
    }

    #[test]
    fn a_burst_loses_nobody_and_two_lands_never_overlap() {
        let queue = LandingQueue::default();
        let (live, peak, order) = (
            Arc::new(AtomicUsize::new(0)),
            Arc::new(AtomicUsize::new(0)),
            Arc::new(Mutex::new(vec![])),
        );
        for i in 0..20 {
            let (live, peak, order) = (live.clone(), peak.clone(), order.clone());
            queue.enqueue("repo", &format!("t{i}"), move || {
                peak.fetch_max(live.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(2));
                order.lock().unwrap().push(i);
                live.fetch_sub(1, Ordering::SeqCst);
                Ok(None)
            });
        }
        for i in 0..20 {
            assert_eq!(
                queue.when_settled(&format!("t{i}")).unwrap().phase,
                LandingPhase::Settled
            );
        }
        assert_eq!(peak.load(Ordering::SeqCst), 1);
        assert_eq!(*order.lock().unwrap(), (0..20).collect::<Vec<_>>());
        assert_eq!(queue.in_flight(), 0);
    }

    #[test]
    fn two_clicks_are_one_land_and_lanes_do_not_block_each_other() {
        let queue = LandingQueue::default();
        let (open, job) = gate();
        assert_eq!(queue.enqueue("a", "one", job).ahead, 0);
        assert_eq!(queue.enqueue("a", "two", || Ok(None)).ahead, 1);
        let again = queue.enqueue("a", "two", || panic!("a second land of the same card"));
        assert_eq!(
            (again.ahead, queue.pending("a"), queue.in_flight()),
            (1, 2, 2)
        );
        queue.enqueue("b", "other", || Ok(None));
        assert_eq!(
            queue.when_settled("other").unwrap().phase,
            LandingPhase::Settled
        );
        open.send(()).unwrap();
        assert_eq!(
            queue.when_settled("two").unwrap().phase,
            LandingPhase::Settled
        );
        assert_eq!(
            (
                queue.pending("a"),
                queue.status("never"),
                queue.when_settled("never")
            ),
            (0, None, None)
        );
    }

    #[test]
    fn a_land_that_fails_or_panics_closes_its_own_ticket_only() {
        let queue = LandingQueue::default();
        queue.enqueue("a", "fails", || Err("git died".into()));
        queue.enqueue("a", "panics", || panic!("boom"));
        queue.enqueue("a", "lands", || {
            Ok(Some(LandResult {
                outcome: Some(LandOutcome::Unlanded),
                reason: Some("conflict".into()),
            }))
        });
        let last = queue.when_settled("lands").unwrap();
        assert_eq!(
            (last.outcome, last.reason.as_deref()),
            (Some(LandOutcome::Unlanded), Some("conflict"))
        );
        assert_eq!(
            queue.status("fails").unwrap().error.as_deref(),
            Some("git died")
        );
        assert_eq!(
            queue.status("panics").unwrap().error.as_deref(),
            Some("boom")
        );
    }

    #[test]
    fn closed_tickets_are_forgotten_past_the_cap_but_never_an_open_one() {
        let queue = LandingQueue::new(2, String::new);
        for task in ["a", "b"] {
            queue.enqueue("l", task, || Ok(None));
            queue.when_settled(task);
        }
        let (open, job) = gate();
        queue.enqueue("other", "a", job);
        for task in ["c", "d"] {
            queue.enqueue("l", task, || Ok(None));
            queue.when_settled(task);
        }
        assert!(is_open(&queue.status("a").unwrap()));
        assert_eq!(queue.status("b"), None);
        open.send(()).unwrap();
        assert_eq!(
            queue.when_settled("a").unwrap().phase,
            LandingPhase::Settled
        );
    }
}
