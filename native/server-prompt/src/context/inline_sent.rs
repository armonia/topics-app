//! `server/context/inline-sent-state.ts`: what a CLI session already holds.
//! In memory only: losing it costs one re-injection.

use std::sync::{Mutex, MutexGuard};

use sha2::{Digest, Sha256};

use crate::api::InlineSlot;

const MAX_TRACKED_SESSIONS: usize = 256;
const NO_SESSION: &str = "(none)";
const SHARED_SLOTS: [&str; 4] = ["user-rules", "skills", "user-memory", "project-files"];

/// The slots whose documents go in the system prompt on the native runtime.
pub fn is_shared_slot(slot: &str) -> bool {
    SHARED_SLOTS.contains(&slot)
}

/// SHA-256 of a slot, 16 hex characters.
pub fn hash_slot(content: &str) -> String {
    Sha256::digest(content.as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// The key binding the memory to one CLI conversation.
pub fn inline_scope(session_id: Option<&str>, compaction_count: i64, context_epoch: Option<i64>) -> String {
    let epoch = context_epoch.map(|e| format!("@{e}")).unwrap_or_default();
    format!("{}#{compaction_count}{epoch}", session_id.unwrap_or(NO_SESSION))
}

/// A scope without its compaction count: the first `#<digits>` before `@` or the end.
fn history_of(scope: &str) -> String {
    for (at, _) in scope.match_indices('#') {
        let rest = &scope[at + 1..];
        let digits = rest.len() - rest.trim_start_matches(|c: char| c.is_ascii_digit()).len();
        let after = &rest[digits..];
        if digits > 0 && (after.is_empty() || after.starts_with('@')) {
            return format!("{}{after}", &scope[..=at]);
        }
    }
    scope.to_string()
}

fn compaction_part(scope: &str) -> &str {
    scope.rsplit_once('#').map(|(_, tail)| tail).unwrap_or_default()
}

/// The CLI session a scope is bound to.
fn session_part(scope: &str) -> &str {
    scope.rsplit_once('#').map_or(scope, |(session, _)| session)
}

#[derive(Clone)]
struct Pinned {
    text: String,
    hashes: Vec<InlineSlot>,
}

#[derive(Clone)]
struct Session {
    scope: String,
    sent: Vec<InlineSlot>,
    pin: Option<Pinned>,
}

#[derive(Clone)]
struct Correction {
    history: String,
    slots: Vec<String>,
}

#[derive(Default)]
struct State {
    /// Least recently used first.
    sessions: Vec<(String, Session)>,
    corrections: std::collections::HashMap<String, Correction>,
}

impl State {
    fn session(&self, key: &str) -> Option<&Session> {
        self.sessions.iter().find(|(k, _)| k == key).map(|(_, s)| s)
    }

    fn remove(&mut self, key: &str) {
        self.sessions.retain(|(k, _)| k != key);
    }

    fn corrected(&self, key: &str, scope: &str) -> Vec<String> {
        self.corrections.get(key).filter(|c| c.history == history_of(scope)).map(|c| c.slots.clone()).unwrap_or_default()
    }
}

fn pin_for<'a>(session: Option<&'a Session>, scope: &str) -> Option<&'a Pinned> {
    session.filter(|s| history_of(&s.scope) == history_of(scope)).and_then(|s| s.pin.as_ref())
}

/// `Map.set` on a list: the key keeps its place, the value is replaced.
fn upsert(list: &mut Vec<InlineSlot>, slot: &str, hash: &str) {
    match list.iter_mut().find(|s| s.slot == slot) {
        Some(entry) => entry.hash = hash.to_string(),
        None => list.push(InlineSlot { slot: slot.to_string(), hash: hash.to_string() }),
    }
}

/// What undoes one [`InlineSent::mark`], for a send that failed.
pub struct Rollback {
    session_key: String,
    session: Option<Session>,
    correction: Option<Correction>,
}

/// The module state of Bun, as a value: the server keeps one.
#[derive(Default)]
pub struct InlineSent(Mutex<State>);

