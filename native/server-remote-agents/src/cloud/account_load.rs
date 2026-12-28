//! How many sessions each account carries right now, for the choice of the next
//! one (`usage/cloud-pace.ts`).

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use super::{lock, Clock};

/// A session younger than this has not shown its cost yet (`usage/cloud-pace.ts`).
pub const YOUNG_SESSION_MS: i64 = 30 * 60_000;

#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Serialize)]
pub struct Load {
    pub live: u32,
    pub young: u32,
}

#[derive(Clone, Debug, Default)]
pub struct LoadedRun {
    pub sid: String,
    pub account: Option<String>,
    pub started_at: Option<i64>,
    /// Done, delivered or refused: it no longer weighs on the account.
    pub over: bool,
}

pub type RunsReader = Arc<dyn Fn() -> Vec<LoadedRun> + Send + Sync>;

pub struct AccountLoad {
    now: Clock,
    /// Sessions on disk: after a restart they are not in `runs` until somebody reads them.
    persisted: RunsReader,
    runs: RunsReader,
    /// Launches chosen and not yet registered: the next choice counts them.
    pending: Arc<Mutex<HashMap<String, u32>>>,
}

/// A launch in flight on an account, counted until it is dropped.
pub struct Reservation {
    account: String,
    pending: Arc<Mutex<HashMap<String, u32>>>,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if let Some(n) = lock(&self.pending).get_mut(&self.account) {
            *n = n.saturating_sub(1);
        }
    }
}

impl AccountLoad {
    pub fn new(now: Clock, persisted: RunsReader, runs: RunsReader) -> Self {
        Self { now, persisted, runs, pending: Arc::default() }
    }

    /// Sessions alive on an account, and how many of them are young.
    pub fn of(&self, account: &str) -> Load {
        let persisted = (self.persisted)();
        let runs = (self.runs)();
        let waiting = lock(&self.pending).get(account).copied().unwrap_or(0);
        let mut load = Load { live: waiting, young: waiting };
        let on_disk: HashMap<&str, &LoadedRun> = persisted.iter().map(|p| (p.sid.as_str(), p)).collect();
        let in_memory: HashSet<&str> = runs.iter().map(|r| r.sid.as_str()).collect();
        let mut count = |owner: Option<&str>, started: Option<i64>| {
            if owner == Some(account) {
                load.live += 1;
                load.young += u32::from(started.is_some_and(|at| (self.now)() - at < YOUNG_SESSION_MS));
            }
        };
        // A delivered session stays on disk: after a restart it is only there, and it weighs nothing.
        for p in persisted.iter().filter(|p| !p.over && !in_memory.contains(p.sid.as_str())) {
            count(p.account.as_deref(), p.started_at);
        }
        for r in runs.iter().filter(|r| !r.over && !on_disk.get(r.sid.as_str()).is_some_and(|p| p.over)) {
            let disk = on_disk.get(r.sid.as_str());
            count(r.account.as_deref().or_else(|| disk?.account.as_deref()), r.started_at.or_else(|| disk?.started_at));
        }
        load
    }

    /// Counts a launch in flight until the reservation is dropped.
    pub fn reserve(&self, account: &str) -> Reservation {
        *lock(&self.pending).entry(account.to_owned()).or_insert(0) += 1;
        Reservation { account: account.to_owned(), pending: self.pending.clone() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(sid: &str, over: bool) -> LoadedRun {
        LoadedRun { sid: sid.into(), account: Some("a".into()), started_at: Some(0), over }
    }

    #[test]
    fn after_a_restart_a_delivered_session_on_disk_does_not_weigh_on_its_account() {
        let disk: RunsReader = Arc::new(|| vec![run("delivered", true), run("open", false)]);
        let load = AccountLoad::new(Arc::new(|| YOUNG_SESSION_MS * 2), disk, Arc::new(Vec::new));
        assert_eq!(load.of("a"), Load { live: 1, young: 0 });
    }
}
