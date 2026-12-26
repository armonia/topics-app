//! `turn-end-registry.ts`: the last end of each session and who wants to hear
//! of starts and ends.

use std::collections::VecDeque;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};

use crate::api::TurnEndInfo;

const MAX_ENTRIES: usize = 200;

#[derive(Debug, Clone)]
pub struct RecordedTurnEnd {
    pub info: TurnEndInfo,
    pub at_ms: i64,
}

#[derive(Debug, Clone, Default)]
pub struct TurnStartMeta {
    pub by_person: bool,
    pub key: Option<String>,
}

type StartListener = Arc<dyn Fn(&str, &str, &TurnStartMeta) + Send + Sync>;
type EndListener = Arc<dyn Fn(&str, &TurnEndInfo) + Send + Sync>;

#[derive(Default)]
struct State {
    /// Oldest first.
    ends: VecDeque<(String, RecordedTurnEnd)>,
    start: Vec<(u64, StartListener)>,
    end: Vec<(u64, EndListener)>,
    next: u64,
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
        let listeners: Vec<EndListener> = {
            let mut state = self.lock();
            state.ends.retain(|(k, _)| k != session_key);
            let record = RecordedTurnEnd { info: info.clone(), at_ms: topics_server_core::js::now_ms() };
            state.ends.push_back((session_key.to_string(), record));
            while state.ends.len() > MAX_ENTRIES {
                state.ends.pop_front();
            }
            state.end.iter().map(|(_, f)| f.clone()).collect()
        };
        for listener in listeners {
            // A failing listener must not break the turn's end.
            let _ = catch_unwind(AssertUnwindSafe(|| listener(session_key, &info)));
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

    pub fn record_start(&self, session_key: &str, turn_id: &str, meta: &TurnStartMeta) {
        let listeners: Vec<StartListener> = self.lock().start.iter().map(|(_, f)| f.clone()).collect();
        for listener in listeners {
            let _ = catch_unwind(AssertUnwindSafe(|| listener(session_key, turn_id, meta)));
        }
    }

    /// The returned id goes to [`TurnEnds::off`].
    pub fn on_start(&self, listener: impl Fn(&str, &str, &TurnStartMeta) + Send + Sync + 'static) -> u64 {
        let mut state = self.lock();
        state.next += 1;
        let id = state.next;
        state.start.push((id, Arc::new(listener)));
        id
    }

    pub fn on_end(&self, listener: impl Fn(&str, &TurnEndInfo) + Send + Sync + 'static) -> u64 {
        let mut state = self.lock();
        state.next += 1;
        let id = state.next;
        state.end.push((id, Arc::new(listener)));
        id
    }

    pub fn off(&self, id: u64) {
        let mut state = self.lock();
        state.start.retain(|(i, _)| *i != id);
        state.end.retain(|(i, _)| *i != id);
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

    #[test]
    fn a_listener_that_panics_does_not_stop_the_others() {
        let ends = TurnEnds::default();
        let heard = Arc::new(Mutex::new(0));
        let count = heard.clone();
        ends.on_end(|_, _| panic!("listener"));
        ends.on_end(move |_, _| *count.lock().unwrap() += 1);
        ends.record_end("s", end());
        assert_eq!(*heard.lock().unwrap(), 1);
    }
}
