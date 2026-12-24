//! `server/services/checks-gate.ts`: the rounds live here, outside the request that
//! asked for them. A request waits one leg and asks again; one round per card, a
//! queue in front of the lanes, and a verdict kept for the commit it measured.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use tokio::sync::watch;
use topics_server_core::js;

use super::cancel::Cancel;
use super::text::round;
use crate::ports::checks::{lock, BoxFuture, LogLevel, ServerLog};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChecksVerdict {
    pub ok: bool,
    pub comment: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InterruptReason {
    Shutdown,
    Swap,
    Cancelled,
}

impl InterruptReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Shutdown => "shutdown",
            Self::Swap => "swap",
            Self::Cancelled => "cancelled",
        }
    }
}

/// A round cut short: neither a verdict nor "no checks".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChecksInterrupted(pub InterruptReason);

impl std::fmt::Display for ChecksInterrupted {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self.0 {
            InterruptReason::Swap => "pre-review checks interrupted for sustained swap: no verdict recorded, the delivery restarts",
            InterruptReason::Cancelled => "pre-review checks cancelled: the card is no longer being delivered, no verdict recorded",
            InterruptReason::Shutdown => "pre-review checks interrupted by the server shutdown: no verdict recorded",
        })
    }
}

impl std::error::Error for ChecksInterrupted {}

/// Why a round ended without an answer.
#[derive(Debug, Clone)]
pub enum RunFailure {
    Interrupted(ChecksInterrupted),
    Failed(String),
}

impl From<ChecksInterrupted> for RunFailure {
    fn from(e: ChecksInterrupted) -> Self {
        Self::Interrupted(e)
    }
}

/// What one leg saw.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChecksLeg {
    Verdict(ChecksVerdict),
    Pending,
    Interrupted(InterruptReason),
    /// Bun's `null`: no round, or one that died without measuring anything.
    Nothing,
}

type RunResult = Result<Option<ChecksVerdict>, RunFailure>;
type Job = Box<dyn FnOnce(ChecksLane) -> BoxFuture<RunResult> + Send>;

struct Round {
    commit: Option<String>,
    abort: Cancel,
    outcome: watch::Sender<Option<ChecksLeg>>,
    state: Mutex<RoundState>,
}

#[derive(Default)]
struct RoundState {
    off_lane: bool,
    ended_at: Option<i64>,
    verdict: Option<ChecksVerdict>,
}

impl Round {
    fn is_live(&self) -> bool {
        lock(&self.state).ended_at.is_none()
    }
    /// Waits for the end. `outcome` is held by `self`, so the wait cannot fail.
    async fn ended(&self) -> ChecksLeg {
        match self.outcome.subscribe().wait_for(Option::is_some).await {
            Ok(outcome) => outcome.clone().unwrap_or(ChecksLeg::Nothing),
            Err(_) => ChecksLeg::Nothing,
        }
    }
}

#[derive(Default)]
struct Registry {
    rounds: HashMap<String, Arc<Round>>,
    active: usize,
    queue: VecDeque<(String, Arc<Round>, Job)>,
}

struct Inner {
    log: Arc<dyn ServerLog + Send + Sync>,
    retain_ms: i64,
    max_concurrent: usize,
    now: Box<dyn Fn() -> i64 + Send + Sync>,
    registry: Mutex<Registry>,
}

/// What a running round holds: its lane and its signal.
#[derive(Clone)]
pub struct ChecksLane {
    pub signal: Cancel,
    holding: Arc<AtomicBool>,
    round: Arc<Round>,
    gate: Arc<Inner>,
}

impl ChecksLane {
    /// The round only waits for the network from here on: the next one may start.
    pub fn release(&self) {
        if !self.holding.swap(false, Ordering::SeqCst) {
            return;
        }
        lock(&self.round.state).off_lane = true;
        lock(&self.gate.registry).active -= 1;
        self.gate.drain();
    }
}

