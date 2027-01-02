//! `server/lib/ask-user-bridge.ts`: the rendez-vous of `ask_user_question`.
//!
//! The maps and timers of the module are [`AskUserBridge`]. It owns no thread:
//! the host calls [`AskUserBridge::run_due`] when [`AskUserBridge::next_deadline`]
//! passes, and a waiter is a callback (a oneshot sender, for an async route).

use std::sync::{Arc, Mutex, MutexGuard};

use serde::Serialize;
use serde_json::Value;

use super::human_hold_events::{HumanHoldChange, HumanHoldEvents};
use crate::ports::Clock;
use crate::server::sqlite_busy::{is_sqlite_busy, write_when_free, BUSY_RETRY_DELAYS_MS};

/// `Record<string, string>` of the person's answers.
pub type Answers = Value;

pub const ASK_LEG_MS: i64 = 25 * 1000;
pub const ASK_TRANSPORT_CEILING_MS: i64 = 2_147_483_647;
pub const ASK_BUFFER_TTL_MS: i64 = 2 * 60 * 1000;
pub const ASK_POLL_LIVE_MS: i64 = 150_000;

/// What the chat says to somebody who answered an old panel (stored text).
pub const ASK_NOT_CURRENT_LINE: &str =
    "Questa risposta era per una domanda che non e' quella aperta adesso in questa chat: non e' stata consegnata e non e' partito niente."; // allow-italian: shown in the chat

/// `AskWaitError`: `code` is "timeout", "cancelled" or "superseded".
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct AskWaitError {
    pub code: &'static str,
    pub message: String,
}

pub type WaitSettled = Box<dyn FnOnce(Result<Answers, AskWaitError>) + Send>;
/// `Err` is what the delivery threw; a busy database is retried later.
pub type OnUnclaimed = Arc<dyn Fn(&Answers) -> Result<(), String> + Send + Sync>;

/// `AskUserBridgeOptions`.
#[derive(Clone, Default)]
pub struct AskUserBridgeOptions {
    pub timeout_ms: Option<i64>,
    pub buffer_ttl_ms: Option<i64>,
    pub on_unclaimed: Option<OnUnclaimed>,
    pub tool_call_id: Option<String>,
    pub questions: Option<Vec<String>>,
}

/// The identity of a leg or of an answer.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AskIdentity {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub questions: Option<Vec<String>>,
}

impl AskIdentity {
    fn tool(&self) -> Option<&str> {
        self.tool_call_id.as_deref().filter(|t| !t.is_empty())
    }
}

struct Waiter {
    settle: WaitSettled,
    due: i64,
    order: u64,
}

struct Buffered {
    answers: Answers,
    due: i64,
    order: u64,
    identity: AskIdentity,
    on_unclaimed: Option<OnUnclaimed>,
}

struct OpenAsk {
    started_at: i64,
    last_leg_at: i64,
    identity: AskIdentity,
}

/// Maps in insertion order, as a JavaScript `Map` iterates.
#[derive(Default)]
struct State {
    waiters: Vec<(String, Waiter)>,
    buffered: Vec<(String, Buffered)>,
    active: Vec<(String, OpenAsk)>,
    order: u64,
}

fn take<T>(map: &mut Vec<(String, T)>, key: &str) -> Option<T> {
    let at = map.iter().position(|(k, _)| k == key)?;
    Some(map.remove(at).1)
}

fn get<'a, T>(map: &'a mut [(String, T)], key: &str) -> Option<&'a mut T> {
    map.iter_mut().find(|(k, _)| k == key).map(|(_, v)| v)
}

/// Same questions, same order, compared as the panel shows them.
pub fn same_questions(a: &[String], b: &[String]) -> bool {
    use crate::shared::provider_hold::js_trim;
    a.len() == b.len() && a.iter().zip(b).all(|(x, y)| js_trim(x) == js_trim(y))
}

/// May a leg with this identity collect this buffered answer?
pub fn buffered_answer_fits(buf: &AskIdentity, leg: &AskIdentity) -> bool {
    if buf.tool().is_none() && buf.questions.is_none() {
        return true;
    }
    if let (Some(leg), Some(buf)) = (leg.tool(), buf.tool()) {
        return leg == buf;
    }
    if let (Some(leg), Some(buf)) = (&leg.questions, &buf.questions) {
        return same_questions(leg, buf);
    }
    leg.tool().is_none() && leg.questions.is_none()
}

/// What a stale-turn sweeper should do: "none", "defer" or "close-ask".
pub fn pending_ask_verdict(ask_age_ms: Option<i64>, child_alive: Option<bool>) -> &'static str {
    match (ask_age_ms, child_alive) {
        (None, _) => "none",
        (_, Some(false)) => "close-ask",
        _ => "defer",
    }
}

