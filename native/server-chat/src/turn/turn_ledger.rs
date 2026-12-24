//! `lib/turn-ledger.ts`: whether a session has a turn open, answered in one
//! place. Pure: no clock, no I/O. A change of state is handed back to the
//! caller, which broadcasts it (`turn:state`).

use std::collections::HashMap;

use serde_json::{json, Map, Value};

pub use crate::api::{TurnEnd, TurnSource, TurnState};

impl TurnState {
    /// The frame's shape: the optional marks only when they hold.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("sessionKey".into(), json!(self.session_key));
        out.insert("boot".into(), json!(self.boot));
        out.insert("asOf".into(), json!(self.as_of));
        out.insert("turnId".into(), json!(self.turn_id));
        out.insert("open".into(), json!(self.open));
        if self.stopped {
            out.insert("stopped".into(), json!(true));
        }
        if self.awaits_human {
            out.insert("awaitsHuman".into(), json!(true));
        }
        if let Some(stop) = self.last_stop {
            out.insert("lastStop".into(), json!(stop));
        }
        Value::Object(out)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct TurnSnapshot {
    pub boot: String,
    pub as_of: u64,
    pub open: Vec<TurnState>,
    pub awaiting: Vec<TurnState>,
    pub stopped: Vec<TurnState>,
}

impl TurnSnapshot {
    pub fn to_json(&self) -> Value {
        let list = |states: &[TurnState]| Value::Array(states.iter().map(TurnState::to_json).collect());
        json!({
            "boot": self.boot,
            "asOf": self.as_of,
            "open": list(&self.open),
            "awaiting": list(&self.awaiting),
            "stopped": list(&self.stopped),
        })
    }
}

#[derive(Default)]
struct Entry {
    /// In the order they took hold.
    sources: Vec<TurnSource>,
    turn_id: u64,
    end: TurnEnd,
    last_stop: Option<u64>,
}

pub struct TurnLedger {
    boot: String,
    revision: u64,
    /// In the order the sessions first appeared, as the snapshot lists them.
    order: Vec<String>,
    entries: HashMap<String, Entry>,
}

impl TurnLedger {
    /// `boot` names this server process: revisions restart at every boot.
    pub fn new(boot: impl Into<String>) -> Self {
        Self { boot: boot.into(), revision: 0, order: Vec::new(), entries: HashMap::new() }
    }

    fn state_at(&self, session_key: &str, as_of: u64) -> TurnState {
        let entry = self.entries.get(session_key);
        let open = entry.is_some_and(|e| !e.sources.is_empty());
        TurnState {
            session_key: session_key.to_string(),
            boot: self.boot.clone(),
            as_of,
            turn_id: entry.map_or(0, |e| e.turn_id),
            open,
            stopped: !open && entry.is_some_and(|e| e.end.stopped),
            awaits_human: !open && entry.is_some_and(|e| e.end.awaits_human),
            last_stop: entry.and_then(|e| e.last_stop),
        }
    }

    /// Marks `source` as holding (or no longer holding) the session open.
    /// `Some` when the session opened or closed.
    pub fn set(&mut self, session_key: &str, source: TurnSource, on: bool) -> Option<TurnState> {
        if on && !self.entries.contains_key(session_key) {
            self.order.push(session_key.to_string());
            self.entries.insert(session_key.to_string(), Entry::default());
        }
        let entry = self.entries.get_mut(session_key)?;
        let was_open = !entry.sources.is_empty();
        let held = entry.sources.contains(&source);
        if on == held {
            return None;
        }
        if on {
            entry.sources.push(source);
        } else {
            entry.sources.retain(|s| *s != source);
        }
        let now_open = !entry.sources.is_empty();
        if now_open == was_open {
            return None;
        }
        self.revision += 1;
        if now_open {
            entry.turn_id = self.revision;
            entry.end = TurnEnd::default();
        } else if entry.end.stopped {
            entry.last_stop = Some(entry.turn_id);
        }
        Some(self.state_at(session_key, self.revision))
    }

    /// How the open turn is ending, said with its close. Ignored when none is open.
    pub fn note_end(&mut self, session_key: &str, end: TurnEnd) {
        let Some(entry) = self.entries.get_mut(session_key).filter(|e| !e.sources.is_empty()) else { return };
        entry.end.stopped |= end.stopped;
        entry.end.awaits_human |= end.awaits_human;
    }

    pub fn is_open(&self, session_key: &str, ignore: &[TurnSource]) -> bool {
        self.entries.get(session_key).is_some_and(|e| e.sources.iter().any(|s| !ignore.contains(s)))
    }

    pub fn state_of(&self, session_key: &str) -> TurnState {
        self.state_at(session_key, self.revision)
    }

    pub fn sources_of(&self, session_key: &str) -> Vec<TurnSource> {
        self.entries.get(session_key).map(|e| e.sources.clone()).unwrap_or_default()
    }

    pub fn snapshot(&self) -> TurnSnapshot {
        let mut out = TurnSnapshot {
            boot: self.boot.clone(),
            as_of: self.revision,
            open: Vec::new(),
            awaiting: Vec::new(),
            stopped: Vec::new(),
        };
        for key in &self.order {
            let Some(entry) = self.entries.get(key) else { continue };
            let list = if !entry.sources.is_empty() {
                &mut out.open
            } else if entry.end.awaits_human {
                &mut out.awaiting
            } else if entry.last_stop.is_some() {
                &mut out.stopped
            } else {
                continue;
            };
            list.push(self.state_at(key, self.revision));
        }
        out
    }
}
