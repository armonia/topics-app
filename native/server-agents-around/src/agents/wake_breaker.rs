//! The circuit breaker on waking a node, and the wake probe
//! (`server/services/wake-breaker.ts`). All three share one file, each in its
//! own section.

use super::js;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const WAKE_FAIL_THRESHOLD: f64 = 2.0;
pub const WAKE_OPEN_BASE_MS: f64 = 900_000.0;
pub const WAKE_OPEN_MAX_MS: f64 = 14_400_000.0;
pub const WAKE_BEAT_FRESH_MS: f64 = 90_000.0;
pub const WAKE_PROBE_BASE_MS: f64 = 3_600_000.0;
pub const WAKE_PROBE_MAX_MS: f64 = 43_200_000.0;
/// The file, under the server's state dir.
pub const NODE_BREAKERS_FILE: &str = "node-breakers.json";

pub type Clock = Arc<dyn Fn() -> f64 + Send + Sync>;
/// The machine's own last beat in ms, `None` when it has none that counts.
pub type Liveness = Arc<dyn Fn(&str) -> Option<f64> + Send + Sync>;

pub fn system_clock() -> Clock {
    Arc::new(js::now_ms)
}

/// The cloud row is refreshed by the server, so its beat proves nothing.
pub fn node_own_beat(base_url: Option<&str>, last_heartbeat_at: Option<&str>, is_cloud: impl Fn(&str) -> bool) -> Option<f64> {
    let url = base_url.filter(|u| !u.is_empty())?;
    if is_cloud(url) {
        return None;
    }
    js::date_parse(last_heartbeat_at?)
}

/// An open window yields to a beat newer than the last failure and still fresh.
pub fn beat_closes_window(last_failure_at: f64, beat: Option<f64>, now: f64) -> bool {
    beat.is_some_and(|b| b > last_failure_at && now - b < WAKE_BEAT_FRESH_MS)
}

fn read_file(path: &Path) -> Map<String, Value> {
    match std::fs::read(path).ok().and_then(|b| js::parse(&String::from_utf8_lossy(&b))) {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    }
}

/// Rewrite one section, leaving the others. A failed write never fails the caller.
fn save_section(path: &Path, name: &str, section: Map<String, Value>) {
    let mut all = read_file(path);
    all.insert(name.to_string(), Value::Object(section));
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(path, js::stringify(&Value::Object(all)));
}

fn num(v: f64) -> Value {
    serde_json::Number::from_f64(v).map_or(Value::Null, Value::Number)
}

#[derive(Clone, Copy)]
struct BreakerState {
    fails: f64,
    open_until: f64,
    last_failure_at: f64,
}

/// Machine states in the order first seen.
struct States<T>(Vec<(String, T)>);

impl<T: Copy> States<T> {
    fn get(&self, id: &str) -> Option<T> {
        self.0.iter().find(|(k, _)| k == id).map(|(_, v)| *v)
    }
    fn set(&mut self, id: &str, value: T) {
        match self.0.iter_mut().find(|(k, _)| k == id) {
            Some(slot) => slot.1 = value,
            None => self.0.push((id.to_string(), value)),
        }
    }
    fn delete(&mut self, id: &str) -> bool {
        let before = self.0.len();
        self.0.retain(|(k, _)| k != id);
        self.0.len() != before
    }
}

pub struct WakeBreaker {
    name: String,
    clock: Clock,
    liveness: Option<Liveness>,
    state: States<BreakerState>,
    file: Option<PathBuf>,
}

impl WakeBreaker {
    pub fn new(name: &str, clock: Clock, liveness: Option<Liveness>) -> Self {
        Self { name: name.into(), clock, liveness, state: States(Vec::new()), file: None }
    }

    fn save(&self) {
        let Some(file) = &self.file else { return };
        let section = self
            .state
            .0
            .iter()
            .map(|(id, s)| {
                let mut row = Map::new();
                row.insert("fails".into(), num(s.fails));
                row.insert("openUntil".into(), num(s.open_until));
                row.insert("lastFailureAt".into(), num(s.last_failure_at));
                (id.clone(), Value::Object(row))
            })
            .collect();
        save_section(file, &self.name, section);
    }

    fn beat(&self, machine: &str) -> Option<f64> {
        self.liveness.as_ref().and_then(|f| f(machine))
    }

    fn window(&self, machine: &str) -> Option<f64> {
        let s = self.state.get(machine)?;
        let now = (self.clock)();
        if s.open_until <= now || beat_closes_window(s.last_failure_at, self.beat(machine), now) {
            return None;
        }
        Some(s.open_until)
    }

    /// A wake that did not bring the node online.
    pub fn failure(&mut self, machine: &str) {
        let mut s = self.state.get(machine).unwrap_or(BreakerState { fails: 0.0, open_until: 0.0, last_failure_at: 0.0 });
        s.fails += 1.0;
        s.last_failure_at = (self.clock)();
        if s.fails >= WAKE_FAIL_THRESHOLD {
            let ms = (WAKE_OPEN_BASE_MS * 2f64.powf(s.fails - WAKE_FAIL_THRESHOLD)).min(WAKE_OPEN_MAX_MS);
            s.open_until = (self.clock)() + ms;
        }
        self.state.set(machine, s);
        self.save();
    }

    /// A run started on the node: it is reachable again.
    pub fn success(&mut self, machine: &str) {
        if self.state.delete(machine) {
            self.save();
        }
    }