impl Inner {
    fn drain(self: &Arc<Self>) {
        loop {
            let next = {
                let mut registry = lock(&self.registry);
                if registry.active >= self.max_concurrent {
                    return;
                }
                let Some(next) = registry.queue.pop_front() else { return };
                registry.active += 1;
                next
            };
            self.execute(next);
        }
    }

    /// The lane is already counted.
    fn execute(self: &Arc<Self>, (key, round, job): (String, Arc<Round>, Job)) {
        let lane = ChecksLane { signal: round.abort.clone(), holding: Arc::new(AtomicBool::new(true)), round: round.clone(), gate: self.clone() };
        let gate = self.clone();
        // Its own task, so that a panic inside is an answer like any other.
        let work = tokio::spawn(job(lane.clone()));
        tokio::spawn(async move {
            let result = work.await.unwrap_or_else(|e| Err(RunFailure::Failed(e.to_string())));
            let outcome = gate.settle(&key, &round, result);
            round.outcome.send_replace(Some(outcome));
            lane.release();
        });
    }

    fn settle(&self, key: &str, round: &Round, result: RunResult) -> ChecksLeg {
        let ended_at = Some((self.now)());
        let failure = match result {
            Ok(Some(verdict)) => {
                let mut state = lock(&round.state);
                state.verdict = Some(verdict.clone());
                state.ended_at = ended_at;
                return ChecksLeg::Verdict(verdict);
            }
            Ok(None) => None,
            Err(failure) => Some(failure),
        };
        lock(&round.state).ended_at = ended_at;
        lock(&self.registry).rounds.remove(key);
        let reason = match &failure {
            None => return ChecksLeg::Nothing,
            Some(_) if round.abort.is_cancelled() => InterruptReason::Cancelled,
            Some(RunFailure::Interrupted(e)) => e.0,
            Some(RunFailure::Failed(error)) => {
                self.log.log(LogLevel::Error, &format!("[checks-gate] corsa {key} esplosa {error}"));
                return ChecksLeg::Nothing;
            }
        };
        self.log.log(LogLevel::Warn, &match reason {
            InterruptReason::Swap => format!("[checks-gate] run {key} interrupted for sustained swap: no verdict, the delivery restarts"),
            InterruptReason::Cancelled => format!("[checks-gate] run {key} cancelled: the card is no longer being delivered"),
            InterruptReason::Shutdown => format!("[checks-gate] run {key} interrupted by the shutdown: no verdict"),
        });
        ChecksLeg::Interrupted(reason)
    }
}

pub const CHECKS_LEG_MS: i64 = 25_000;
const CHECKS_LEG_MS_MAX: i64 = 120_000;
const RETAIN_MS: i64 = 5 * 60_000;

/// How long a leg waits, from what the caller asked for.
pub fn clamp_leg_ms(raw: &Value) -> i64 {
    match raw.as_f64() {
        Some(ms) if ms > 0.0 => round(ms).clamp(100, CHECKS_LEG_MS_MAX),
        _ => CHECKS_LEG_MS,
    }
}

#[derive(Clone)]
pub struct ChecksGate(Arc<Inner>);

impl ChecksGate {
    /// `max_concurrent`: lanes, one in Bun by default. A verdict is kept for five minutes.
    pub fn new(log: Arc<dyn ServerLog + Send + Sync>, max_concurrent: usize) -> Self {
        Self::with_clock(log, max_concurrent, RETAIN_MS, js::now_ms)
    }

    pub fn with_clock(log: Arc<dyn ServerLog + Send + Sync>, max_concurrent: usize, retain_ms: i64, now: impl Fn() -> i64 + Send + Sync + 'static) -> Self {
        Self(Arc::new(Inner { log, retain_ms, max_concurrent: max_concurrent.max(1), now: Box::new(now), registry: Mutex::default() }))
    }

    fn round(&self, key: &str) -> Option<Arc<Round>> {
        lock(&self.0.registry).rounds.get(key).cloned()
    }

