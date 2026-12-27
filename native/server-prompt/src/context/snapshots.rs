//! `server/context/snapshots.ts`: the last envelopes sent, in memory only.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};

use serde_json::Value;

use crate::api::ContextEnvelope;
use crate::jsx;

pub const RING_SIZE: usize = 5;

#[derive(Default)]
struct State {
    /// Topics in the order they were first seen, as a `Map` keeps them.
    rings: Vec<(String, Vec<ContextEnvelope>)>,
    tools_chars: HashMap<String, usize>,
}

/// The module state of Bun, as a value: the server keeps one.
#[derive(Default)]
pub struct Snapshots(Mutex<State>);

impl Snapshots {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// `pushSnapshot`.
    pub fn push(&self, envelope: ContextEnvelope) {
        if envelope.topic_id.is_empty() {
            return;
        }
        let mut state = self.lock();
        let at = match state.rings.iter().position(|(id, _)| *id == envelope.topic_id) {
            Some(at) => at,
            None => {
                state.rings.push((envelope.topic_id.clone(), Vec::new()));
                state.rings.len() - 1
            }
        };
        let ring = &mut state.rings[at].1;
        ring.push(envelope);
        if ring.len() > RING_SIZE {
            ring.remove(0);
        }
    }

    /// `getSnapshots`, oldest first.
    pub fn get(&self, topic_id: &str) -> Vec<ContextEnvelope> {
        self.lock().rings.iter().find(|(id, _)| id == topic_id).map(|(_, r)| r.clone()).unwrap_or_default()
    }

    /// `clearSnapshots`: one topic, or all when `None` or empty. Returns how many went.
    pub fn clear(&self, topic_id: Option<&str>) -> usize {
        let mut state = self.lock();
        let topic = topic_id.filter(|id| !id.is_empty());
        let mut removed = 0;
        state.rings.retain(|(id, ring)| {
            let gone = topic.is_none_or(|t| t == id);
            if gone {
                removed += ring.len();
            }
            !gone
        });
        removed
    }

    /// `latestSnapshot` across every topic.
    pub fn latest(&self) -> Option<ContextEnvelope> {
        let state = self.lock();
        let mut best: Option<&ContextEnvelope> = None;
        for last in state.rings.iter().filter_map(|(_, ring)| ring.last()) {
            if best.is_none_or(|b| last.diagnostics.assembled_at > b.diagnostics.assembled_at) {
                best = Some(last);
            }
        }
        best.cloned()
    }

    /// `recordTurnTools`.
    pub fn record_turn_tools(&self, topic_id: &str, tools: &[Value]) {
        if topic_id.is_empty() {
            return;
        }
        let size = if tools.is_empty() { 0 } else { jsx::len(&jsx::stringify(&Value::Array(tools.to_vec()))) };
        self.lock().tools_chars.insert(topic_id.to_string(), size);
    }

    /// `turnToolsSize`.
    pub fn turn_tools_size(&self, topic_id: &str) -> usize {
        self.lock().tools_chars.get(topic_id).copied().unwrap_or(0)
    }
}
