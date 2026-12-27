//! The fake behind [`crate::ports`], for the tests and the parity driver: the
//! clock and the ids of Bun's test bench, and answers given as JSON.

mod cards;
mod comments;
mod query;
mod runs;
mod status;
mod worktree;
mod write;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use serde_json::Value;

use crate::ports::Clock;

#[derive(Default)]
pub struct FakePorts {
    /// Empty for the real clock.
    pub now: String,
    pub ids: AtomicUsize,
    /// What the fake answers, keyed by the name of the port function.
    pub answers: Value,
    /// The calls that have an effect outside the crate, in order.
    pub calls: Mutex<Vec<Value>>,
}

impl FakePorts {
    pub fn at(now: &str) -> Self {
        Self { now: now.into(), ..Self::default() }
    }

    pub fn answer(&self, name: &str) -> &Value {
        &self.answers[name]
    }

    pub fn record(&self, call: Value) {
        self.calls.lock().unwrap_or_else(|p| p.into_inner()).push(call);
    }
}

impl Clock for FakePorts {
    fn now(&self) -> String {
        if self.now.is_empty() {
            topics_server_core::js::iso_time(topics_server_core::js::now_ms())
        } else {
            self.now.clone()
        }
    }

    fn uuid(&self) -> String {
        format!("id-{}", self.ids.fetch_add(1, Ordering::SeqCst) + 1)
    }
}
