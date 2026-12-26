//! An answer whose asker is gone is owed to the model until it gets there
//! (`server/lib/answer-relay.ts`). Writes no table: the row is settled by the host.
//!
//! The host calls [`AnswerRelay::on_turn_ended`] after every finished turn and
//! [`AnswerRelay::pump`] when a timer it armed for the relay fires.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::{json, Value};

use crate::ports::{QuestionText, RelayHost, RouteReply};

const RETRY_FIRST_MS: i64 = 1_000;
const RETRY_MAX_MS: i64 = 60_000;

/// An answer owed to the model.
#[derive(Debug, Clone, PartialEq)]
pub struct OwedAnswer {
    pub session_key: String,
    /// The question's tool call: the answer's identity from end to end.
    pub tool_call_id: String,
    /// The row carrying the tool call.
    pub row_id: Option<String>,
    /// The user message: the question quoted, the answer under it.
    pub content: String,
}

/// The answers one message of the chat route took with it.
#[derive(Debug, Clone, PartialEq)]
pub struct Carry {
    pub id: u64,
    pub session_key: String,
    /// Oldest first.
    pub answers: Vec<OwedAnswer>,
    pub turn_started: bool,
}

struct Retry {
    at: i64,
    ms: i64,
    armed: Option<u64>,
}

#[derive(Default)]
struct State {
    owed: HashMap<String, VecDeque<OwedAnswer>>,
    /// Insertion order of `owed`, for the release of a hold.
    order: Vec<String>,
    carrying: HashMap<String, Vec<Carry>>,
    posting: HashSet<String>,
    delay_logged: HashSet<String>,
    retry: HashMap<String, Retry>,
    holds: usize,
    disposed: bool,
    next_carry: u64,
}

pub struct AnswerRelay {
    host: Arc<dyn RelayHost>,
    state: Mutex<State>,
}

