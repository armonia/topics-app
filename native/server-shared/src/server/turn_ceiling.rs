//! `server/services/turn-ceiling.ts`: the machine-wide ceiling on turns working
//! together.
//!
//! - A person's message never asks: it always starts.
//! - A turn that starts by itself asks [`TurnCeiling::admit`] and starts at
//!   once, in groups (`wave_size` every `wave_ms`), while the machine is easy.
//! - On a busy machine (many turns open, much load per core, the heat ladder)
//!   the line moves ONE AT A TIME, with `pause_ms` between two starts to see
//!   what the first one weighs. The load average alone proves nothing: it
//!   counts processes that live for a moment, and stays high for a whole night
//!   with a third of the CPU free.
//! - There it stops only when no room is left: CPU measured full, memory or
//!   temperature at their limit, `most_active` turns open. A machine that
//!   cannot be measured lets turns through.
//! - Who has a person waiting goes first, then who has waited longest.
//!
//! A chat cut mid-work (its last turn ended in error) does not queue like new
//! work: it held a place when it fell. After `resume_wait_ms` it starts over a
//! full machine, one every `resume_every_ms` and never past `resume_ceiling`, so
//! many cuts at once still come back as a line. Memory and temperature hold it
//! like the others.
//!
//! Progress is guaranteed: with nothing open the head of the line starts
//! whatever the load says, and a waiter older than `max_wait_ms` starts whatever
//! is full, still one every `pause_ms` on a busy machine. That age is counted from the first time the session got in
//! line, across restarts (the line marks): releases are often, and a wait that
//! began again at each one might never end.
//!
//! No timer of its own: whoever waits looks at the line again every `poll_ms`.

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use tokio::sync::watch;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TurnCeilingConfig {
    /// Turns open together from which self-started ones start one at a time.
    pub max_active: usize,
    /// Turns open together from which none starts by itself.
    pub most_active: usize,
    /// 1-minute load per core, as a percentage, above which they start one at a time.
    pub load_ceiling_pct: u32,
    /// CPU of the whole machine from which none starts by itself.
    pub cpu_full_pct: u32,
    /// Between two starts on a busy machine.
    pub pause_ms: i64,
    /// Self-started turns admitted per group.
    pub wave_size: usize,
    /// Length of a group's window.
    pub wave_ms: i64,
    /// A waiter older than this starts over the ceiling or not, after the pause.
    pub max_wait_ms: i64,
    /// The wait after which the resume of a cut chat starts over a full machine.
    pub resume_wait_ms: i64,
    /// Between two resumes started that way.
    pub resume_every_ms: i64,
    /// Turns open together from which not even a resume starts early.
    pub resume_ceiling: usize,
    /// An admission not yet visible among the open turns holds its place this long.
    pub reservation_ms: i64,
    /// How often the line is looked at again while somebody waits.
    pub poll_ms: u64,
}

/// The knobs from the core count; `asked` is `TOPICS_MAX_ACTIVE_TURNS`.
pub fn turn_ceiling_defaults(cores: usize, asked: Option<&str>) -> TurnCeilingConfig {
    let c = cores.max(1);
    let asked = asked.and_then(|raw| raw.trim().parse::<f64>().ok()).filter(|n| n.is_finite() && *n > 0.0);
    TurnCeilingConfig {
        max_active: asked.map_or_else(|| c.max(2), |n| n.floor() as usize),
        // A number somebody asked for is a limit; ours only slows the line down.
        most_active: asked.map_or_else(|| 2 * c.max(2), |n| n.floor() as usize),
        load_ceiling_pct: 150,
        cpu_full_pct: 90,
        pause_ms: 20_000,
        wave_size: ((c as f64 / 3.0).round() as usize).max(2),
        wave_ms: 30_000,
        max_wait_ms: 20 * 60_000,
        resume_wait_ms: 60_000,
        resume_every_ms: 60_000,
        // A little room over ours; a number set by hand is not exceeded.
        resume_ceiling: asked.map_or_else(|| 2 * c.max(2) + ((c as f64 / 3.0).round() as usize).max(2), |n| n.floor() as usize),
        reservation_ms: 60_000,
        poll_ms: 2_000,
    }
}