    pub fn alive(&self, machine: &str) -> bool {
        self.beat(machine).is_some_and(|b| (self.clock)() - b < WAKE_BEAT_FRESH_MS)
    }

    pub fn use_liveness(&mut self, liveness: Option<Liveness>) {
        self.liveness = liveness;
    }

    pub fn has_failed(&self, machine: &str) -> bool {
        self.state
            .get(machine)
            .is_some_and(|s| s.fails > 0.0 && !beat_closes_window(s.last_failure_at, self.beat(machine), (self.clock)()))
    }

    pub fn is_open(&self, machine: &str) -> bool {
        self.window(machine).is_some()
    }

    pub fn open_until(&self, machine: &str) -> Option<f64> {
        self.window(machine)
    }

    /// Adopt what a previous process left in `path`, and write every change back.
    pub fn persist_to(&mut self, path: &Path) {
        self.file = Some(path.to_path_buf());
        let all = read_file(path);
        for (machine, s) in all.get(&self.name).map(js::entries).unwrap_or_default() {
            let field = |k: &str| s.get(k).and_then(Value::as_f64);
            if let (Some(fails), Some(open_until)) = (field("fails").filter(|f| *f > 0.0), field("openUntil")) {
                let last_failure_at = field("lastFailureAt").unwrap_or(0.0);
                self.state.set(&machine, BreakerState { fails, open_until, last_failure_at });
            }
        }
    }
}

#[derive(Clone, Copy)]
struct ProbeState {
    last_at: f64,
    fails: f64,
}

/// Waking a sleeping node is separate from giving it a card: at most once per interval.
pub struct WakeProbe {
    clock: Clock,
    liveness: Option<Liveness>,
    state: States<ProbeState>,
    file: Option<PathBuf>,
}

fn interval(fails: f64) -> f64 {
    (WAKE_PROBE_BASE_MS * 2f64.powf(fails)).min(WAKE_PROBE_MAX_MS)
}

impl WakeProbe {
    pub fn new(clock: Clock) -> Self {
        Self { clock, liveness: None, state: States(Vec::new()), file: None }
    }

    fn save(&self) {
        let Some(file) = &self.file else { return };
        let section = self
            .state
            .0
            .iter()
            .map(|(id, s)| {
                let mut row = Map::new();
                row.insert("lastAt".into(), num(s.last_at));
                row.insert("fails".into(), num(s.fails));
                (id.clone(), Value::Object(row))
            })
            .collect();
        save_section(file, "probe", section);
    }

    fn beat(&self, machine: &str) -> Option<f64> {
        self.liveness.as_ref().and_then(|f| f(machine))
    }

    pub fn due(&self, machine: &str) -> bool {
        self.state.get(machine).is_none_or(|s| (self.clock)() - s.last_at >= interval(s.fails))
    }

    /// The series restarts when the node beat since the previous probe.
    pub fn begin(&mut self, machine: &str) {
        let previous = self.state.get(machine);
        let beat = self.beat(machine);
        let fails = match previous {
            Some(p) if !beat.is_some_and(|b| b > p.last_at) => p.fails + 1.0,
            _ => 0.0,
        };
        let last_at = (self.clock)();
        self.state.set(machine, ProbeState { last_at, fails });
        self.save();
    }

    pub fn forget(&mut self, machine: &str) {
        if self.state.delete(machine) {
            self.save();
        }
    }

    pub fn settle(&mut self, machine: &str) {
        let answered = self
            .state
            .get(machine)
            .is_some_and(|s| self.beat(machine).is_some_and(|b| b > s.last_at));
        if answered {
            self.forget(machine);
        }
    }

    pub fn next_at(&self, machine: &str) -> Option<f64> {
        self.state.get(machine).map(|s| s.last_at + interval(s.fails))
    }

    pub fn last_at(&self, machine: &str) -> Option<f64> {
        self.state.get(machine).map(|s| s.last_at)
    }

    pub fn use_liveness(&mut self, liveness: Option<Liveness>) {
        self.liveness = liveness;
    }

    pub fn persist_to(&mut self, path: &Path) {
        self.file = Some(path.to_path_buf());
        let all = read_file(path);
        for (machine, s) in all.get("probe").map(js::entries).unwrap_or_default() {
            let field = |k: &str| s.get(k).and_then(Value::as_f64);
            if let (Some(last_at), Some(fails)) = (field("lastAt"), field("fails")) {
                self.state.set(&machine, ProbeState { last_at, fails });
            }
        }
    }
}

/// The breakers the dispatcher and the remote-node launcher share.
pub struct NodeBreakers {
    pub wake: WakeBreaker,
    /// A node that accepts runs and then answers no poll of them.
    pub hang: WakeBreaker,
    pub probe: WakeProbe,
}

impl NodeBreakers {
    pub fn new(clock: Clock) -> Self {
        Self {
            wake: WakeBreaker::new("wake", clock.clone(), None),
            hang: WakeBreaker::new("hang", clock.clone(), None),
            probe: WakeProbe::new(clock),
        }
    }

    pub fn persist_to(&mut self, path: &Path) {
        self.wake.persist_to(path);
        self.hang.persist_to(path);
        self.probe.persist_to(path);
    }

    /// Either breaker keeps new cards away from this machine.
    pub fn blocked(&self, machine: &str) -> bool {
        self.wake.is_open(machine) || self.hang.is_open(machine)
    }
}
