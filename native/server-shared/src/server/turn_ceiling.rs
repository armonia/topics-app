//! `server/services/turn-ceiling.ts`: the machine-wide ceiling on turns working
//! together.
//!
//! - A person's message never asks: it always starts.
//! - A turn that starts by itself asks [`TurnCeiling::admit`] and waits in line
//!   (FIFO) while the machine is over the ceiling: too many turns open, or too
//!   much load per core.
//! - Admissions go out in groups (`wave_size` every `wave_ms`).
//!
//! Progress is guaranteed: with nothing open the head of the line starts
//! whatever the load says, and a waiter older than `max_wait_ms` starts with
//! the next group. That age is counted from the first time the session got in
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
    /// Turns open together above which self-started ones wait.
    pub max_active: usize,
    /// 1-minute load per core, as a percentage, above which self-started ones wait.
    pub load_ceiling_pct: u32,
    /// Self-started turns admitted per group.
    pub wave_size: usize,
    /// Length of a group's window.
    pub wave_ms: i64,
    /// A waiter older than this starts with the next group, over the ceiling or not.
    pub max_wait_ms: i64,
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
        load_ceiling_pct: 150,
        wave_size: ((c as f64 / 3.0).round() as usize).max(2),
        wave_ms: 30_000,
        max_wait_ms: 20 * 60_000,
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
    /// Why the machine is too hot for turns that start by themselves.
    fn heat(&self) -> Option<String> {
        None
    }
    /// A session entered or left the line.
    fn on_queued(&self, _session_key: &str, _queued: bool) {}
    /// When each session got in line, as a previous process left it on disk.
    fn line_marks(&self) -> Vec<(String, i64)> {
        Vec::new()
    }
    fn mark_line(&self, _session_key: &str, _since: i64) {}
    fn forget_line(&self, _session_key: &str) {}
}

struct Waiter {
    session_key: String,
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

    fn full_of(&self, taken: usize) -> Option<String> {
        if taken == 0 {
            return None;
        }
        if let Some(hot) = self.host.heat() {
            return Some(hot);
        }
        if taken >= self.config.max_active {
            return Some(format!("{taken} turns already working (ceiling {})", self.config.max_active));
        }
        let load = self.host.load_per_core()?;
        (load * 100.0 > f64::from(self.config.load_ceiling_pct)).then(|| format!("load {load:.1} per core"))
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
    }

    fn try_admit_in(&self, state: &mut State, session_key: &str, open: Vec<String>) -> bool {
        let taken = self.taken(state, open);
        if taken.contains(session_key) {
            return true;
        }
        let now = self.host.now_ms();
        if state.waited.get(session_key).is_some_and(|at| now - at < self.config.max_wait_ms) {
            state.reserved.insert(session_key.to_string(), now);
            return true;
        }
        if !state.line.is_empty() || !self.wave_room(state) || self.full_of(taken.len()).is_some() {
            return false;
        }
        self.grant(state, session_key);
        true
    }

