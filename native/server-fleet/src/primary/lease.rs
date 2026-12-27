//! The primary lease (`primary-lease.ts`, MACHINE-26): who is the primary is
//! decided by one object in a bucket. Every check reads the two local clocks
//! again; no machine compares its time of day with another's.
//!
//! Not ported, because nothing outside the tests calls them: `checkEffect`,
//! `confirmOnStore`, `runCron`, `sendOnce`, `handOver`, `mayRunChannels`,
//! `withEffectTimeout`, `sendsToReview`.

use std::collections::HashSet;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use super::clocks::{system_clocks, ElapsedClocks};
use super::holder::process_nonce;
use super::store::{
    lease_config_from_env, Env, LeaseConfig, LeaseObject, LeaseRead, LeaseState, LeaseStore, LeaseWrite, S3LeaseStore, WriteCondition,
};
use crate::ports::primary::Secrets;

pub const LEASE_MS: f64 = 300_000.0;
pub const MARGIN_MS: f64 = 15_000.0;
/** how long an ETag must stay still before anybody else acts on it */
pub const WINDOW_MS: f64 = LEASE_MS + MARGIN_MS;
pub const CLOCK_DIVERGENCE_MS: f64 = 5_000.0;
pub const STORE_TIMEOUT_MS: u64 = 10_000;
pub const RENEW_EVERY_MS: f64 = 60_000.0;
pub const RENEW_RETRY_MS: f64 = 15_000.0;
pub const ALARM_AFTER_FAILED_RENEWALS: u32 = 2;
pub const TICK_MS: u64 = 5_000;
pub const BOOT_BACKOFF_MS: [f64; 7] = [1_000.0, 2_000.0, 4_000.0, 8_000.0, 16_000.0, 30_000.0, 60_000.0];
pub const MANUAL_WAY_OUT: &str = "stop the service on this server, then run `bun run primary claim --force` on another machine";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Starting,
    Holding,
    Resigned,
    Retired,
}