impl AnswerRelay {
    pub fn new(host: Arc<dyn RelayHost>) -> Self {
        Self { host, state: Mutex::default() }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn set_queue(state: &mut State, session: &str, queue: VecDeque<OwedAnswer>) {
        if queue.is_empty() {
            state.owed.remove(session);
            state.order.retain(|s| s != session);
        } else {
            if !state.owed.contains_key(session) {
                state.order.push(session.to_owned());
            }
            state.owed.insert(session.to_owned(), queue);
        }
    }

    fn failed_for(&self, state: &mut State, session: &str) {
        let last = state.retry.get(session);
        if let Some(timer) = last.and_then(|r| r.armed) {
            self.host.clear_timer(timer);
        }
        let ms = last.map_or(RETRY_FIRST_MS, |r| (r.ms * 2).min(RETRY_MAX_MS));
        state.retry.insert(session.to_owned(), Retry { at: self.host.now_ms() + ms, ms, armed: None });
    }

    fn clear_retry(&self, state: &mut State, session: &str) {
        if let Some(timer) = state.retry.remove(session).and_then(|r| r.armed) {
            self.host.clear_timer(timer);
        }
    }

    fn log_delay(&self, state: &mut State, owed: &OwedAnswer, why: &str) {
        if state.delay_logged.insert(owed.tool_call_id.clone()) {
            self.host.log(&format!("{} {}: {why}, the answer stays owed to the next turn end", owed.session_key, owed.tool_call_id));
        }
    }

    async fn post(&self, owed: &OwedAnswer) {
        let body = json!({
            "sessionKey": owed.session_key,
            "messages": [{ "role": "user", "content": owed.content }],
            "questionAnswer": { "toolCallId": owed.tool_call_id },
        });
        let reply = self.host.post_chat(body).await;
        let mut state = self.state();
        let (status, code) = match reply {
            Ok(Some(RouteReply { status, .. })) if (200..300).contains(&status) => return,
            Ok(Some(RouteReply { status, code })) => (Some(status), if status == 409 { code } else { None }),
            Ok(None) => (None, None),
            Err(error) => {
                self.failed_for(&mut state, &owed.session_key);
                self.log_delay(&mut state, owed, &error);
                return;
            }
        };
        if matches!(code.as_deref(), Some("stream_in_flight" | "answer_not_owed")) {
            return;
        }
        self.failed_for(&mut state, &owed.session_key);
        let status = status.map_or_else(|| "nothing".into(), |s| s.to_string());
        let code = code.filter(|c| !c.is_empty()).map_or_else(String::new, |c| format!(" {c}"));
        self.log_delay(&mut state, owed, &format!("the chat route answered {status}{code}"));
    }

    /// Posts the oldest answer the session owes, if the session is free.
    pub async fn pump(&self, session: &str) {
        let head = {
            let mut state = self.state();
            let Some(head) = state.owed.get(session).and_then(|q| q.front()).cloned() else { return };
            if state.disposed || state.holds > 0 || state.posting.contains(session) || self.host.is_busy(session) {
                return;
            }
            if let Some(wait) = state.retry.get_mut(session) {
                let now = self.host.now_ms();
                if now < wait.at {
                    // A timer that fired is spent: the host's call disarms it.
                    if wait.armed.is_none() {
                        wait.armed = Some(self.host.set_timer(session, wait.at - now));
                    }
                    return;
                }
                wait.armed = None;
            }
            state.posting.insert(session.to_owned());
            head
        };
        self.post(&head).await;
        self.state().posting.remove(session);
    }

    /// A timer set through [`RelayHost::set_timer`] fired.
    pub async fn on_timer(&self, session: &str) {
        if let Some(wait) = self.state().retry.get_mut(session) {
            wait.armed = None;
        }
        self.pump(session).await;
    }

    /// Queues an owed answer; a second call for the same tool call is a no-op.
    pub async fn enqueue(&self, owed: OwedAnswer) {
        let session = owed.session_key.clone();
        {
            let mut state = self.state();
            let same = |o: &OwedAnswer| o.tool_call_id == owed.tool_call_id;
            let carried = state.carrying.get(&session).is_some_and(|c| c.iter().any(|c| c.answers.iter().any(same)));
            let mut queue = state.owed.get(&session).cloned().unwrap_or_default();
            if carried || queue.iter().any(same) {
                return;
            }
            queue.push_back(owed);
            Self::set_queue(&mut state, &session, queue);
        }
        self.pump(&session).await;
    }

    fn take(&self, session: &str, pick: impl Fn(&OwedAnswer) -> bool) -> Option<Carry> {
        let mut state = self.state();
        let (answers, rest): (VecDeque<_>, VecDeque<_>) = state.owed.get(session)?.iter().cloned().partition(|o| pick(o));
        if answers.is_empty() {
            return None;
        }
        Self::set_queue(&mut state, session, rest);
        state.next_carry += 1;
        let carry = Carry { id: state.next_carry, session_key: session.to_owned(), answers: answers.into(), turn_started: false };
        state.carrying.entry(session.to_owned()).or_default().push(carry.clone());
        Some(carry)
    }

    /// The route, writing the relay's own message: is the answer still owed?
    pub fn claim(&self, session: &str, tool_call_id: &str) -> Option<Carry> {
        self.take(session, |o| o.tool_call_id == tool_call_id)
    }

    /// The route, about to write a person's message: every answer the session owes.
    pub fn take_owed(&self, session: &str) -> Option<Carry> {
        self.take(session, |_| true)
    }

    /// The route marks that the message's stream started.
    pub fn mark_turn_started(&self, carry: &Carry) {
        if let Some(list) = self.state().carrying.get_mut(&carry.session_key) {
            for c in list.iter_mut().filter(|c| c.id == carry.id) {
                c.turn_started = true;
            }
        }
    }

    fn release(state: &mut State, carry: &Carry) -> bool {
        let Some(list) = state.carrying.get_mut(&carry.session_key) else { return false };
        let before = list.len();
        list.retain(|c| c.id != carry.id);
        let found = list.len() < before;
        if list.is_empty() {
            state.carrying.remove(&carry.session_key);
        }
        found
    }

    fn give_back(&self, state: &mut State, carry: &Carry, why: &str) {
        if !Self::release(state, carry) {
            return;
        }
        let session = carry.session_key.as_str();
        let queued = state.owed.get(session).cloned().unwrap_or_default();
        let back: Vec<OwedAnswer> = carry.answers.iter().filter(|o| !queued.iter().any(|q| q.tool_call_id == o.tool_call_id)).cloned().collect();
        let queue = back.iter().cloned().chain(queued).collect();
        Self::set_queue(state, session, queue);
        self.failed_for(state, session);
        for owed in &back {
            self.log_delay(state, owed, why);
        }
    }

    /// The turn that carries them has started: the rows say `sent`.
    pub fn heard(&self, carry: &Carry) {
        {
            let mut state = self.state();
            if state.disposed || !Self::release(&mut state, carry) {
                return;
            }
            self.clear_retry(&mut state, &carry.session_key);
            for owed in &carry.answers {
                state.delay_logged.remove(&owed.tool_call_id);
            }
        }
        for owed in &carry.answers {
            self.host.settle(owed);
        }
    }

    /// The message that took them ended without starting its turn.
    pub fn not_carried(&self, carry: &Carry) {
        let mut state = self.state();
        self.give_back(&mut state, carry, "the message that carried it never started its turn");
    }

    /// The turn of a session ended.
    pub async fn on_turn_ended(&self, session: &str) {
        {
            let mut state = self.state();
            if state.disposed {
                return;
            }
            let failed: Vec<Carry> = state.carrying.get(session).into_iter().flatten().filter(|c| c.turn_started).cloned().collect();
            for carry in &failed {
                self.give_back(&mut state, carry, "the turn that carried it ended before the model heard anything");
            }
            if !failed.is_empty() || !state.owed.contains_key(session) {
                return;
            }
        }
        self.pump(session).await;
    }

    /// Nothing is posted until [`AnswerRelay::release_hold`] is called as many times.
    pub fn hold(&self) {
        self.state().holds += 1;
    }

    pub async fn release_hold(&self) {
        let sessions = {
            let mut state = self.state();
            if state.holds == 0 {
                return;
            }
            state.holds -= 1;
            if state.holds > 0 {
                return;
            }
            state.order.clone()
        };
        for session in sessions {
            self.pump(&session).await;
        }
    }

    /// Stops for good: no post, no timer.
    pub fn dispose(&self) {
        let mut state = self.state();
        state.disposed = true;
        let sessions: Vec<String> = state.retry.keys().cloned().collect();
        for session in sessions {
            self.clear_retry(&mut state, &session);
        }
    }
}

/// Calls `heard` once, at the model's first event on a turn that carries answers.
#[derive(Default)]
pub struct FirstModelEvent {
    done: bool,
}

impl FirstModelEvent {
    /// `true` when this handler event is the first word of the model.
    pub fn on(&mut self, handler: &str) -> bool {
        if self.done || matches!(handler, "onError" | "onAborted" | "onRetry") {
            return false;
        }
        self.done = true;
        true
    }
}

/// The owed answer a stored tool call still carries: answered and marked `queued`.
pub fn owed_answer_of(call: &Value, session_key: Option<&str>, row_id: &str, text: &dyn QuestionText) -> Option<OwedAnswer> {
    if call["answerRelay"] != "queued" {
        return None;
    }
    let id = call["id"].as_str()?;
    let session = session_key.filter(|s| !s.is_empty())?;
    Some(OwedAnswer {
        session_key: session.to_owned(),
        tool_call_id: id.to_owned(),
        row_id: Some(row_id.to_owned()),
        content: text.answer_message(call)?,
    })
}
