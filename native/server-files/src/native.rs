//! What `nativeGit` and `nativeFileTree` of `/api/system/status` count: how often
//! `topics-native` answered in this process, and how often it could not.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};

pub(crate) struct Metric {
    calls: AtomicU64,
    fallbacks: AtomicU64,
}

impl Metric {
    const fn new() -> Self {
        Self { calls: AtomicU64::new(0), fallbacks: AtomicU64::new(0) }
    }

    fn counts(&self) -> (u64, u64) {
        (self.calls.load(Ordering::Relaxed), self.fallbacks.load(Ordering::Relaxed))
    }
}

pub(crate) static STATUS: Metric = Metric::new();
pub(crate) static NUMSTAT: Metric = Metric::new();
pub(crate) static TREE: Metric = Metric::new();
static GIT_ERROR: Mutex<Option<String>> = Mutex::new(None);
static TREE_ERROR: Mutex<Option<String>> = Mutex::new(None);

fn record<T, E: std::fmt::Display>(metric: &Metric, last: &Mutex<Option<String>>, result: &Result<T, E>) {
    metric.calls.fetch_add(1, Ordering::Relaxed);
    let error = result.as_ref().err().map(ToString::to_string);
    if error.is_some() {
        metric.fallbacks.fetch_add(1, Ordering::Relaxed);
    }
    *last.lock().unwrap_or_else(|e| e.into_inner()) = error;
}

pub(crate) fn git<T, E: std::fmt::Display>(metric: &Metric, result: &Result<T, E>) {
    record(metric, &GIT_ERROR, result);
}

pub(crate) fn tree<T, E: std::fmt::Display>(result: &Result<T, E>) {
    record(&TREE, &TREE_ERROR, result);
}

fn text(last: &Mutex<Option<String>>) -> Option<String> {
    last.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// The person's switch for the git status read in this process, asked at every
/// status. Not set: on.
static GIT_SWITCH: OnceLock<Box<dyn Fn() -> bool + Send + Sync>> = OnceLock::new();

pub fn set_git_switch(read: impl Fn() -> bool + Send + Sync + 'static) {
    let _ = GIT_SWITCH.set(Box::new(read));
}

pub(crate) fn git_is_on() -> bool {
    GIT_SWITCH.get().is_none_or(|read| read())
}

/// `nativeGitStatusSnapshot` and `nativeFileTreeSnapshot`. The crate is linked
/// into this binary: loaded is always true, and the tree has no other walker.
pub fn snapshots() -> (Value, Value) {
    let (calls, fallbacks) = STATUS.counts();
    let (numstat_calls, numstat_fallbacks) = NUMSTAT.counts();
    let git = json!({ "loaded": true, "enabled": git_is_on(), "calls": calls, "fallbacks": fallbacks,
        "numstatCalls": numstat_calls, "numstatFallbacks": numstat_fallbacks, "lastError": text(&GIT_ERROR) });
    let (calls, fallbacks) = TREE.counts();
    let tree = json!({ "loaded": true, "enabled": true, "calls": calls, "fallbacks": fallbacks, "lastError": text(&TREE_ERROR) });
    (git, tree)
}