impl Phase {
    pub fn as_str(self) -> &'static str {
        match self {
            Phase::Starting => "starting",
            Phase::Holding => "holding",
            Phase::Resigned => "resigned",
            Phase::Retired => "retired",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Alarm {
    pub kind: &'static str,
    pub message: String,
}

#[derive(Debug, Clone, Copy)]
pub struct ClockMark {
    pub suspend_aware: f64,
    pub wall: f64,
}

pub fn mark_now(clocks: &dyn ElapsedClocks) -> ClockMark {
    ClockMark { suspend_aware: clocks.suspend_aware_ms(), wall: clocks.wall_ms() }
}

#[derive(Debug, Clone, Copy)]
pub struct Elapsed {
    /// The larger of the two clocks: what a holder counts its lease on.
    pub elapsed_ms: f64,
    /// The smaller: what a waiter counts its wait on.
    pub slowest_ms: f64,
    pub diverged: bool,
}

pub fn elapsed_since(clocks: &dyn ElapsedClocks, mark: ClockMark) -> Elapsed {
    let by_suspend = clocks.suspend_aware_ms() - mark.suspend_aware;
    let by_wall = clocks.wall_ms() - mark.wall;
    Elapsed { elapsed_ms: by_suspend.max(by_wall), slowest_ms: by_suspend.min(by_wall), diverged: (by_suspend - by_wall).abs() > CLOCK_DIVERGENCE_MS }
}

/// A wait for a still ETag is over: the window passed on both clocks.
pub fn window_passed(still: &Elapsed) -> bool {
    still.elapsed_ms >= WINDOW_MS && still.slowest_ms >= WINDOW_MS
}

pub struct StoreCall<T> {
    pub result: Result<T, String>,
    /// Taken once the answer is in.
    pub ended: ClockMark,
}

/// One call to the store under a deadline; an answer that took the whole
/// deadline or more counts as failed.
pub async fn call_store<T>(clocks: &dyn ElapsedClocks, timeout_ms: u64, run: impl Future<Output = Result<T, String>>) -> StoreCall<T> {
    let started = mark_now(clocks);
    let answered = tokio::time::timeout(Duration::from_millis(timeout_ms), run).await;
    let ended = mark_now(clocks);
    let result = match answered {
        Err(_) => Err("store timeout".to_string()),
        Ok(Ok(_)) if elapsed_since(clocks, started).elapsed_ms >= timeout_ms as f64 => Err("store answered after the timeout".to_string()),
        Ok(answer) => answer,
    };
    StoreCall { result, ended }
}

type Listener<T> = Option<Box<dyn Fn(&T) + Send + Sync>>;

pub struct LeaseDeps {
    /// `None` when the settings are incomplete: the lease is never held.
    pub store: Option<Arc<dyn LeaseStore>>,
    /// `None` on Windows: never valid, and the store is never touched.
    pub clocks: Option<Arc<dyn ElapsedClocks>>,
    pub machine_id: String,
    pub nonce: Option<String>,
    pub predecessor_nonce: Option<String>,
    pub on_alarm: Listener<Alarm>,
    pub on_acquired: Listener<i64>,
    pub on_retired: Listener<LeaseObject>,
    pub store_timeout_ms: u64,
    pub config_problem: Option<String>,
}

impl LeaseDeps {
    pub fn new(store: Option<Arc<dyn LeaseStore>>, clocks: Option<Arc<dyn ElapsedClocks>>, machine_id: impl Into<String>) -> Self {
        Self {
            store,
            clocks,
            machine_id: machine_id.into(),
            nonce: None,
            predecessor_nonce: None,
            on_alarm: None,
            on_acquired: None,
            on_retired: None,
            store_timeout_ms: STORE_TIMEOUT_MS,
            config_problem: None,
        }
    }
}

/// What a transition tells the outside, delivered once the state is unlocked.
enum Event {
    Alarm(Alarm),
    Acquired(i64),
    Retired(LeaseObject),
}

#[derive(Clone)]
struct Seen {
    etag: String,
    lease: LeaseObject,
}

struct State {
    phase: Phase,
    epoch: i64,
    seq: i64,
    etag: Option<String>,
    /// Start of the last successful renewal.
    mark: Option<ClockMark>,
    /// Sticky until a conditional renewal succeeds.
    diverged: bool,
    acquired_at: Option<f64>,
    valid_spans: Vec<(f64, f64)>,
    consecutive_failures: u32,
    next_renew_at: f64,
    boot_attempts: usize,
    next_boot_attempt_at: f64,
    override_: bool,
    healthy: Option<ClockMark>,
    last_seen: Option<Seen>,
    stale_watch: Option<(String, ClockMark)>,
    /// A take-over write never answered in time: it may have landed.
    unanswered: Option<(LeaseObject, ClockMark)>,
    alarmed: HashSet<&'static str>,
    events: Vec<Event>,
}

/// The holder side, from boot on. One per process.
pub struct PrimaryLease {
    deps: LeaseDeps,
    nonce: String,
    state: Mutex<State>,
    ticking: AtomicBool,
    timer: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl PrimaryLease {
    pub fn new(deps: LeaseDeps) -> Result<Self, String> {
        if deps.store_timeout_ms as f64 >= MARGIN_MS {
            return Err(format!("every asynchronous effect must time out below the {MARGIN_MS} ms margin"));
        }
        let nonce = deps.nonce.clone().unwrap_or_else(|| process_nonce().to_string());
        let state = State {
            phase: Phase::Starting,
            epoch: 0,
            seq: 0,
            etag: None,
            mark: None,
            diverged: false,
            acquired_at: None,
            valid_spans: Vec::new(),
            consecutive_failures: 0,
            next_renew_at: 0.0,
            boot_attempts: 0,
            next_boot_attempt_at: 0.0,
            override_: false,
            healthy: None,
            last_seen: None,
            stale_watch: None,
            unanswered: None,
            alarmed: HashSet::new(),
            events: Vec::new(),
        };
        Ok(Self { deps, nonce, state: Mutex::new(state), ticking: AtomicBool::new(false), timer: Mutex::new(None) })
    }

    /// A holder born from a finished transfer.
    pub fn from_transfer(deps: LeaseDeps, epoch: i64, seq: i64, etag: String, mark: ClockMark) -> Result<Self, String> {
        let lease = Self::new(deps)?;
        lease.with(|s| lease.become_holder(s, epoch, seq, etag, mark));
        Ok(lease)
    }

    pub fn nonce(&self) -> &str {
        &self.nonce
    }

    /// Runs a transition and then delivers what it said, in order.
    fn with<T>(&self, run: impl FnOnce(&mut State) -> T) -> T {
        let (answer, events) = {
            let mut s = lock(&self.state);
            let answer = run(&mut s);
            (answer, std::mem::take(&mut s.events))
        };
        for event in events {
            match event {
                Event::Alarm(a) => {
                    if let Some(f) = &self.deps.on_alarm {
                        f(&a)
                    }
                }
                Event::Acquired(epoch) => {
                    if let Some(f) = &self.deps.on_acquired {
                        f(&epoch)
                    }
                }
                Event::Retired(by) => {
                    if let Some(f) = &self.deps.on_retired {
                        f(&by)
                    }
                }
            }
        }
        answer
    }

    fn clocks(&self) -> Option<&dyn ElapsedClocks> {
        self.deps.clocks.as_deref()
    }

    fn remaining(&self, s: &mut State) -> f64 {
        let (Some(clocks), Phase::Holding, Some(mark)) = (self.clocks(), s.phase, s.mark) else { return 0.0 };
        let since = elapsed_since(clocks, mark);
        if since.diverged && !s.diverged {
            s.diverged = true;
            let now = clocks.suspend_aware_ms();
            for span in &mut s.valid_spans {
                span.1 = span.1.min(now);
            }
            s.next_renew_at = 0.0;
        }
        if s.diverged {
            return 0.0;
        }
        (LEASE_MS - since.elapsed_ms).max(0.0)
    }

    /// Lease time left now; 0 when not holding, expired or with clocks that disagree.
    pub fn remaining_ms(&self) -> f64 {
        self.with(|s| self.remaining(s))
    }

    /// True while this machine may act as the primary. Recomputed on every call.
    pub fn is_primary(&self) -> bool {
        self.with(|s| (s.override_ && s.phase == Phase::Starting) || self.remaining(s) > 0.0)
    }

    pub fn status(&self) -> serde_json::Value {
        self.with(|s| {
            let remaining = self.remaining(s);
            serde_json::json!({
                "phase": s.phase.as_str(), "epoch": s.epoch, "machineId": self.deps.machine_id,
                "remainingMs": remaining, "override": s.override_, "consecutiveFailures": s.consecutive_failures,
            })
        })
    }

    pub fn phase(&self) -> Phase {
        lock(&self.state).phase
    }

    /// "Write anyway", by hand only.
    pub fn write_anyway(&self) -> bool {
        self.with(|s| {
            let starting = s.phase == Phase::Starting;
            s.override_ |= starting;
            starting
        })
    }

    async fn read_store(&self, store: &dyn LeaseStore, clocks: &dyn ElapsedClocks) -> StoreCall<LeaseRead> {
        call_store(clocks, self.deps.store_timeout_ms, store.read()).await
    }

    async fn write_store(&self, store: &dyn LeaseStore, clocks: &dyn ElapsedClocks, lease: &LeaseObject, if_match: String) -> StoreCall<LeaseWrite> {
        call_store(clocks, self.deps.store_timeout_ms, store.write(lease, WriteCondition::IfMatch(if_match))).await
    }

    /// Ticks now and then every [`TICK_MS`] until [`PrimaryLease::stop`].
    pub fn start(self: &Arc<Self>) {
        let mut timer = lock(&self.timer);
        if timer.is_some() {
            return;
        }
        let lease = Arc::downgrade(self);
        *timer = Some(tokio::spawn(async move {
            let mut every = tokio::time::interval(Duration::from_millis(TICK_MS));
            loop {
                every.tick().await;
                let Some(lease) = lease.upgrade() else { break };
                lease.tick().await;
            }
        }));
    }

    pub fn stop(&self) {
        if let Some(timer) = lock(&self.timer).take() {
            timer.abort();
        }
    }

    /// One step of the loop. Never two at once.
    pub async fn tick(&self) {
        if self.ticking.swap(true, Ordering::SeqCst) {
            return;
        }
        // Released even if the task is aborted in the middle of a store call.
        struct Release<'a>(&'a AtomicBool);
        impl Drop for Release<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::SeqCst);
            }
        }
        let _release = Release(&self.ticking);
        let Some(clocks) = self.clocks() else {
            self.with(|s| alarm_once(s, "no_clock", "no clock that counts suspend on this machine: it never holds the lease".into()));
            return;
        };
        let Some(store) = self.deps.store.as_deref() else {
            let problem = self.deps.config_problem.as_deref().unwrap_or("unknown");
            self.with(|s| alarm_once(s, "config_broken", format!("the lease settings are incomplete ({problem}): writes stay held")));
            return;
        };
        match self.phase() {
            Phase::Starting => self.tick_starting(store, clocks).await,
            Phase::Holding => self.tick_holding(store, clocks).await,
            Phase::Resigned => self.tick_resigned(store, clocks).await,
            Phase::Retired => self.tick_retired(store, clocks).await,
        }
    }

    async fn tick_starting(&self, store: &dyn LeaseStore, clocks: &dyn ElapsedClocks) {
        if clocks.suspend_aware_ms() < lock(&self.state).next_boot_attempt_at {
            return;
        }
        let read = self.read_store(store, clocks).await.result;
        let renew = self.with(|s| {
            let (etag, lease) = match read {
                Err(error) => {
                    alarm_once(s, "unreachable_at_boot", format!("the lease store does not answer at boot ({error}): this server writes nothing by itself; retrying with backoff, \"write anyway\" is by hand only"));
                    boot_backoff(s, clocks);
                    return None;
                }
                Ok(LeaseRead::Missing) => {
                    alarm_once(s, "missing_object", "the lease object does not exist: a person creates it (`initializeLease`), this server writes nothing by itself".into());
                    boot_backoff(s, clocks);
                    return None;
                }
                Ok(LeaseRead::Found { etag, lease }) => (etag, lease),
            };
            s.override_ = false;
            if lease.machine_id != self.deps.machine_id || !self.is_own_nonce(lease.nonce.as_deref()) {
                self.retire(s, etag, lease);
                return None;
            }
            s.epoch = lease.epoch;
            s.seq = lease.seq;
            s.etag = Some(etag.clone());
            match lease.state {
                LeaseState::Resigned => {
                    s.phase = Phase::Resigned;
                    s.last_seen = Some(Seen { etag, lease });
                    s.healthy = None;
                    None
                }
                LeaseState::InProgress => {
                    // A transfer to this machine that a restart cut: the DB may be half restored.
                    s.phase = Phase::Retired;
                    let message = format!("the lease names this machine at epoch {} but the transfer never finished: a person decides", lease.epoch);
                    s.last_seen = Some(Seen { etag, lease });
                    alarm_once(s, "stalled_transfer", message);
                    None
                }
                LeaseState::Done => Some((etag, lease)),
            }
        });
        let Some((etag, lease)) = renew else { return };
        let mark = mark_now(clocks);
        let next = LeaseObject { seq: lease.seq + 1, nonce: Some(self.nonce.clone()), ..lease };
        let write = self.write_store(store, clocks, &next, etag).await.result;
        self.with(|s| match write {
            Err(_) => boot_backoff(s, clocks),
            Ok(LeaseWrite::Conflict) => s.next_boot_attempt_at = 0.0,
            Ok(LeaseWrite::Written { etag }) => self.become_holder(s, next.epoch, next.seq, etag, mark),
        });
    }

    async fn tick_holding(&self, store: &dyn LeaseStore, clocks: &dyn ElapsedClocks) {
        let due = self.with(|s| {
            self.remaining(s); // notes a divergence, if any, before deciding
            s.diverged || clocks.suspend_aware_ms() >= s.next_renew_at
        });
        if !due || !self.renew(store, clocks).await {
            return;
        }
        // Half-window rule: valid less than half of the last window, stop renewing.
        let half_lost = self.with(|s| {
            let now = clocks.suspend_aware_ms();
            s.acquired_at.is_some_and(|at| now - at >= WINDOW_MS) && valid_within(s, now - WINDOW_MS, now) < WINDOW_MS / 2.0
        });
        if half_lost {
            self.resign(store, clocks).await;
        }
    }

    /// True when the renewal failed (and this server still holds).
    async fn renew(&self, store: &dyn LeaseStore, clocks: &dyn ElapsedClocks) -> bool {
        let mark = mark_now(clocks);
        let (next, etag) = {
            let s = lock(&self.state);
            (self.own(s.epoch, LeaseState::Done, s.seq + 1), s.etag.clone().unwrap_or_default())
        };
        let written = self.write_store(store, clocks, &next, etag).await.result;
        match written {
            Ok(LeaseWrite::Written { etag }) => {
                self.with(|s| {
                    s.etag = Some(etag);
                    s.seq = next.seq;
                    s.mark = Some(mark);
                    s.diverged = false;
                    s.consecutive_failures = 0;
                    add_valid_span(s, mark.suspend_aware);
                    s.next_renew_at = mark.suspend_aware + RENEW_EVERY_MS;
                });
                return false;
            }
            Ok(LeaseWrite::Conflict) => {
                if let Ok(LeaseRead::Found { etag, lease }) = self.read_store(store, clocks).await.result {
                    let settled = self.with(|s| {
                        if self.is_own_landed_renewal(s, &lease) {
                            // A renewal of ours landed late: keep the old mark, renew on the new ETag.
                            s.etag = Some(etag);
                            s.seq = lease.seq;
                            s.next_renew_at = 0.0;
                            Some(true)
                        } else if !self.is_own_older_version(s, &lease) {
                            self.retire(s, etag, lease);
                            Some(false)
                        } else {
                            None
                        }
                    });
                    if let Some(failed) = settled {
                        return failed;
                    }
                }
            }
            Err(_) => {}
        }
        self.with(|s| {
            s.consecutive_failures += 1;
            s.next_renew_at = clocks.suspend_aware_ms() + RENEW_RETRY_MS;
            if s.consecutive_failures == ALARM_AFTER_FAILED_RENEWALS {
                alarm(s, "renewals_failing", format!("{} lease renewals failed in a row. Way out by hand: {MANUAL_WAY_OUT}", s.consecutive_failures));
            }
        });
        true
    }

    async fn resign(&self, store: &dyn LeaseStore, clocks: &dyn ElapsedClocks) {
        let (resigned, etag) = self.with(|s| {
            s.phase = Phase::Resigned;
            s.healthy = None;
            (self.own(s.epoch, LeaseState::Resigned, s.seq + 1), s.etag.clone().unwrap_or_default())
        });
        // Informative only: the ETag stays still whether this write lands or not.
        let written = self.write_store(store, clocks, &resigned, etag.clone()).await.result;
        self.with(|s| {
            let (etag, lease) = match written {
                Ok(LeaseWrite::Written { etag }) => {
                    s.seq = resigned.seq;
                    (etag, resigned)
                }
                _ => (etag, self.own(s.epoch, LeaseState::Done, s.seq)),
            };
            s.etag = Some(etag.clone());
            s.last_seen = Some(Seen { etag, lease });
            alarm(
                s,
                "resigned",
                format!(
                    "the lease was valid less than half of the last {} s: this server stopped renewing. Way out by hand: {MANUAL_WAY_OUT}",
                    (WINDOW_MS / 1000.0) as u64
                ),
            );
        });
    }

    /// Resumes by itself only after the store answered well for a whole window.
    async fn tick_resigned(&self, store: &dyn LeaseStore, clocks: &dyn ElapsedClocks) {
        let Some(seen) = lock(&self.state).last_seen.clone() else { return };
        let call = self.read_store(store, clocks).await;
        let take = self.with(|s| {
            let Ok(LeaseRead::Found { etag, lease }) = call.result else {
                s.healthy = None;
                return None;
            };
            if etag != seen.etag {
                if self.adopt_landed_take_over(s, &etag, &lease) {
                    return None;
                }
                // A late write of ours: still our object, follow it.
                if !self.is_mine(&lease) || lease.epoch != seen.lease.epoch || lease.seq <= seen.lease.seq {
                    self.retire(s, etag, lease);
                    return None;
                }
                s.etag = Some(etag.clone());
                s.seq = lease.seq;
                s.last_seen = Some(Seen { etag, lease });
            }
            let current = s.last_seen.clone()?;
            let Some(healthy) = s.healthy else {
                s.healthy = Some(call.ended);
                return None;
            };
            let streak = elapsed_since(clocks, healthy);
            if streak.diverged {
                s.healthy = Some(call.ended);
                return None;
            }
            window_passed(&streak).then_some(current)
        });
        if let Some(current) = take {
            let why = "the store answered well for a whole window".to_string();
            self.take_over(store, clocks, current.etag, current.lease.epoch + 1, current.lease.seq + 1, why).await;
        }
    }

    /// Retired: the only thing left is a transfer from this machine that stalled.
    async fn tick_retired(&self, store: &dyn LeaseStore, clocks: &dyn ElapsedClocks) {
        let Some(seen) = lock(&self.state).last_seen.clone() else { return };
        if seen.lease.state != LeaseState::InProgress
            || seen.lease.from.as_deref() != Some(&self.deps.machine_id)
            || !self.is_own_nonce(seen.lease.from_nonce.as_deref())
        {
            return;
        }
        let call = self.read_store(store, clocks).await;
        let stalled = self.with(|s| {
            let Ok(LeaseRead::Found { etag, lease }) = call.result else { return false };
            if etag != seen.etag {
                if self.adopt_landed_take_over(s, &etag, &lease) {
                    return false;
                }
                s.last_seen = Some(Seen { etag: etag.clone(), lease });
                s.stale_watch = Some((etag, call.ended));
                return false;
            }
            let since = match &s.stale_watch {
                Some((watched, since)) if *watched == seen.etag => *since,
                _ => {
                    s.stale_watch = Some((seen.etag.clone(), call.ended));
                    return false;
                }
            };
            let still = elapsed_since(clocks, since);
            if still.diverged {
                s.stale_watch = Some((seen.etag.clone(), call.ended));
                return false;
            }
            window_passed(&still)
        });
        if stalled {
            let why = format!("the transfer at epoch {} stalled", seen.lease.epoch);
            self.take_over(store, clocks, seen.etag, seen.lease.epoch + 1, seen.lease.seq + 1, why).await;
        }
    }

    async fn take_over(&self, store: &dyn LeaseStore, clocks: &dyn ElapsedClocks, if_match: String, epoch: i64, seq: i64, why: String) {
        let mark = mark_now(clocks);
        let next = self.own(epoch, LeaseState::Done, seq);
        let written = self.write_store(store, clocks, &next, if_match).await.result;
        let conflict = self.with(|s| match written {
            Err(_) => {
                s.healthy = None;
                s.unanswered = Some((next, mark));
                false
            }
            Ok(LeaseWrite::Conflict) => {
                s.unanswered = None;
                // Somebody moved the ETag: stay down.
                s.phase = Phase::Retired;
                s.last_seen = None;
                true
            }
            Ok(LeaseWrite::Written { etag }) => {
                s.unanswered = None;
                self.become_holder(s, epoch, seq, etag, mark);
                alarm(s, "resumed", format!("this server resumed the lease at epoch {epoch}: {why}"));
                false
            }
        });
        if conflict {
            if let Ok(LeaseRead::Found { etag, lease }) = self.read_store(store, clocks).await.result {
                self.with(|s| self.retire(s, etag, lease));
            }
        }
    }

    fn own(&self, epoch: i64, state: LeaseState, seq: i64) -> LeaseObject {
        LeaseObject { epoch, machine_id: self.deps.machine_id.clone(), state, seq, from: None, nonce: Some(self.nonce.clone()), from_nonce: None }
    }

    fn become_holder(&self, s: &mut State, epoch: i64, seq: i64, etag: String, mark: ClockMark) {
        s.phase = Phase::Holding;
        s.epoch = epoch;
        s.seq = seq;
        s.etag = Some(etag);
        s.mark = Some(mark);
        s.diverged = false;
        s.override_ = false;
        s.consecutive_failures = 0;
        s.acquired_at = Some(mark.suspend_aware);
        s.valid_spans.clear();
        add_valid_span(s, mark.suspend_aware);
        s.next_renew_at = mark.suspend_aware + RENEW_EVERY_MS;
        s.last_seen = None;
        s.stale_watch = None;
        s.events.push(Event::Acquired(epoch));
    }

    /// The object is exactly the take-over written without an answer: it landed.
    fn adopt_landed_take_over(&self, s: &mut State, etag: &str, lease: &LeaseObject) -> bool {
        let Some((sent, mark)) = &s.unanswered else { return false };
        if lease.machine_id != sent.machine_id
            || lease.nonce != sent.nonce
            || lease.epoch != sent.epoch
            || lease.seq != sent.seq
            || lease.state != sent.state
        {
            return false;
        }
        let mark = *mark;
        s.unanswered = None;
        self.become_holder(s, lease.epoch, lease.seq, etag.to_string(), mark);
        s.next_renew_at = 0.0;
        alarm(s, "resumed", format!("this server resumed the lease at epoch {}: its take-over landed after the deadline", lease.epoch));
        true
    }

    /// Same machine and same nonce: another process of this machine is a stranger.
    fn is_mine(&self, lease: &LeaseObject) -> bool {
        lease.machine_id == self.deps.machine_id && lease.nonce.as_deref() == Some(&self.nonce)
    }

    /// Ours, the previous process of this folder's, or written by hand (none).
    fn is_own_nonce(&self, nonce: Option<&str>) -> bool {
        match nonce {
            None => true,
            Some(n) => n == self.nonce || self.deps.predecessor_nonce.as_deref().is_some_and(|p| !p.is_empty() && p == n),
        }
    }

    fn is_own_older_version(&self, s: &State, lease: &LeaseObject) -> bool {
        self.is_mine(lease) && lease.epoch == s.epoch && lease.seq <= s.seq
    }

    fn is_own_landed_renewal(&self, s: &State, lease: &LeaseObject) -> bool {
        s.phase == Phase::Holding && self.is_mine(lease) && lease.epoch == s.epoch && lease.state == LeaseState::Done && lease.seq > s.seq
    }

    fn retire(&self, s: &mut State, etag: String, lease: LeaseObject) {
        s.phase = Phase::Retired;
        s.override_ = false;
        s.stale_watch = None;
        alarm(
            s,
            "retired",
            format!("the lease names {} at epoch {} ({}): this server is not the primary", lease.machine_id, lease.epoch, lease.state.as_str()),
        );
        s.events.push(Event::Retired(lease.clone()));
        s.last_seen = Some(Seen { etag, lease });
    }
}

