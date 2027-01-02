//! How long a brake may hold one command: never longer than it has been let run, and a
//! minute is always allowed.
//!
//! What counts is the time since it began less the time it was held, not its age alone. Time
//! spent waiting, in a queue or for the network, counts as run: the time of the processor
//! would tell them apart, and nobody reads it here yet. One that weighs is held again as soon
//! as it has run for as long as it was held, so the computer gets its rest from who loads it,
//! and a command of ten seconds does not wait for minutes. Both brakes of the processor write
//! here, the budget and the heat: what one has asked the other does not ask again. The freezer
//! of the memory has its own rules: there a command that has just begun may be the one that
//! fills it.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use super::governor::FreezableRun;
use super::util::lock;

/// Asked of whoever has worked less. Five seconds short of the minute promised: on a loaded
/// computer a signal takes its time.
pub const SHORT_HOLD_MS: f64 = 55_000.0;
/// A start is told apart from the next owner of its pid; on Linux it moves with the clock.
const SAME_START_MS: f64 = 5_000.0;
const FORGOTTEN_AFTER_MS: f64 = 24.0 * 3_600_000.0;

struct Held {
    started_at: f64,
    ms: f64,
    at: f64,
}

static HELD: LazyLock<Mutex<HashMap<i32, Held>>> = LazyLock::new(Mutex::default);

/// For how long it has been held so far.
pub(super) fn held_ms(run: &FreezableRun) -> f64 {
    let held = lock(&HELD);
    held.get(&run.pid).filter(|h| (h.started_at - run.started_at).abs() <= SAME_START_MS).map_or(0.0, |h| h.ms)
}

/// Written as a command goes on.
pub(super) fn note_held(run: &FreezableRun, ms: f64, now: f64) {
    let before = held_ms(run);
    let mut held = lock(&HELD);
    held.retain(|_, h| now - h.at < FORGOTTEN_AFTER_MS);
    held.insert(run.pid, Held { started_at: run.started_at, ms: before + ms.max(0.0), at: now });
}

/// For how long it may be held now, `full` at most. Nobody knows when it began: `full`.
pub(super) fn longest_hold(run: &FreezableRun, now: f64, full: f64) -> f64 {
    if run.started_at <= 0.0 {
        return full;
    }
    let held = held_ms(run);
    let worked = (now - run.started_at - held).max(0.0);
    full.min(worked.max(SHORT_HOLD_MS) - held)
}