    /// Rounds holding a lane: the dispatcher counts them as agents.
    pub fn running_count(&self) -> usize {
        lock(&self.0.registry).active
    }

    /// Running, or in the queue.
    pub fn is_running(&self, key: &str) -> bool {
        self.round(key).is_some_and(|r| r.is_live())
    }

    /// Live, but only waiting for the CI of the pull request.
    pub fn is_off_lane(&self, key: &str) -> bool {
        self.round(key).is_some_and(|r| {
            let state = lock(&r.state);
            state.ended_at.is_none() && state.off_lane
        })
    }

    /// Is there a verdict for this very commit?
    pub fn verdict_for(&self, key: &str, commit: Option<&str>) -> bool {
        self.round(key).is_some_and(|r| !r.is_live() && r.commit.as_deref() == commit)
    }

    /// Drops a verdict; a live round stays.
    pub fn forget(&self, key: &str) {
        let mut registry = lock(&self.0.registry);
        if registry.rounds.get(key).is_some_and(|r| !r.is_live()) {
            registry.rounds.remove(key);
        }
    }

    /// Ends the round, or takes it out of the queue, and waits until it is over.
    pub async fn cancel(&self, key: &str) {
        let Some(round) = self.round(key).filter(|r| r.is_live()) else { return };
        round.abort.cancel();
        let queued = {
            let mut registry = lock(&self.0.registry);
            let at = registry.queue.iter().position(|(_, r, _)| Arc::ptr_eq(r, &round));
            if let Some(at) = at {
                registry.queue.remove(at);
                registry.rounds.remove(key);
            }
            at.is_some()
        };
        if queued {
            lock(&round.state).ended_at = Some((self.0.now)());
            self.0.log.log(LogLevel::Warn, &format!("[checks-gate] run {key} cancelled in the queue: it never started"));
            round.outcome.send_replace(Some(ChecksLeg::Interrupted(InterruptReason::Cancelled)));
        }
        round.ended().await;
    }

    /// Joins the round of `key`, or starts it, and waits for it at most `leg_ms`.
    pub async fn leg<F>(&self, key: &str, commit: Option<&str>, leg_ms: i64, run: impl FnOnce(ChecksLane) -> F + Send + 'static) -> ChecksLeg
    where
        F: Future<Output = RunResult> + Send + 'static,
    {
        let inner = &self.0;
        let (round, fresh) = {
            let mut registry = lock(&inner.registry);
            let stale = |r: &Round| {
                let ended = lock(&r.state).ended_at;
                ended.is_some_and(|at| r.commit.as_deref() != commit || (inner.now)() - at > inner.retain_ms)
            };
            if registry.rounds.get(key).is_some_and(|r| stale(r)) {
                registry.rounds.remove(key);
            }
            match registry.rounds.get(key) {
                Some(round) => (round.clone(), false),
                None => {
                    let round = Arc::new(Round { commit: commit.map(str::to_string), abort: Cancel::default(), outcome: watch::Sender::new(None), state: Mutex::default() });
                    registry.rounds.insert(key.to_string(), round.clone());
                    registry.queue.push_back((key.to_string(), round.clone(), Box::new(move |lane| Box::pin(run(lane)))));
                    (round, true)
                }
            }
        };
        if fresh {
            inner.drain();
        } else if let Some(verdict) = lock(&round.state).verdict.clone() {
            return ChecksLeg::Verdict(verdict);
        }
        let leg = Duration::from_millis(leg_ms.max(0) as u64);
        let got = tokio::time::timeout(leg, round.ended()).await.unwrap_or(ChecksLeg::Pending);
        // A leg for a newer commit that joined the live round of the old one takes
        // nothing from it: the next leg starts a round of its own.
        if round.commit.as_deref() != commit && matches!(got, ChecksLeg::Nothing | ChecksLeg::Verdict(_)) {
            return ChecksLeg::Pending;
        }
        got
    }
}