impl Drop for PrimaryLease {
    fn drop(&mut self) {
        self.stop();
    }
}

fn alarm(s: &mut State, kind: &'static str, message: String) {
    s.events.push(Event::Alarm(Alarm { kind, message }));
}

fn alarm_once(s: &mut State, kind: &'static str, message: String) {
    if s.alarmed.insert(kind) {
        alarm(s, kind, message);
    }
}

fn boot_backoff(s: &mut State, clocks: &dyn ElapsedClocks) {
    let wait = BOOT_BACKOFF_MS[s.boot_attempts.min(BOOT_BACKOFF_MS.len() - 1)];
    s.boot_attempts += 1;
    s.next_boot_attempt_at = clocks.suspend_aware_ms() + wait;
}

fn add_valid_span(s: &mut State, from: f64) {
    let to = from + LEASE_MS;
    match s.valid_spans.last_mut() {
        Some(last) if from <= last.1 => last.1 = last.1.max(to),
        _ => s.valid_spans.push((from, to)),
    }
    let horizon = from - 2.0 * WINDOW_MS;
    s.valid_spans.retain(|span| span.1 >= horizon);
}

fn valid_within(s: &State, from: f64, to: f64) -> f64 {
    s.valid_spans.iter().map(|&(a, b)| (b.min(to) - a.max(from)).max(0.0)).sum()
}