    /// Admits at once if it may, without ever queueing.
    pub fn try_admit(&self, session_key: &str) -> bool {
        // Read outside the lock: the host takes its own.
        let open = self.host.active_sessions();
        self.try_admit_in(&mut self.state(), session_key, open)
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
        let open = self.host.active_sessions();
        let mut state = self.state();
        let taken = self.taken(&mut state, open).len();
        self.full_of(taken)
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

    /// Looks at the line again (a turn closed, the load moved).
    pub fn pump(&self) {
        // A chat already working (a person wrote in it) waits for nothing, wherever it
        // stands: looked at only at the head of the line, it said it was waiting while
        // it worked. The others keep their order.
        let open = self.host.active_sessions();
        // The head of the line is judged on the same reading: only a turn that starts asks again.
        let mut read = Some(open.clone());
        let working = {
            let mut state = self.state();
            if state.line.is_empty() {
                return;
            }
            let (taken, now) = (self.taken(&mut state, open), self.host.now_ms());
            let (working, waiting): (VecDeque<Waiter>, VecDeque<Waiter>) = std::mem::take(&mut state.line).into_iter().partition(|w| taken.contains(&w.session_key));
            state.line = waiting;
            for waiter in &working {
                state.waited.insert(waiter.session_key.clone(), now);
            }
            working
        };
        for waiter in working {
            self.leave(waiter);
        }
        loop {
            let open = read.take().unwrap_or_else(|| self.host.active_sessions());
            let waiter = {
                let mut state = self.state();
                let Some(since) = state.line.front().map(|w| w.since) else { return };
                let taken = self.taken(&mut state, open).len();
                let now = self.host.now_ms();
                if !self.wave_room(&mut state) || (self.full_of(taken).is_some() && now - since < self.config.max_wait_ms) {
                    return;
                }
                let Some(waiter) = state.line.pop_front() else { return };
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

    /// The session's place in line is taken at once; the future resolves when its
    /// turn may start. After [`Self::stop`] it never does.
    pub fn admit(self: &Arc<Self>, session_key: &str) -> impl Future<Output = ()> + Send + 'static {
        let open = self.host.active_sessions();
        let mut entered_since = None;
        let (went, entered) = {
            let mut state = self.state();
            let in_line = state.line.iter().find(|w| w.session_key == session_key).map(|w| w.went.subscribe());
            match in_line {
                Some(waits) => (Some(waits), false),
                None if self.try_admit_in(&mut state, session_key, open) => (None, false),
                None => {
                    let (went, waits) = watch::channel(false);
                    let since = state.inherited.remove(session_key).unwrap_or_else(|| self.host.now_ms());
                    // By age, not by arrival: after a restart the sessions come back in any order.
                    let at = state.line.iter().position(|w| w.since > since).unwrap_or(state.line.len());
                    state.line.insert(at, Waiter { session_key: session_key.to_string(), since, went });
                    entered_since = Some(since);
                    (Some(waits), true)
                }
            }
        };
        if let Some(since) = entered_since {
            self.host.mark_line(session_key, since);
        }
        if entered {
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
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};

    #[derive(Default)]
    struct Rig {
        now: AtomicI64,
        active: Mutex<Vec<String>>,
        load: Mutex<Option<f64>>,
        hot: Mutex<Option<String>>,
        said: Mutex<Vec<(String, bool)>>,
        marks: Mutex<HashMap<String, i64>>,
        looks: AtomicUsize,
    }

    impl TurnCeilingHost for Rig {
        fn now_ms(&self) -> i64 {
            self.now.load(Ordering::SeqCst)
        }
        fn active_sessions(&self) -> Vec<String> {
            self.looks.fetch_add(1, Ordering::SeqCst);
            self.active.lock().unwrap().clone()
        }
        fn load_per_core(&self) -> Option<f64> {
            *self.load.lock().unwrap()
        }
        fn heat(&self) -> Option<String> {
            self.hot.lock().unwrap().clone()
        }
        fn on_queued(&self, session_key: &str, queued: bool) {
            self.said.lock().unwrap().push((session_key.to_string(), queued));
        }
        fn line_marks(&self) -> Vec<(String, i64)> {
            self.marks.lock().unwrap().iter().map(|(k, v)| (k.clone(), *v)).collect()
        }
        fn mark_line(&self, session_key: &str, since: i64) {
            self.marks.lock().unwrap().insert(session_key.to_string(), since);
        }
        fn forget_line(&self, session_key: &str) {
            self.marks.lock().unwrap().remove(session_key);
        }
    }

    fn rig(max_active: Option<usize>) -> (Arc<TurnCeiling>, Arc<Rig>) {
        let host = Arc::new(Rig::default());
        let mut config = turn_ceiling_defaults(12, None);
        config.max_active = max_active.unwrap_or(config.max_active);
        config.poll_ms = 3_600_000;
        (Arc::new(TurnCeiling::new(host.clone(), config)), host)
    }

    async fn settled(task: &tokio::task::JoinHandle<()>) -> bool {
        for _ in 0..20 {
            tokio::task::yield_now().await;
        }
        task.is_finished()
    }

    #[test]
    fn the_ceiling_and_the_group_come_from_the_cores_and_the_env_overrides_the_ceiling() {
        let by_cores = turn_ceiling_defaults(12, None);
        assert_eq!((by_cores.max_active, by_cores.wave_size), (12, 4));
        assert_eq!(turn_ceiling_defaults(12, Some("6")).max_active, 6);
        assert_eq!(turn_ceiling_defaults(1, Some("nope")).max_active, 2);
    }

    #[test]
    fn load_per_core_holds_a_turn_unless_nothing_at_all_is_open() {
        let (ceiling, host) = rig(None);
        *host.load.lock().unwrap() = Some(7.5);
        assert!(ceiling.try_admit("first"));
        assert!(!ceiling.try_admit("second"));
    }

    #[test]
    fn admissions_go_out_a_group_per_window() {
        let (ceiling, host) = rig(None);
        let went: Vec<bool> = (1..=5).map(|i| ceiling.try_admit(&format!("s{i}"))).collect();
        assert_eq!(went, [true, true, true, true, false]);
        host.now.fetch_add(30_000, Ordering::SeqCst);
        assert!(ceiling.try_admit("s5"));
    }

    /// @covers TURN-CEILING-05
    #[tokio::test]
    async fn a_hot_machine_holds_a_turn_until_a_person_releases_it() {
        let (ceiling, host) = rig(None);
        host.active.lock().unwrap().push("person".into());
        *host.hot.lock().unwrap() = Some("too hot".into());
        assert_eq!(ceiling.full().as_deref(), Some("too hot"));
        let (woken, other) = (tokio::spawn(ceiling.admit("woken")), tokio::spawn(ceiling.admit("other")));
        ceiling.pump();
        assert!(!settled(&woken).await);
        ceiling.release("woken");
        assert!(settled(&woken).await && !settled(&other).await);
        assert_eq!(ceiling.queued(), ["other"]);
        assert!(ceiling.try_admit("woken"), "a busy chat does not send it back to the line");
    }

    #[tokio::test]
    async fn an_old_waiter_starts_over_the_ceiling() {
        let (ceiling, host) = rig(Some(1));
        host.active.lock().unwrap().push("parent".into());
        let child = tokio::spawn(ceiling.admit("child"));
        ceiling.pump();
        assert!(!settled(&child).await);
        host.now.fetch_add(20 * 60_000, Ordering::SeqCst);
        ceiling.pump();
        assert!(settled(&child).await);
        // It waited: a busy chat does not send it back to the end of the line.
        assert!(ceiling.try_admit("child"));
    }

    #[tokio::test]
    async fn a_waiter_looks_at_the_line_again_by_itself() {
        let host = Arc::new(Rig::default());
        host.active.lock().unwrap().push("busy".into());
        let mut config = turn_ceiling_defaults(1, Some("1"));
        config.poll_ms = 5;
        let ceiling = Arc::new(TurnCeiling::new(host.clone(), config));
        let waiting = ceiling.admit("next");
        host.active.lock().unwrap().clear();
        tokio::time::timeout(Duration::from_secs(5), waiting).await.expect("admitted");
    }

    /// Seventeen chats in line looked seventeen times every two seconds (27/12): three
    /// quarters of the server's CPU went to reading the same rows again.
    #[tokio::test]
    async fn a_long_line_is_looked_at_once_for_everybody() {
        let host = Arc::new(Rig::default());
        host.active.lock().unwrap().push("busy".into());
        let mut config = turn_ceiling_defaults(1, Some("1"));
        config.poll_ms = 50;
        let ceiling = Arc::new(TurnCeiling::new(host.clone(), config));
        let line: Vec<_> = (0..20).map(|i| tokio::spawn(ceiling.admit(&format!("s{i}")))).collect();
        let (before, from) = (host.looks.load(Ordering::SeqCst), Instant::now());
        tokio::time::sleep(Duration::from_millis(400)).await;
        let looks = host.looks.load(Ordering::SeqCst) - before;
        let most = from.elapsed().as_millis() as usize / 50 + 1;
        assert!(looks > 0 && looks <= most, "{looks} looks for a line of 20, at most {most}");
        line.iter().for_each(|task| task.abort());
    }

    /// Every reading costs the last row of every open chat.
    #[tokio::test]
    async fn a_look_that_moves_nobody_reads_the_open_chats_once() {
        let (ceiling, host) = rig(Some(1));
        host.active.lock().unwrap().push("busy".into());
        let waiting = tokio::spawn(ceiling.admit("next"));
        let before = host.looks.load(Ordering::SeqCst);
        ceiling.pump();
        assert_eq!(host.looks.load(Ordering::SeqCst) - before, 1);
        host.active.lock().unwrap().clear();
        host.now.fetch_add(61_000, Ordering::SeqCst);
        ceiling.pump();
        assert!(settled(&waiting).await, "the line still moves");
    }

    #[test]
    fn an_admission_that_never_opens_a_turn_gives_its_place_back() {
        let (ceiling, host) = rig(Some(2));
        host.active.lock().unwrap().push("a".into());
        assert!(ceiling.try_admit("ghost"));
        assert!(ceiling.full().is_some());
        host.now.fetch_add(61_000, Ordering::SeqCst);
        assert!(ceiling.full().is_none());
    }

    #[tokio::test]
    async fn a_parent_whose_child_waited_passes_once_ahead_of_the_line() {
        let (ceiling, host) = rig(Some(1));
        host.active.lock().unwrap().push("other".into());
        drop(ceiling.admit("in-line"));
        ceiling.credit("parent");
        ceiling.use_credit("parent");
        assert!(ceiling.try_admit("parent"));
        host.now.fetch_add(61_000, Ordering::SeqCst);
        ceiling.use_credit("parent");
        assert!(!ceiling.try_admit("parent"));
    }

    #[tokio::test]
    async fn a_chat_in_line_that_a_person_wrote_in_leaves_it_wherever_it_stands() {
        let (ceiling, host) = rig(Some(1));
        host.active.lock().unwrap().push("other".into());
        let (first, written) = (tokio::spawn(ceiling.admit("first")), tokio::spawn(ceiling.admit("written-in")));
        *host.active.lock().unwrap() = vec!["other".into(), "written-in".into()];
        ceiling.pump();
        assert!(settled(&written).await && !settled(&first).await);
        assert_eq!(ceiling.queued(), ["first"]);
        assert_eq!(host.said.lock().unwrap().last(), Some(&("written-in".to_string(), false)));
    }

    /// The marks outlive the ceiling, as the file outlives the server.
    fn restarted(host: &Arc<Rig>) -> Arc<TurnCeiling> {
        let mut config = turn_ceiling_defaults(12, None);
        (config.max_active, config.poll_ms) = (1, 3_600_000);
        Arc::new(TurnCeiling::new(host.clone(), config))
    }

    #[tokio::test]
    async fn a_turn_long_in_line_keeps_its_age_across_a_restart() {
        const MIN: i64 = 60_000;
        let host = Arc::new(Rig::default());
        host.active.lock().unwrap().push("busy".into());
        let first = restarted(&host);
        drop(first.admit("old"));
        host.now.fetch_add(15 * MIN, Ordering::SeqCst);
        first.stop();

        let second = restarted(&host);
        // The newer one comes back first: the older one still goes ahead of it.
        let (new, old) = (tokio::spawn(second.admit("new")), tokio::spawn(second.admit("old")));
        host.now.fetch_add(5 * MIN, Ordering::SeqCst);
        second.pump();
        assert!(settled(&old).await && !settled(&new).await);
        second.started("old");
        assert_eq!(host.marks.lock().unwrap().keys().cloned().collect::<Vec<_>>(), ["new"]);
        // A wait nobody took up is dropped, not inherited.
        host.now.fetch_add(61 * MIN, Ordering::SeqCst);
        drop(restarted(&host));
        assert!(host.marks.lock().unwrap().is_empty());
    }

    /// @covers TURN-CEILING-07
    #[test]
    fn a_chat_is_read_once_however_many_turns_ask() {
        let (once, reads) = (OncePerLook::default(), AtomicUsize::new(0));
        let ask = |chat: &str, at: i64| once.read(chat, at, || reads.fetch_add(1, Ordering::SeqCst) == 0);
        assert!((0..20).all(|i| ask("a", i)));
        assert!(!ask("b", 20));
        assert_eq!(reads.load(Ordering::SeqCst), 2);
        assert!(!ask("a", 1_000), "a later look reads again");
    }
}