pub struct AskUserBridge {
    clock: Arc<dyn Clock>,
    holds: Arc<HumanHoldEvents>,
    state: Mutex<State>,
}

impl AskUserBridge {
    pub fn new(clock: Arc<dyn Clock>, holds: Arc<HumanHoldEvents>) -> Self {
        Self { clock, holds, state: Mutex::default() }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// The first leg opens the ask; later legs renew its sign of life. `now` is
    /// when it opened (default: the clock).
    pub fn begin_ask(&self, session_key: &str, now: Option<i64>, text: Option<&str>) {
        let now = now.unwrap_or_else(|| self.clock.now_ms());
        {
            let mut state = self.state();
            let seen = self.clock.now_ms();
            if let Some(open) = get(&mut state.active, session_key) {
                open.last_leg_at = seen;
                return;
            }
            let open = OpenAsk { started_at: now, last_leg_at: seen, identity: AskIdentity::default() };
            state.active.push((session_key.to_string(), open));
        }
        self.holds.emit_human_hold_change(&HumanHoldChange {
            session_key: session_key.to_string(),
            phase: "held",
            source: "ask",
            id: Some(format!("ask:{now}")),
            text: text.filter(|t| !t.is_empty()).map(str::to_string),
        });
    }

    /// Answered or cancelled. Idempotent.
    pub fn end_ask(&self, session_key: &str) {
        if take(&mut self.state().active, session_key).is_some() {
            self.holds.emit_human_hold_change(&HumanHoldChange {
                session_key: session_key.to_string(),
                phase: "released",
                source: "ask",
                id: None,
                text: None,
            });
        }
    }

    /// One poll leg. `settle` runs once: now if the answer is buffered, else
    /// when it arrives, the leg expires or the ask ends.
    pub fn wait_for_answer(
        &self,
        session_key: &str,
        opts: AskUserBridgeOptions,
        settle: impl FnOnce(Result<Answers, AskWaitError>) + Send + 'static,
    ) {
        let timeout = opts.timeout_ms.unwrap_or(ASK_LEG_MS);
        let leg = AskIdentity { tool_call_id: opts.tool_call_id, questions: opts.questions };
        let mut state = self.state();
        if state.buffered.iter().any(|(k, b)| k == session_key && buffered_answer_fits(&b.identity, &leg)) {
            let answers = take(&mut state.buffered, session_key).map(|b| b.answers);
            drop(state);
            if let Some(answers) = answers {
                settle(Ok(answers));
            }
            return;
        }
        let existing = take(&mut state.waiters, session_key);
        if let Some(open) = get(&mut state.active, session_key) {
            open.identity.tool_call_id = leg.tool().map(str::to_string);
            open.identity.questions = leg.questions.clone().filter(|q| !q.is_empty());
        }
        state.order += 1;
        let waiter = Waiter { settle: Box::new(settle), due: self.clock.now_ms() + timeout, order: state.order };
        state.waiters.push((session_key.to_string(), waiter));
        drop(state);
        if let Some(old) = existing {
            (old.settle)(Err(AskWaitError {
                code: "superseded",
                message: "ask_user_question: superseded by a newer question".to_string(),
            }));
        }
    }

    pub fn open_ask_identity(&self, session_key: &str) -> Option<AskIdentity> {
        get(&mut self.state().active, session_key).map(|o| o.identity.clone())
    }

    fn hand_on(&self, session_key: &str, on_unclaimed: Option<OnUnclaimed>, answers: Answers) {
        let Some(on_unclaimed) = on_unclaimed else { return };
        let label = format!("unclaimed answer of {session_key}");
        let written = write_when_free(
            label.clone(),
            move || on_unclaimed(&answers),
            |error: &String| is_sqlite_busy("", error),
            BUSY_RETRY_DELAYS_MS,
            |message, error| eprintln!("{message} {error}"),
        );
        if let Err(error) = written {
            eprintln!("[ask-user] {label}: {error}");
        }
    }

    /// `true`: a blocked handler, or the next leg, picks the answer up. Bun
    /// always returns true.
    pub fn deliver_answer(&self, session_key: &str, answers: Answers, opts: AskUserBridgeOptions) -> bool {
        self.end_ask(session_key);
        let mut state = self.state();
        if let Some(waiter) = take(&mut state.waiters, session_key) {
            drop(state);
            (waiter.settle)(Ok(answers));
            return true;
        }
        let ttl = opts.buffer_ttl_ms.unwrap_or(ASK_BUFFER_TTL_MS);
        let identity = AskIdentity { tool_call_id: opts.tool_call_id, questions: opts.questions };
        let mut displaced = None;
        state.order += 1;
        let (order, due) = (state.order, self.clock.now_ms() + ttl);
        let entry = Buffered {
            answers,
            due,
            order,
            identity: AskIdentity {
                tool_call_id: identity.tool().map(str::to_string),
                questions: identity.questions.clone().filter(|q| !q.is_empty()),
            },
            on_unclaimed: opts.on_unclaimed,
        };
        match get(&mut state.buffered, session_key) {
            Some(prev) => {
                let same = buffered_answer_fits(&prev.identity, &identity) && buffered_answer_fits(&identity, &prev.identity);
                let prev = std::mem::replace(prev, entry);
                if !same {
                    displaced = Some(prev);
                }
            }
            None => state.buffered.push((session_key.to_string(), entry)),
        }
        drop(state);
        if let Some(prev) = displaced {
            self.hand_on(session_key, prev.on_unclaimed, prev.answers);
        }
        true
    }

    /// Drops the buffered copy of the answer this leg collected another way.
    pub fn forget_buffered_answer(&self, session_key: &str, leg: &AskIdentity) {
        let mut state = self.state();
        if state.buffered.iter().any(|(k, b)| k == session_key && buffered_answer_fits(&b.identity, leg)) {
            take(&mut state.buffered, session_key);
        }
    }

    /// An answer still waits here for the next leg of this session.
    pub fn holds_answer(&self, session_key: &str) -> bool {
        let now = self.clock.now_ms();
        self.state().buffered.iter().any(|(k, b)| k == session_key && b.due > now)
    }

    pub fn has_pending_ask(&self, session_key: &str) -> bool {
        self.state().active.iter().any(|(k, _)| k == session_key)
    }

    pub fn ask_still_polled(&self, session_key: &str, now: Option<i64>) -> bool {
        let now = now.unwrap_or_else(|| self.clock.now_ms());
        get(&mut self.state().active, session_key).is_some_and(|o| now - o.last_leg_at <= ASK_POLL_LIVE_MS)
    }

    pub fn pending_ask_keys(&self) -> Vec<String> {
        self.state().active.iter().map(|(k, _)| k.clone()).collect()
    }

    pub fn pending_ask_age_ms(&self, session_key: &str, now: Option<i64>) -> Option<i64> {
        let now = now.unwrap_or_else(|| self.clock.now_ms());
        get(&mut self.state().active, session_key).map(|o| now - o.started_at)
    }

    pub fn cancel_ask(&self, session_key: &str, reason: Option<&str>) {
        self.end_ask(session_key);
        let waiter = {
            let mut state = self.state();
            take(&mut state.buffered, session_key);
            take(&mut state.waiters, session_key)
        };
        if let Some(waiter) = waiter {
            let reason = reason.unwrap_or("cancelled");
            (waiter.settle)(Err(AskWaitError { code: "cancelled", message: format!("ask_user_question: {reason}") }));
        }
    }

    /// When the next timer is due.
    pub fn next_deadline(&self) -> Option<i64> {
        let state = self.state();
        state.waiters.iter().map(|(_, w)| w.due).chain(state.buffered.iter().map(|(_, b)| b.due)).min()
    }

    /// Fires the timers that are due, in the order JavaScript would.
    pub fn run_due(&self) {
        enum Due {
            Leg(Waiter),
            Buffer(String, Buffered),
        }
        loop {
            let now = self.clock.now_ms();
            let fired = {
                let mut state = self.state();
                let leg = state.waiters.iter().filter(|(_, w)| w.due <= now).map(|(k, w)| (w.due, w.order, k)).min();
                let buf = state.buffered.iter().filter(|(_, b)| b.due <= now).map(|(k, b)| (b.due, b.order, k)).min();
                let (key, is_leg) = match (leg, buf) {
                    (Some(l), Some(b)) if (l.0, l.1) < (b.0, b.1) => (l.2.clone(), true),
                    (_, Some(b)) => (b.2.clone(), false),
                    (Some(l), None) => (l.2.clone(), true),
                    (None, None) => return,
                };
                if is_leg {
                    take(&mut state.waiters, &key).map(Due::Leg)
                } else {
                    take(&mut state.buffered, &key).map(|b| Due::Buffer(key, b))
                }
            };
            match fired {
                Some(Due::Leg(w)) => (w.settle)(Err(AskWaitError {
                    code: "timeout",
                    message: "ask_user_question: poll leg expired".to_string(),
                })),
                Some(Due::Buffer(key, b)) => self.hand_on(&key, b.on_unclaimed, b.answers),
                None => return,
            }
        }
    }
}