pub enum Runtime {
    Off,
    Broken { problem: String, clocks: Option<Arc<dyn ElapsedClocks>> },
    On { store: Arc<dyn LeaseStore>, clocks: Option<Arc<dyn ElapsedClocks>> },
}

fn machine_clocks() -> Option<Arc<dyn ElapsedClocks>> {
    system_clocks().map(|c| Arc::new(c) as Arc<dyn ElapsedClocks>)
}

/// `leaseRuntimeFromEnv`: the store and clocks of the lease.
pub fn runtime_from_env(env: &Env, secrets: Arc<dyn Secrets>) -> Runtime {
    match lease_config_from_env(env) {
        LeaseConfig::Off => Runtime::Off,
        LeaseConfig::Broken(missing) => Runtime::Broken { problem: format!("missing {}", missing.join(", ")), clocks: machine_clocks() },
        LeaseConfig::On(settings) => match S3LeaseStore::new(settings, secrets) {
            Ok(store) => Runtime::On { store: Arc::new(store), clocks: machine_clocks() },
            Err(problem) => Runtime::Broken { problem, clocks: machine_clocks() },
        },
    }
}

/// `createPrimaryLeaseFromEnv`: the deps of the lease this process holds, or
/// `None` when no setting is present. The caller adds its listeners.
pub fn deps_from_env(env: &Env, machine_id: &str, secrets: Arc<dyn Secrets>) -> Option<LeaseDeps> {
    match runtime_from_env(env, secrets) {
        Runtime::Off => None,
        Runtime::Broken { problem, clocks } => {
            let mut deps = LeaseDeps::new(None, clocks, machine_id);
            deps.config_problem = Some(problem);
            Some(deps)
        }
        Runtime::On { store, clocks } => Some(LeaseDeps::new(Some(store), clocks, machine_id)),
    }
}