/// A hold of a few seconds cools nothing: it waits until it is worth one.
pub(super) fn may_hold(run: &FreezableRun, now: f64) -> bool {
    longest_hold(run, now, f64::INFINITY) >= SHORT_HOLD_MS
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::sync::Arc;

    use super::super::governor::{BudgetGovernor, Signal};
    use super::super::heat::HeatRow;
    use super::super::ports::GovernorHost;
    use super::*;

    const SECOND: f64 = 1_000.0;
    const MINUTE: f64 = 60.0 * SECOND;
    const NOON: f64 = 1_800_000_000_000.0;

    struct Job {
        pid: i32,
        started_at: f64,
        /// How much it has to work before it ends.
        needs: f64,
        worked: f64,
        held: Vec<f64>,
    }

    impl Job {
        fn runs(&self, now: f64) -> bool {
            self.started_at <= now && self.worked < self.needs
        }
    }

    struct Loaded {
        now: f64,
        jobs: Vec<Job>,
        stopped: HashSet<i32>,
        /// How many were held at each beat.
        at_once: Vec<usize>,
        log: Vec<String>,
    }

    /// A computer over its budget all the time, whoever is stopped.
    struct Machine(Mutex<Loaded>);

    impl GovernorHost for Machine {
        fn now_ms(&self) -> f64 {
            lock(&self.0).now
        }
        fn read(&self) -> Option<(f64, f64, Option<f64>)> {
            Some((0.9, 0.5, Some(lock(&self.0).now)))
        }
        fn signal_tree(&self, pid: i32, signal: Signal) -> Result<(), String> {
            let mut m = lock(&self.0);
            if signal == Signal::Stop {
                m.stopped.insert(pid);
                m.jobs.iter_mut().filter(|j| j.pid == pid).for_each(|j| j.held.push(0.0));
            } else {
                m.stopped.remove(&pid);
            }
            Ok(())
        }
        fn log(&self, message: &str) {
            lock(&self.0).log.push(message.into());
        }
        fn load_table(&self) -> Option<(Vec<HeatRow>, String)> {
            let busy = |j: &Job| HeatRow { pid: i64::from(j.pid), ppid: 1, pgid: i64::from(j.pid), command: "busy".into(), cpu_pct: 400.0 };
            let m = lock(&self.0);
            Some((m.jobs.iter().filter(|j| j.runs(m.now)).map(busy).collect(), String::new()))
        }
        fn agent_commands(&self) -> Option<Result<Vec<FreezableRun>, String>> {
            let m = lock(&self.0);
            let run = |j: &Job| FreezableRun { id: format!("cmd:{}", j.pid), pid: j.pid, name: "busy".into(), started_at: j.started_at, ..Default::default() };
            Some(Ok(m.jobs.iter().filter(|j| j.runs(m.now)).map(run).collect()))
        }
    }

    /// Runs the governor as the server does, a beat every ten seconds and a release when it is due.
    /// Each job: its pid, its age (less than zero: it has yet to begin) and the work it needs.
    fn under_load(jobs: Vec<(i32, f64, f64)>, lasts: f64) -> Loaded {
        let jobs = jobs.into_iter().map(|(pid, age, needs)| Job { pid, started_at: NOON - age, needs, worked: 0.0, held: Vec::new() }).collect();
        let machine = Arc::new(Machine(Mutex::new(Loaded { now: NOON, jobs, stopped: HashSet::new(), at_once: Vec::new(), log: Vec::new() })));
        let governor = BudgetGovernor::new(machine.clone());
        let mut beat = NOON;
        while beat < NOON + lasts {
            let due = governor.release_in().map(|ms| ms + machine.now_ms()).filter(|at| *at < beat);
            {
                let m = &mut *lock(&machine.0);
                let passed = due.unwrap_or(beat) - m.now;
                m.now += passed;
                for job in &mut m.jobs {
                    if job.started_at > m.now - passed {
                        continue;
                    }
                    if !m.stopped.contains(&job.pid) {
                        job.worked += passed;
                    } else if let Some(held) = job.held.last_mut() {
                        *held += passed;
                    }
                }
            }
            if due.is_some() {
                governor.release_due();
            } else {
                governor.sample_once();
                let m = &mut *lock(&machine.0);
                m.at_once.push(m.stopped.len());
                beat += 10.0 * SECOND;
            }
        }
        drop(governor);
        Arc::into_inner(machine).expect("the governor is gone").0.into_inner().expect("whole")
    }

    /// The commands of the card: twelve seconds of work and four minutes stopped, sixty-six and
    /// almost eight. One that works less than a minute is not held for more than one.
    ///
    /// @covers PERF-HOLD-01
    #[test]
    fn a_command_of_a_few_seconds_is_not_stopped_for_minutes() {
        for (pid, needs) in [(61_001, 24.0 * SECOND), (61_002, 50.0 * SECOND), (61_003, 66.0 * SECOND)] {
            let end = under_load(vec![(pid, 0.0, needs)], 20.0 * MINUTE);
            let job = &end.jobs[0];
            assert!(job.worked >= needs, "{pid} never ended: worked {}, held {:?}", job.worked, job.held);
            assert!(!job.held.is_empty() && job.held.iter().sum::<f64>() <= MINUTE, "{pid} was held {:?}", job.held);
            assert!(end.log.iter().any(|line| line.contains("quanto ha lavorato")), "{:?}", end.log); // allow-italian: the log of the brake
        }
    }

    /// Short is who has worked little, not who has just begun: one that loads the computer is
    /// held again and again, for about half of its time, from its first minute.
    ///
    /// @covers PERF-HOLD-01
    #[test]
    fn a_heavy_command_that_has_just_begun_is_still_braked() {
        let end = under_load(vec![(62_001, 0.0, f64::INFINITY)], 10.0 * MINUTE);
        let (job, held) = (&end.jobs[0], end.jobs[0].held.iter().sum::<f64>());
        assert!(held >= 4.0 * MINUTE, "held {:?} in ten minutes of load", job.held);
        // And then left alone, as one held for four minutes at once.
        assert!(held < 5.0 * MINUTE, "held {:?}", job.held);
        assert!(held <= job.worked + MINUTE, "held {held} for {} of work", job.worked);
    }

    /// Ten long commands, and a short one that begins every ten seconds. One more is stopped every
    /// half a minute: the long ones first, which stay stopped for four, and the brake holds as many
    /// together as it did before the short ones were let go within a minute.
    ///
    /// @covers PERF-HOLD-01
    #[test]
    fn among_many_the_ones_that_may_wait_longest_are_stopped_first() {
        let long = (0..10).map(|i| (65_101 + i, 60.0 * MINUTE + f64::from(i), f64::INFINITY));
        let short = (0..24).map(|i| (65_201 + i, -10.0 * SECOND * f64::from(i), 50.0 * SECOND));
        let end = under_load(long.chain(short).collect(), 4.0 * MINUTE);
        let most = end.at_once.iter().max().copied().unwrap_or(0);
        assert!(most >= 7, "at most {most} held at once: {:?}", end.at_once);
        assert!(end.jobs.iter().filter(|j| j.pid > 65_200).all(|j| j.held.is_empty()), "a short one was stopped with long ones free");
    }

    /// One that has worked for long is held as before: four minutes at once, and then left alone.
    ///
    /// @covers PERF-HOLD-01
    #[test]
    fn a_long_command_is_held_as_before() {
        let end = under_load(vec![(63_001, 60.0 * MINUTE, f64::INFINITY)], 30.0 * MINUTE);
        assert_eq!(end.jobs[0].held, [4.0 * MINUTE]);
    }

    /// Two brakes on one command ask for one wait, and a pid that comes back owes nothing.
    ///
    /// @covers PERF-HOLD-01
    #[test]
    fn what_one_brake_has_asked_the_other_does_not() {
        let run = |started_at| FreezableRun { pid: 64_001, started_at, ..Default::default() };
        let now = NOON + 10.0 * SECOND;
        assert_eq!(longest_hold(&run(NOON), now, 10.0 * MINUTE), SHORT_HOLD_MS);
        note_held(&run(NOON), SHORT_HOLD_MS, now + SHORT_HOLD_MS);
        assert!(!may_hold(&run(NOON + SECOND), now + SHORT_HOLD_MS), "its start moved with the clock: the same one");
        assert!(may_hold(&run(NOON + MINUTE), now + SHORT_HOLD_MS), "another process with that pid");
        assert_eq!(longest_hold(&run(0.0), now, MINUTE), MINUTE, "nobody knows when it began");
    }
}