impl InlineSent {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// `getInlineSentState`.
    pub fn sent(&self, session_key: &str, scope: &str) -> Vec<InlineSlot> {
        let state = self.lock();
        let existing = state.session(session_key);
        if let Some(session) = existing.filter(|s| s.scope == scope) {
            return session.sent.clone();
        }
        // After a compaction only the system prompt is certain; a corrected
        // document is unknown (an empty hash matches nothing).
        let mut known = pin_for(existing, scope).map(|p| p.hashes.clone()).unwrap_or_default();
        for slot in state.corrected(session_key, scope) {
            upsert(&mut known, &slot, "");
        }
        known
    }

    /// The conversation is gone: nothing counts as sent to the next one.
    pub fn forget(&self, session_key: &str) {
        let mut state = self.lock();
        state.remove(session_key);
        state.corrections.remove(session_key);
    }

    /// `getPinnedContext`.
    pub fn pinned(&self, session_key: &str, scope: &str) -> Option<String> {
        pin_for(self.lock().session(session_key), scope).map(|p| p.text.clone())
    }

    /// `markInlineSent`.
    pub fn mark(&self, session_key: &str, scope: &str, slots: &[InlineSlot], pinned: Option<&str>) -> Rollback {
        let mut state = self.lock();
        let previous = state.session(session_key).cloned();
        let rollback = Rollback { session_key: session_key.to_string(), session: previous.clone(), correction: state.corrections.get(session_key).cloned() };
        let mut sent = Vec::new();
        for s in slots {
            upsert(&mut sent, &s.slot, &s.hash);
        }
        let hash_in = |list: &[InlineSlot], id: &str| list.iter().find(|s| s.slot == id).map(|s| s.hash.clone());
        let held = pin_for(previous.as_ref(), scope);
        let pin = match held {
            Some(held) if Some(held.text.as_str()) == pinned => {
                let changed: Vec<&str> = SHARED_SLOTS.iter().copied().filter(|id| hash_in(&sent, id) != hash_in(&held.hashes, id)).collect();
                if !changed.is_empty() {
                    let mut corrected = state.corrected(session_key, scope);
                    for id in changed {
                        if !corrected.iter().any(|c| c == id) {
                            corrected.push(id.to_string());
                        }
                    }
                    state.corrections.insert(session_key.to_string(), Correction { history: history_of(scope), slots: corrected });
                }
                Some(held.clone())
            }
            _ => pinned.map(|text| Pinned { text: text.to_string(), hashes: sent.iter().filter(|s| is_shared_slot(&s.slot)).cloned().collect() }),
        };
        state.remove(session_key);
        state.sessions.push((session_key.to_string(), Session { scope: scope.to_string(), sent, pin }));
        if state.sessions.len() > MAX_TRACKED_SESSIONS {
            state.sessions.remove(0);
        }
        rollback
    }

    pub fn rollback(&self, rollback: Rollback) {
        let mut state = self.lock();
        state.remove(&rollback.session_key);
        if let Some(session) = rollback.session {
            state.sessions.push((rollback.session_key.clone(), session));
        }
        match rollback.correction {
            Some(correction) => {
                state.corrections.insert(rollback.session_key, correction);
            }
            None => {
                state.corrections.remove(&rollback.session_key);
            }
        }
    }

    /// `rekeyInlineSent`: follows a session born during the turn, never across a
    /// compaction. A known session that changed is another conversation: a
    /// `/clear` can land between the end of the stream and this call.
    pub fn rekey(&self, session_key: &str, from: &str, to: &str) {
        if from == to {
            return;
        }
        let mut state = self.lock();
        let Some((_, session)) = state.sessions.iter_mut().find(|(k, s)| k == session_key && s.scope == from) else { return };
        let born = session_part(from) == NO_SESSION;
        if compaction_part(from) != compaction_part(to) || (!born && session_part(from) != session_part(to)) {
            return;
        }
        session.scope = to.to_string();
        if let Some(correction) = state.corrections.get_mut(session_key).filter(|c| c.history == history_of(from)) {
            correction.history = history_of(to);
        }
    }
}
