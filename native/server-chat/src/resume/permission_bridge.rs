//! `server/lib/permission-bridge.ts`: the rendez-vous between the CLI's
//! permission request (one poll leg at a time) and the person's click.

use std::collections::HashMap;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use crate::ports::{HoldChange, HumanHold};

pub const DEFAULT_LEG: Duration = Duration::from_secs(25);
pub const PERMISSION_TTL_MS: i64 = 2 * 60 * 60 * 1000;
pub const DEFAULT_BUFFER_TTL_MS: i64 = 30 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitFailure {
    Timeout,
    Cancelled,
    Superseded,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WaitError {
    pub code: WaitFailure,
    pub message: String,
}

type Answer = Result<String, WaitError>;

#[derive(Default)]
struct State {
    waiters: HashMap<String, (u64, Sender<Answer>)>,
    /// Decision and when it goes stale.
    buffered: HashMap<String, (String, i64)>,
    /// key → (session, tool use, started at), in the order they were opened.
    active: Vec<(String, String, i64)>,
    aliases: Vec<(String, String, String)>,
    next: u64,
}

impl State {
    fn open(&self, session: &str, tool: &str) -> Option<usize> {
        self.active.iter().position(|(s, t, _)| s == session && t == tool)
    }

    fn session_open(&self, session: &str) -> bool {
        self.active.iter().any(|(s, _, _)| s == session)
    }

    fn remove(&mut self, session: &str, tool: &str) -> bool {
        let Some(at) = self.open(session, tool) else { return false };
        self.active.remove(at);
        true
    }
}

fn key(session: &str, tool: &str) -> String {
    format!("{session}\u{0}{tool}")
}

/// A leg waiting for the person.
pub struct Leg {
    bridge: PermissionBridge,
    key: String,
    ticket: u64,
    answer: Receiver<Answer>,
}

impl Leg {
    /// Blocks this thread until the decision, the end of the request or `timeout`.
    pub fn wait(self, timeout: Duration) -> Answer {
        match self.answer.recv_timeout(timeout) {
            Ok(answer) => answer,
            Err(RecvTimeoutError::Disconnected) => Err(failure(WaitFailure::Cancelled, "permesso: cancelled")),
            Err(RecvTimeoutError::Timeout) => {
                let mut state = self.bridge.state();
                // A decision that raced the deadline is not lost.
                if let Ok(answer) = self.answer.try_recv() {
                    return answer;
                }
                if state.waiters.get(&self.key).is_some_and(|w| w.0 == self.ticket) {
                    state.waiters.remove(&self.key);
                }
                Err(failure(WaitFailure::Timeout, "permesso: gamba di poll scaduta"))
            }
        }
    }
}

fn failure(code: WaitFailure, message: &str) -> WaitError {
    WaitError { code, message: message.to_string() }
}

#[derive(Clone)]
pub struct PermissionBridge {
    state: Arc<Mutex<State>>,
    hold: Arc<dyn HumanHold>,
}

impl PermissionBridge {
    pub fn new(hold: Arc<dyn HumanHold>) -> Self {
        Self { state: Arc::default(), hold }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn released(&self, session: &str) {
        self.hold.changed(HoldChange { session_key: session.to_string(), held: false, source: "permission", id: None, text: None });
    }

    /// Opens the request or confirms the open one. False once it is past `ttl_ms`.
    pub fn begin(&self, session: &str, tool: &str, ttl_ms: i64, now: i64, text: Option<&str>) -> bool {
        let announce = {
            let mut state = self.state();
            if let Some(at) = state.open(session, tool) {
                return now - state.active[at].2 < ttl_ms;
            }
            let first = !state.session_open(session);
            state.active.push((session.to_string(), tool.to_string(), now));
            first
        };
        if announce {
            self.hold.changed(HoldChange {
                session_key: session.to_string(),
                held: true,
                source: "permission",
                id: Some(format!("permission:{tool}")),
                text: text.map(str::to_string),
            });
        }
        true
    }

    pub fn age_ms(&self, session: &str, tool: &str, now: i64) -> Option<i64> {
        let state = self.state();
        state.open(session, tool).map(|at| now - state.active[at].2)
    }

    /// Closes a request: decided, cancelled or expired. Idempotent.
    pub fn end(&self, session: &str, tool: &str) {
        let announce = {
            let mut state = self.state();
            let removed = state.remove(session, tool);
            let prefix = key(session, "");
            state.aliases.retain(|(alias, target, _)| !(target == tool && alias.starts_with(&prefix)));
            removed && !state.session_open(session)
        };
        if announce {
            self.released(session);
        }
    }

    /// One leg of the bridge's poll. A decision already delivered resolves it at
    /// once; a newer leg supersedes an older one.
    pub fn begin_wait(&self, session: &str, tool: &str, now: i64) -> Leg {
        let (sender, answer) = mpsc::channel();
        let key = key(session, tool);
        let buffered = self.take_buffered(session, tool, now);
        let mut state = self.state();
        state.next += 1;
        let ticket = state.next;
        match buffered {
            Some(decision) => drop(sender.send(Ok(decision))),
            None => {
                if let Some((_, older)) = state.waiters.insert(key.clone(), (ticket, sender)) {
                    let _ = older.send(Err(failure(WaitFailure::Superseded, "permesso: richiesta sostituita da una più recente")));
                }
            }
        }
        drop(state);
        Leg { bridge: self.clone(), key, ticket, answer }
    }

    /// The decision delivered while no leg was in flight, taken out.
    pub fn take_buffered(&self, session: &str, tool: &str, now: i64) -> Option<String> {
        let (decision, stale_at) = self.state().buffered.remove(&key(session, tool))?;
        (now < stale_at).then_some(decision)
    }

    /// The person pressed. False when no request of this row is open.
    pub fn deliver(&self, session: &str, tool: &str, decision: &str, now: i64, buffer_ttl_ms: i64) -> bool {
        let key = key(session, tool);
        {
            let state = self.state();
            if state.open(session, tool).is_none() && !state.waiters.contains_key(&key) {
                return false;
            }
        }
        self.end(session, tool);
        let mut state = self.state();
        match state.waiters.remove(&key) {
            Some((_, waiter)) => drop(waiter.send(Ok(decision.to_string()))),
            None => drop(state.buffered.insert(key, (decision.to_string(), now + buffer_ttl_ms))),
        }
        true
    }

    pub fn has_pending(&self, session: &str, tool: &str) -> bool {
        self.state().open(session, tool).is_some()
    }

    /// The panel went on a row whose id differs from the request's.
    pub fn alias(&self, session: &str, tool: &str, alias: &str) {
        if alias == tool {
            return;
        }
        let alias_key = key(session, alias);
        let mut state = self.state();
        match state.aliases.iter_mut().find(|(a, _, _)| *a == alias_key) {
            Some(entry) => entry.1 = tool.to_string(),
            None => state.aliases.push((alias_key, tool.to_string(), alias.to_string())),
        }
    }

    /// Which open request the click on this row belongs to.
    pub fn resolve(&self, session: &str, tool: &str) -> Option<String> {
        let state = self.state();
        if state.open(session, tool).is_some() {
            return Some(tool.to_string());
        }
        let alias_key = key(session, tool);
        let target = &state.aliases.iter().find(|(a, _, _)| *a == alias_key)?.1;
        state.open(session, target).map(|_| target.clone())
    }

    /// Allows every open request of the session: `(tool use, row ids)`.
    pub fn allow_pending(&self, session: &str, now: i64) -> Vec<(String, Vec<String>)> {
        let open: Vec<(String, Vec<String>)> = {
            let state = self.state();
            let prefix = key(session, "");
            state
                .active
                .iter()
                .filter(|(s, _, _)| s == session)
                .map(|(_, tool, _)| {
                    let rows = state.aliases.iter().filter(|(a, t, _)| t == tool && a.starts_with(&prefix)).map(|(_, _, row)| row.clone()).collect();
                    (tool.clone(), rows)
                })
                .collect()
        };
        open.into_iter().filter(|(tool, _)| self.deliver(session, tool, "allow", now, DEFAULT_BUFFER_TTL_MS)).collect()
    }

    pub fn session_has_pending(&self, session: &str) -> bool {
        self.state().session_open(session)
    }

    /// The age of the oldest open request of the session.
    pub fn pending_age_ms(&self, session: &str, now: i64) -> Option<i64> {
        self.state().active.iter().filter(|(s, _, _)| s == session).map(|(_, _, at)| now - at).max()
    }

    /// Unblocks one request with an error.
    pub fn cancel(&self, session: &str, tool: &str, reason: &str) {
        let announce = {
            let mut state = self.state();
            let removed = state.remove(session, tool);
            let key = key(session, tool);
            if let Some((_, waiter)) = state.waiters.remove(&key) {
                let _ = waiter.send(Err(failure(WaitFailure::Cancelled, &format!("permesso: {reason}"))));
            }
            state.buffered.remove(&key);
            removed && !state.session_open(session)
        };
        if announce {
            self.released(session);
        }
    }

    /// Unblocks every open request of the session; one announcement, if it was held.
    pub fn cancel_session(&self, session: &str, reason: &str) {
        let held = {
            let mut state = self.state();
            let tools: Vec<String> = state.active.iter().filter(|(s, _, _)| s == session).map(|(_, t, _)| t.clone()).collect();
            for tool in &tools {
                state.remove(session, tool);
                let key = key(session, tool);
                if let Some((_, waiter)) = state.waiters.remove(&key) {
                    let _ = waiter.send(Err(failure(WaitFailure::Cancelled, &format!("permesso: {reason}"))));
                }
                state.buffered.remove(&key);
            }
            !tools.is_empty()
        };
        if held {
            self.released(session);
        }
    }
}