/// How the person knows the computer the server runs on.
pub fn machine_noun() -> &'static str {
    if cfg!(target_os = "macos") {
        "Mac"
    } else {
        "computer"
    }
}

/// One reading per chat per look at the line: every waiter counts the places
/// again, and each count would read the last message of every open chat.
#[derive(Default)]
pub struct OncePerLook(Mutex<HashMap<String, (i64, bool)>>);

impl OncePerLook {
    /// How long one reading holds: under the line's poll.
    const HOLDS_MS: i64 = 1_000;

    pub fn read(&self, session_key: &str, now_ms: i64, fresh: impl FnOnce() -> bool) -> bool {
        let seen = || self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let known = seen().get(session_key).copied();
        if let Some((_, waits)) = known.filter(|(at, _)| now_ms - at < Self::HOLDS_MS) {
            return waits;
        }
        // Read outside the lock: it goes to the database.
        let waits = fresh();
        seen().insert(session_key.to_string(), (now_ms, waits));
        waits
    }
}

pub trait TurnCeilingHost: Send + Sync {
    fn now_ms(&self) -> i64;
    /// Sessions with a turn open right now, a person's and a machine's alike.
    fn active_sessions(&self) -> Vec<String>;
    /// 1-minute load divided by the cores; `None` when not measured (never blocks).
    fn load_per_core(&self) -> Option<f64>;
    /// What the heat ladder last measured. It answers from memory: nothing is
    /// measured for a turn that asks.
    fn heat(&self) -> HeatReading {
        HeatReading::default()
    }
    /// Is a person waiting for what this session is about to do?
    fn person_waits(&self, _session_key: &str) -> bool {
        false
    }
    /// A session entered or left the line.
    fn on_queued(&self, _session_key: &str, _queued: bool) {}
    /// The session's chat was cut mid-work, and this turn picks it up.
    fn resumes_cut(&self, _session_key: &str) -> bool {
        false
    }
    /// When each session got in line, as a previous process left it on disk.
    fn line_marks(&self) -> Vec<(String, i64)> {
        Vec::new()
    }
    fn mark_line(&self, _session_key: &str, _since: i64) {}
    fn forget_line(&self, _session_key: &str) {}
}

/// The machine as the heat ladder last saw it. Nothing known: nothing held.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct HeatReading {
    /// CPU of the whole machine, 0-100, on the mean of the last readings.
    pub cpu_pct: Option<f64>,
    /// The ladder asks self-started turns to slow down.
    pub busy: bool,
    /// Memory or temperature at their limit: no CPU left over makes room.
    pub at_limit: Option<String>,
}

/// Everything a decision reads from outside, taken before the line's lock.
#[derive(Clone)]
struct Look {
    open: Vec<String>,
    load: Option<f64>,
    heat: HeatReading,
}

struct Waiter {
    session_key: String,
    person: bool,
    resumes: bool,
    since: i64,
    went: watch::Sender<bool>,
}

#[derive(Default)]
struct State {
    line: VecDeque<Waiter>,
    reserved: HashMap<String, i64>,
    credits: HashSet<String>,
    /// Sessions that already waited and have not opened their turn yet: one that
    /// finds its chat busy does not go to the back of the line.
    waited: HashMap<String, i64>,
    wave: Vec<i64>,
    last_start: Option<i64>,
    last_resume: Option<i64>,
    /// The waits a previous process left, until their session asks again.
    inherited: HashMap<String, i64>,
    /// When a waiter last looked at the line for everybody.
    looked: Option<Instant>,
}

pub struct TurnCeiling {
    host: Arc<dyn TurnCeilingHost>,
    config: TurnCeilingConfig,
    state: Mutex<State>,
}

