//! `turn-end-registry.ts`: the last end of each session.

use std::collections::VecDeque;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};

use crate::api::TurnEndInfo;

const MAX_ENTRIES: usize = 200;

#[derive(Debug, Clone)]
pub struct RecordedTurnEnd {
    pub info: TurnEndInfo,
    pub at_ms: i64,
}

#[derive(Default)]
struct State {
    /// Oldest first.
    ends: VecDeque<(String, RecordedTurnEnd)>,
}

#[derive(Clone, Default)]
pub struct TurnEnds(Arc<Mutex<State>>);

/// The one registry of the process, as the module-level map of Bun.
pub static TURN_ENDS: LazyLock<TurnEnds> = LazyLock::new(TurnEnds::default);

impl TurnEnds {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn record_end(&self, session_key: &str, info: TurnEndInfo) {
        if session_key.is_empty() {
            return;
        }
        let mut state = self.lock();
        state.ends.retain(|(k, _)| k != session_key);
        state.ends.push_back((session_key.to_string(), RecordedTurnEnd { info, at_ms: topics_server_core::js::now_ms() }));
        while state.ends.len() > MAX_ENTRIES {
            state.ends.pop_front();
        }
    }

    /// For the engine, after its loop returned: whoever finalized the turn inside `onDone`
    /// may know more than the loop (an `end_turn` with no text and no tool is an error),
    /// so an end already there for this turn stays.
    pub fn record_unless_deposited(&self, session_key: &str, info: TurnEndInfo) {
        let deposited = info.turn_id.is_some() && self.read(session_key).is_some_and(|r| r.info.turn_id == info.turn_id);
        if !deposited {
            self.record_end(session_key, info);
        }
    }

    /// Is there an end nobody has taken?
    pub fn peek(&self, session_key: &str) -> bool {
        self.lock().ends.iter().any(|(k, _)| k == session_key)
    }

    pub fn read(&self, session_key: &str) -> Option<RecordedTurnEnd> {
        self.lock().ends.iter().find(|(k, _)| k == session_key).map(|(_, r)| r.clone())
    }

    pub fn take(&self, session_key: &str) -> Option<TurnEndInfo> {
        let mut state = self.lock();
        let at = state.ends.iter().position(|(k, _)| k == session_key)?;
        state.ends.remove(at).map(|(_, r)| r.info)
    }

    pub fn reset(&self) {
        self.lock().ends.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::TurnEnd;

    fn end() -> TurnEndInfo {
        TurnEndInfo { end: TurnEnd::EndTurn, cause: None, detail: None, turn_id: None }
    }

    #[test]
    fn keeps_the_latest_two_hundred_and_takes_once() {
        let ends = TurnEnds::default();
        for i in 0..201 {
            ends.record_end(&format!("s{i}"), end());
        }
        ends.record_end("", end());
        assert!(!ends.peek("s0") && ends.peek("s1") && !ends.peek(""));
        assert!(ends.take("s1").is_some() && ends.take("s1").is_none());
    }
}