impl TurnCeiling {
    pub fn new(host: Arc<dyn TurnCeilingHost>, config: TurnCeilingConfig) -> Self {
        let (now, mut state) = (host.now_ms(), State::default());
        for (session, since) in host.line_marks() {
            // A mark far past the longest wait is a wait nobody took up: dropped.
            if now - since > 3 * config.max_wait_ms {
                host.forget_line(&session);
            } else {
                state.inherited.insert(session, since.min(now));
            }
        }
        TurnCeiling { host, config, state: Mutex::new(state) }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Open turns plus admissions not open yet.
    fn taken(&self, state: &mut State, open: Vec<String>) -> HashSet<String> {
        let mut open: HashSet<String> = open.into_iter().collect();
        let now = self.host.now_ms();
        // Seen open (counted by the ledger from now on) or never born: the place is given back.
        state.reserved.retain(|session, at| !open.contains(session) && now - *at <= self.config.reservation_ms);
        open.extend(state.reserved.keys().cloned());
        open
    }

    fn look(&self) -> Look {
        Look { open: self.host.active_sessions(), load: self.host.load_per_core(), heat: self.host.heat() }
    }

    /// Why a self-started turn may not start now, with `taken` places in use.
    fn held(&self, state: &State, taken: usize, load: Option<f64>, heat: &HeatReading) -> Option<String> {
        if taken == 0 {
            return None;
        }
        let ceiling = f64::from(self.config.load_ceiling_pct);
        let busy = if heat.busy {
            "the computer is busy".to_string()
        } else if taken >= self.config.max_active {
            format!("{taken} turns already working")
        } else {
            format!("load {:.1} per core", load.filter(|load| load * 100.0 > ceiling)?)
        };
        if heat.at_limit.is_some() {
            return heat.at_limit.clone();
        }
        if let Some(cpu) = heat.cpu_pct.filter(|cpu| *cpu >= f64::from(self.config.cpu_full_pct)) {
            return Some(format!("the CPU is {cpu:.0}% busy"));
        }
        if taken >= self.config.most_active {
            return Some(format!("{taken} turns already working (ceiling {})", self.config.most_active));
        }
        let now = self.host.now_ms();
        let just_started = state.last_start.is_some_and(|at| now - at < self.config.pause_ms);
        just_started.then(|| format!("{busy}: one turn at a time"))
    }

    fn wave_room(&self, state: &mut State) -> bool {
        let now = self.host.now_ms();
        state.wave.retain(|at| now - at < self.config.wave_ms);
        state.wave.len() < self.config.wave_size
    }

    fn grant(&self, state: &mut State, session_key: &str) {
        let now = self.host.now_ms();
        state.reserved.insert(session_key.to_string(), now);
        state.wave.push(now);
        state.last_start = Some(now);
    }

    fn try_admit_in(&self, state: &mut State, session_key: &str, look: Look) -> bool {
        let taken = self.taken(state, look.open);
        if taken.contains(session_key) {
            return true;
        }
        let now = self.host.now_ms();
        if state.waited.get(session_key).is_some_and(|at| now - at < self.config.max_wait_ms) {
            state.reserved.insert(session_key.to_string(), now);
            return true;
        }
        if !state.line.is_empty() || !self.wave_room(state) || self.held(state, taken.len(), look.load, &look.heat).is_some() {
            return false;
        }
        self.grant(state, session_key);
        true
    }

    /// Admits at once if it may, without ever queueing.
    pub fn try_admit(&self, session_key: &str) -> bool {
        // Read outside the lock: the host takes its own.
        let look = self.look();
        self.try_admit_in(&mut self.state(), session_key, look)
    }

    /// A child of this session waited in line: the turn that hands it the result
    /// does not wait a second time.
    pub fn credit(&self, session_key: &str) {
        self.state().credits.insert(session_key.to_string());
    }

    /// Uses the credit, if the session has one and holds no place already.
    pub fn use_credit(&self, session_key: &str) {
        let open = self.host.active_sessions();
        let mut state = self.state();
        if self.taken(&mut state, open).contains(session_key) || !state.credits.remove(session_key) {
            return;
        }
        // Outside the group window: it takes over the place its child gave back.
        let now = self.host.now_ms();
        state.reserved.insert(session_key.to_string(), now);
    }

    /// The session's automatic turn is opening: the place it waited for is used up.
    pub fn started(&self, session_key: &str) {
        {
            let mut state = self.state();
            state.waited.remove(session_key);
            state.inherited.remove(session_key);
        }
        self.host.forget_line(session_key);
    }

    /// Why a new self-started turn would wait now.
    pub fn full(&self) -> Option<String> {
        let look = self.look();
        let mut state = self.state();
        let taken = self.taken(&mut state, look.open).len();
        self.held(&state, taken, look.load, &look.heat)
    }

    /// «Resume now»: this session stops waiting, whatever the ceiling says.
    pub fn release(&self, session_key: &str) {
        let waiter = {
            let mut state = self.state();
            self.grant(&mut state, session_key);
            let now = self.host.now_ms();
            state.waited.insert(session_key.to_string(), now);
            let at = state.line.iter().position(|w| w.session_key == session_key);
            at.and_then(|at| state.line.remove(at))
        };
        if let Some(waiter) = waiter {
            self.host.on_queued(session_key, false);
            let _ = waiter.went.send(true);
        }
    }

    /// The session leaves the line without taking a place: its work went to another machine.
    pub fn drop_waiter(&self, session_key: &str) {
        let waiter = {
            let mut state = self.state();
            state.reserved.remove(session_key);
            state.waited.remove(session_key);
            state.inherited.remove(session_key);
            let at = state.line.iter().position(|w| w.session_key == session_key);
            at.and_then(|at| state.line.remove(at))
        };
        self.host.forget_line(session_key);
        if let Some(waiter) = waiter {
            self.leave(waiter);
        }
    }

    /// The sessions in line, first one first.
    pub fn queued(&self) -> Vec<String> {
        self.state().line.iter().map(|w| w.session_key.clone()).collect()
    }

    pub fn is_queued(&self, session_key: &str) -> bool {
        self.state().line.iter().any(|w| w.session_key == session_key)
    }

    /// Out of the line: what waited may start, and the chat stops saying it waits.
    fn leave(&self, waiter: Waiter) {
        self.host.on_queued(&waiter.session_key, false);
        let _ = waiter.went.send(true);
    }

    /// The cut chat that may start although the machine is full.
    fn early_resume(&self, state: &State, taken: usize, heat: &HeatReading) -> Option<usize> {
        let now = self.host.now_ms();
        let spaced = state.last_resume.is_none_or(|at| now - at >= self.config.resume_every_ms);
        if !spaced || heat.at_limit.is_some() || taken >= self.config.resume_ceiling {
            return None;
        }
        state.line.iter().position(|w| w.resumes && now - w.since >= self.config.resume_wait_ms)
    }

    /// Looks at the line again (a turn closed, the load moved).
    pub fn pump(&self) {
        // A chat already working (a person wrote in it) waits for nothing, wherever it
        // stands: looked at only at the head of the line, it said it was waiting while
        // it worked. The others keep their order.
        let look = self.look();
        // The line is judged on the same reading: only a turn that starts asks again.
        let mut read = Some(look.clone());
        let working = {
            let mut state = self.state();
            if state.line.is_empty() {
                return;
            }
            let (taken, now) = (self.taken(&mut state, look.open), self.host.now_ms());
            let (working, waiting): (VecDeque<Waiter>, VecDeque<Waiter>) = std::mem::take(&mut state.line).into_iter().partition(|w| taken.contains(&w.session_key));
            state.line = waiting;
            for waiter in &working {
                state.waited.insert(waiter.session_key.clone(), now);
            }
            working
        };
        for waiter in working {
            // A mark left behind comes back after a restart as a wait long overdue.
            self.host.forget_line(&waiter.session_key);
            self.leave(waiter);
        }
        loop {
            let look = read.take().unwrap_or_else(|| self.look());
            let waiter = {
                let mut state = self.state();
                let Some(oldest) = state.line.front().map(|w| w.since) else { return };
                let taken = self.taken(&mut state, look.open).len();
                let now = self.host.now_ms();
                let overdue = now - oldest >= self.config.max_wait_ms;
                // Over a full machine too, but one at a time: a long line all overdue
                // would otherwise come back a group at a time.
                let paused = state.last_start.is_some_and(|at| now - at < self.config.pause_ms);
                if !self.wave_room(&mut state) {
                    return;
                }
                let next = if self.held(&state, taken, look.load, &look.heat).is_some() && (!overdue || paused) {
                    let early = if paused { None } else { self.early_resume(&state, taken, &look.heat) };
                    let Some(early) = early else { return };
                    state.last_resume = Some(now);
                    early
                } else if overdue {
                    // Overdue comes before a person waiting, or a line of those would hold it for ever.
                    0
                } else {
                    let line = &state.line;
                    line.iter().position(|w| w.person).or_else(|| line.iter().position(|w| w.resumes)).unwrap_or(0)
                };
                let Some(waiter) = state.line.remove(next) else { return };
                self.grant(&mut state, &waiter.session_key);
                state.waited.insert(waiter.session_key.clone(), now);
                waiter
            };
            self.leave(waiter);
        }
    }

    /// One look every `poll_ms` serves the whole line, as Bun's one timer does: every
    /// waiter wakes by itself, and a look reads the last row of every open chat.
    fn look_again(&self) {
        let poll = Duration::from_millis(self.config.poll_ms);
        let due = {
            let mut state = self.state();
            let due = state.looked.is_none_or(|at| at.elapsed() >= poll);
            if due {
                state.looked = Some(Instant::now());
            }
            due
        };
        if due {
            self.pump();
        }
    }

    fn in_line(state: &State, session_key: &str) -> Option<watch::Receiver<bool>> {
        state.line.iter().find(|w| w.session_key == session_key).map(|w| w.went.subscribe())
    }

    /// The session's place in line is taken at once; the future resolves when its
    /// turn may start. After [`Self::stop`] it never does.
    pub fn admit(self: &Arc<Self>, session_key: &str) -> impl Future<Output = ()> + Send + 'static {
        let look = self.look();
        let placed = {
            let mut state = self.state();
            match Self::in_line(&state, session_key) {
                Some(waits) => Some(Some(waits)),
                None => self.try_admit_in(&mut state, session_key, look).then_some(None),
            }
        };
        let mut entered_since = None;
        let went = placed.unwrap_or_else(|| {
            // Asked with the lock given back: the host reads the chat's rows.
            let person = self.host.person_waits(session_key);
            let resumes = self.host.resumes_cut(session_key);
            let mut state = self.state();
            // Somebody else may have put it in line meanwhile.
            if let Some(waits) = Self::in_line(&state, session_key) {
                return Some(waits);
            }
            let (went, waits) = watch::channel(false);
            let since = state.inherited.remove(session_key).unwrap_or_else(|| self.host.now_ms());
            // By age, not by arrival: after a restart the sessions come back in any order.
            let at = state.line.iter().position(|w| w.since > since).unwrap_or(state.line.len());
            state.line.insert(at, Waiter { session_key: session_key.to_string(), person, resumes, since, went });
            entered_since = Some(since);
            Some(waits)
        });
        if let Some(since) = entered_since {
            self.host.mark_line(session_key, since);
            self.host.on_queued(session_key, true);
        }
        let (ceiling, poll) = (self.clone(), Duration::from_millis(self.config.poll_ms));
        async move {
            let Some(mut went) = went else { return };
            loop {
                // The guard `wait_for` returns is dropped before the next await.
                let came = tokio::select! {
                    came = went.wait_for(|went| *went) => Some(came.is_ok()),
                    () = tokio::time::sleep(poll) => None,
                };
                match came {
                    Some(true) => return,
                    Some(false) => std::future::pending::<()>().await,
                    None => ceiling.look_again(),
                }
            }
        }
    }

    pub fn stop(&self) {
        let mut state = self.state();
        *state = State::default();
    }
}

#[cfg(test)]
#[path = "turn_ceiling_tests.rs"]
mod tests;
