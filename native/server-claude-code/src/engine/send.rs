//! The turns the server asks for: send, wait, stop, answer, reset.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{oneshot, watch, Notify};
use topics_server_core::js;

use super::process::killed_cause;
use super::steer::Steering;
use super::{aborted, emit, now, ClaudeCodeProvider, Inner, Queued, Rec, State, Waiting};
use crate::api::{AbortReason, Error, SendOptions, Sink};
use crate::provider::events::invoked_command_name;
use crate::provider::history_replay::{load_active_branch_for_replay, render_recap_prologue, render_replay_prologue};
use crate::provider::{api_outage, user_turn};
use crate::turn::persistent_process::{
    background_alive, cli_busy_for_send, cli_in_own_turn, quiet_since, turn_in_flight, ClosedWhy, KillCause, OwedChange,
    StoppedExit,
};
use crate::turn::woken::{self, WakeTicket};

/// `{runId?, notSent?}` of `sendChat`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SendOutcome {
    pub run_id: Option<String>,
    /// Nothing was written anywhere.
    pub not_sent: bool,
}

impl SendOutcome {
    fn not_sent() -> Self {
        Self { run_id: None, not_sent: true }
    }
}

#[derive(Clone, Default)]
struct Message {
    text: String,
    row_id: Option<String>,
    reset_fallback: Option<String>,
    slash_context: Option<String>,
    reset_fallback_slash: Option<String>,
}

/// Removes the waiting entry however the wait ends.
struct WaitingEntry<'a> {
    inner: &'a Inner,
    key: &'a str,
    entry: Arc<Waiting>,
}

impl<'a> WaitingEntry<'a> {
    fn register(inner: &'a Inner, st: &mut State, key: &'a str, handler: Sink, behind_cli_turn: bool) -> Self {
        let entry = Arc::new(Waiting { handler, cancelled: AtomicBool::new(false), wake: Arc::new(Notify::new()), behind_cli_turn });
        st.waiting.insert(key.to_owned(), entry.clone());
        Self { inner, key, entry }
    }
}

impl Drop for WaitingEntry<'_> {
    fn drop(&mut self) {
        let mut st = self.inner.lock();
        if st.waiting.get(self.key).is_some_and(|w| Arc::ptr_eq(w, &self.entry)) {
            st.waiting.remove(self.key);
        }
    }
}

/// Keeps a record alive across awaits.
pub(super) struct Hold {
    inner: Arc<Inner>,
    pub id: u64,
}

impl Hold {
    /// The caller holds the lock and counted the hold in `rec`.
    pub(super) fn counted(inner: Arc<Inner>, id: u64) -> Self {
        Self { inner, id }
    }
}

impl Drop for Hold {
    fn drop(&mut self) {
        let mut st = self.inner.lock();
        if let Some(rec) = st.recs.get_mut(&self.id) {
            rec.holds = rec.holds.saturating_sub(1);
        }
        st.collect(self.id);
    }
}

impl Inner {
    pub(super) fn hold(self: &Arc<Self>, st: &mut State, id: u64) -> Option<Hold> {
        st.recs.get_mut(&id)?.holds += 1;
        Some(Hold::counted(self.clone(), id))
    }

    /// `applyFastMode`: brings the session to the wanted state before the turn.
    async fn apply_fast_mode(self: &Arc<Self>, key: &str, want: bool) {
        let (cmd, held, ready) = {
            let mut st = self.lock();
            let Some(cmd) = self.deps.host.fast_mode_command(st.fast_mode.as_ref(), want) else { return };
            let Some((id, ready)) = st.pooled(key).filter(|r| r.pp.alive).map(|r| (r.id, r.pp.ready.clone())) else { return };
            let Some(held) = self.hold(&mut st, id) else { return };
            (cmd, held, ready)
        };
        wait_ready(ready).await;
        let line = json!({ "type": "user", "message": { "role": "user", "content": [{ "type": "text", "text": cmd }] } });
        self.with(held.id, |_, rec| rec.pp.io.write_stdin(&format!("{}\n", js::stringify(&line)), None));
    }

    async fn process_for_turn(self: &Arc<Self>, key: &str, handler: &Sink) -> Result<Option<Hold>, Error> {
        let wait_ms = self.timing.stopped_child_exit_wait_ms;
        let (waiting, existing, held, tail) = {
            let mut st = self.lock();
            let existing = st.pool.get(key).copied();
            // Registered before the tail too: a Stop while it lands must find this send.
            let waiting = WaitingEntry::register(self, &mut st, key, handler.clone(), false);
            let held = existing.and_then(|id| self.hold(&mut st, id));
            let tail = existing.and_then(|id| st.recs.get(&id)).and_then(|r| r.pp.exit_tail.clone());
            (waiting, existing, held, tail)
        };
        // Replaced first, the tail's frames would reach the new child's handlers.
        if let Some(mut tail) = tail {
            let _ = tail.wait_for(|done| *done).await;
        }
        if let Some(id) = existing {
            let stopping = {
                let st = self.lock();
                st.recs
                    .get(&id)
                    .filter(|r| r.pp.alive && !waiting.entry.is_cancelled())
                    .and_then(|r| r.pp.stopped_exit.as_ref().map(|s| s.done.clone()))
            };
            if let Some(mut done) = stopping {
                let exited = tokio::time::timeout(Duration::from_millis(wait_ms), done.wait_for(|d| *d)).await.is_ok();
                let mut st = self.lock();
                if !exited {
                    self.with_locked(&mut st, id, |st, rec| {
                        if rec.pp.alive {
                            eprintln!("[claude-code] {key}: the stopped child did not exit within {wait_ms} ms, killing it before the next turn");
                            self.kill_process(st, rec, KillCause::StoppedChild);
                        }
                    });
                }
                if st.pool.get(key) == Some(&id) {
                    self.unpool(&mut st, key);
                }
            }
        }
        drop(held);
        let found = {
            let mut st = self.lock();
            if waiting.entry.is_cancelled() {
                Ok(None)
            } else {
                self.get_or_create(&mut st, key).map(|id| self.hold(&mut st, id))
            }
        };
        drop(waiting);
        found
    }

    /// A message is never written into a turn it did not start.
    async fn wait_out_cli_turn(self: &Arc<Self>, key: &str, mut held: Hold, handler: &Sink) -> Result<Option<Hold>, Error> {
        loop {
            let (waiting, notify) = {
                let mut st = self.lock();
                let busy = st.recs.get(&held.id).is_some_and(|r| cli_busy_for_send(&r.pp, handler, now()));
                if !busy {
                    return Ok(Some(held));
                }
                let waiting = WaitingEntry::register(self, &mut st, key, handler.clone(), true);
                let notify = waiting.entry.wake.clone();
                (waiting, notify)
            };
            println!("[claude-code] {key}: the CLI is in a turn of its own, the message waits for its end");
            loop {
                let go = self.with(held.id, |_, rec| {
                    let go = !waiting.entry.is_cancelled() && rec.pp.alive && cli_busy_for_send(&rec.pp, handler, now());
                    if go {
                        rec.pp.cli_idle_wake = Some(notify.clone());
                    }
                    go
                });
                if go != Some(true) {
                    break;
                }
                let recheck = Duration::from_millis(self.timing.cli_turn_recheck_ms);
                let _ = tokio::time::timeout(recheck, notify.notified()).await;
            }
            let cancelled = waiting.entry.is_cancelled();
            drop(waiting);
            let still_ours = {
                let mut st = self.lock();
                if let Some(rec) = st.recs.get_mut(&held.id) {
                    if rec.pp.cli_idle_wake.as_ref().is_some_and(|w| Arc::ptr_eq(w, &notify)) {
                        rec.pp.cli_idle_wake = None;
                    }
                }
                st.recs.get(&held.id).is_some_and(|r| r.pp.alive && st.is_pooled(r))
            };
            if cancelled {
                return Ok(None);
            }
            if still_ours {
                return Ok(Some(held));
            }
            held = match self.process_for_turn(key, handler).await? {
                Some(next) => next,
                None => return Ok(None),
            };
        }
    }

    fn recap_prologue(&self, key: &str) -> Option<String> {
        // The shared handoff first; the prose replay when the store cannot rebuild the thread.
        if let Some(recap) = self.deps.host.handoff_from_store(key).filter(|r| !r.is_empty()) {
            println!("[claude-code] Injected recap prologue ({} chars, with tool calls) for {key}", recap.encode_utf16().count());
            return Some(render_recap_prologue(&recap));
        }
        match load_active_branch_for_replay(self.deps.db.as_ref(), key) {
            Ok(turns) if !turns.is_empty() => {
                println!("[claude-code] Injected recap prologue ({} prior turns) for {key}", turns.len());
                Some(render_replay_prologue(&turns))
            }
            Ok(_) => None,
            Err(err) => {
                eprintln!("[claude-code] History replay failed for {key}: {err}");
                None
            }
        }
    }

    /// Resets the record for a new turn and builds the stdin line.
    fn open_turn(&self, rec: &mut Rec, message: &Message, handler: &Sink) -> String {
        let pp = &mut rec.pp;
        pp.stream_handler = Some(handler.clone());
        pp.pre_registered = None;
        pp.full_text.clear();
        pp.streamed_text = None;
        pp.command_turn = invoked_command_name(&message.text);
        pp.synthetic_held = None;
        pp.command_outcome = None;
        pp.active_tool_calls.clear();
        pp.settled_tool_calls.clear();
        pp.billed_call_ids.clear();
        pp.streaming_tool_inputs.clear();
        pp.args_finalized.clear();
        pp.attributed_tool_calls.clear();
        pp.sidechain.clear();
        self.start_heartbeat(rec);
        // A turn in flight is not idle.
        self.clear_inactivity(rec);
        // The flag stays up until the line is written: a turn that stops first still owes the recap.
        let mut prologue = None;
        if rec.pp.needs_history_replay {
            prologue = self.recap_prologue(&rec.pp.session_key);
        }
        let content = user_turn::build_user_turn_content(&message.text, prologue.as_deref(), message.slash_context.as_deref());
        let line = json!({ "type": "user", "message": { "role": "user", "content": content } });
        format!("{}\n", js::stringify(&line))
    }

    async fn send_internal(self: &Arc<Self>, key: &str, mut message: Message, handler: Sink) -> Result<SendOutcome, Error> {
        let mut retried_reset = false;
        loop {
            let Some(child) = self.process_for_turn(key, &handler).await? else { return Ok(SendOutcome::not_sent()) };
            let Some(held) = self.wait_out_cli_turn(key, child, &handler).await? else { return Ok(SendOutcome::not_sent()) };
            let id = held.id;
            let run_id = uuid::Uuid::new_v4().to_string();
            let sent = SendOutcome { run_id: Some(run_id), not_sent: false };
            let Some((input, ready)) = self.with(id, |_, rec| (self.open_turn(rec, &message, &handler), rec.pp.ready.clone())) else {
                return Ok(SendOutcome::not_sent());
            };

            // An inactivity backstop, not a wall clock; armed before the child exists.
            let window = self.timing.turn_watchdog_ms;
            let timeout = self.watchdog(key, id, window, tokio::time::Instant::now() + Duration::from_millis(window));
            tokio::pin!(timeout);
            let expired = tokio::select! {
                () = wait_ready(ready) => false,
                () = &mut timeout => true,
            };

            let (tx, rx) = oneshot::channel();
            let started = self.with(id, |_, rec| {
                let ours = rec.pp.stream_handler.as_ref().is_some_and(|h| Arc::ptr_eq(h, &handler));
                // Stopped, or taken off this turn, while the child was being spawned.
                if rec.pp.stopped_exit.is_some() || !ours {
                    self.stop_heartbeat(rec);
                    if rec.pp.stopped_exit.is_some() {
                        rec.pp.io.signal("SIGINT");
                    }
                    return false;
                }
                rec.send_gen += 1;
                rec.pp.last_activity = now();
                rec.pp.last_event_at = now();
                if !rec.pp.alive {
                    let _ = tx.send(Err(Error("PROCESS_DEAD".into())));
                    return true;
                }
                rec.pp.pending_send = Some(tx);
                // A notification seen before this send belongs to no turn of ours.
                rec.pp.notification_turn_pending = false;
                rec.pp.needs_history_replay = false;
                rec.pp.io.write_stdin(&input, message.row_id.as_deref());
                true
            });
            if started != Some(true) {
                return Ok(SendOutcome::not_sent());
            }

            let settled = |done: Result<Result<String, Error>, oneshot::error::RecvError>| done.unwrap_or_else(|_| Err(Error("ABORTED".into())));
            // A message written in this chat from here joins the turn at its next tool boundary.
            let mut steering = if expired { None } else { Steering::open(self, key, id) };
            let outcome = if expired {
                Err(Error("TIMEOUT".into()))
            } else {
                tokio::pin!(rx);
                loop {
                    tokio::select! {
                        biased;
                        said = async { steering.as_mut().map(Steering::next).expect("steering").await }, if steering.is_some() => {
                            if let Some(steering) = &mut steering {
                                steering.heard(said);
                            }
                        }
                        done = &mut rx => break settled(done),
                        () = &mut timeout => break Err(Error("TIMEOUT".into())),
                    }
                }
            };
            if let Some(steering) = steering {
                let stopped = match &outcome {
                    Err(err) if err.0 == "ABORTED" => self.with(id, |_, rec| rec.pp.abort_reason).flatten(),
                    Err(_) => Some(AbortReason::Watchdog),
                    Ok(_) => None,
                };
                steering.close(self, id, stopped).await;
            }
            let failure = match outcome {
                Ok(_) => None,
                Err(err) => {
                    self.with(id, |_, rec| {
                        // Only our own: another may have arrived since the reject.
                        if rec.pp.stream_handler.as_ref().is_some_and(|h| Arc::ptr_eq(h, &handler)) {
                            self.release_handler(&mut rec.pp);
                        }
                        rec.pp.pending_send = None;
                        self.stop_heartbeat(rec);
                    });
                    Some(err)
                }
            };
            let retry = failure.and_then(|err| self.turn_failed(key, id, &err, &handler, &mut retried_reset));
            // Idle reaping resumes only between turns, for a child that survived this one.
            self.with(id, |st, rec| {
                if rec.pp.alive && st.is_pooled(rec) {
                    self.reset_inactivity(rec);
                }
            });
            if retry == Some(true) {
                // The new session never saw the preamble: send the whole version.
                if let Some(text) = &message.reset_fallback {
                    message.text = text.clone();
                }
                if message.reset_fallback_slash.is_some() {
                    message.slash_context = message.reset_fallback_slash.clone();
                }
                continue;
            }
            if retry.is_none() {
                self.with(id, |_, rec| self.stop_heartbeat(rec));
            }
            return Ok(sent);
        }
    }

    /// Resolves only when the child has been silent for the whole window.
    async fn watchdog(self: &Arc<Self>, key: &str, id: u64, window: u64, first: tokio::time::Instant) {
        let mut next = first;
        loop {
            tokio::time::sleep_until(next).await;
            let decision = self.with(id, |_, rec| {
                let idle = now() - quiet_since(&rec.pp, key, self.deps.holds.as_ref());
                super::turn_watchdog_decision(self.deps.host.is_human_hold(key), idle, window as i64)
            });
            match decision.flatten() {
                Some(delay) => next = tokio::time::Instant::now() + Duration::from_millis(delay.max(0) as u64),
                None => return,
            }
        }
    }

    /// The end of a turn that was not a `result`. `Some(true)`: send again.
    /// `Some(false)`: the caller has been told.
    fn turn_failed(&self, key: &str, id: u64, err: &Error, handler: &Sink, retried_reset: &mut bool) -> Option<bool> {
        let message = err.0.as_str();
        match message {
            // `abort` already told the handler.
            "ABORTED" => {}
            "TIMEOUT" => {
                let mut st = self.lock();
                let st = &mut *st;
                let ours = st.pool.get(key) == Some(&id);
                let mut turn_end = None;
                self.with_locked(st, id, |st, rec| {
                    let idle_min = ((now() - rec.pp.last_event_at) as f64 / 60_000.0).round() as i64;
                    eprintln!(
                        "[claude-code] No model activity for {}min on {key} — child appears wedged, killing process (silenzio reale {idle_min} min, ultimo evento: {})",
                        (self.timing.turn_watchdog_ms as f64 / 60_000.0).round() as i64,
                        rec.pp.last_event_kind.as_deref().unwrap_or("nessuno"),
                    );
                    // Only a child still ours and alive: a broker kill goes by key.
                    if ours && rec.pp.alive {
                        self.kill_process(st, rec, KillCause::Watchdog);
                    }
                    let retry = rec.pp.last_api_retry.as_ref().map(|r| (r.at, r.outage));
                    let detail = "Nessuna attività dal modello per 30 minuti. Turno terminato.";
                    turn_end = Some((retry, rec.pp.last_event_at, detail));
                });
                if ours {
                    self.unpool(st, key);
                }
                if let Some((retry, last_event_at, detail)) = turn_end {
                    if handler.handles("onAborted") {
                        let end = api_outage::silent_turn_end(retry, last_event_at, detail, now(), self.deps.api_hold.as_ref());
                        aborted(handler, serde_json::to_value(end).unwrap_or(Value::Null));
                    } else {
                        emit(handler, "onError", vec![detail.into()]);
                    }
                }
            }
            "RATE_LIMIT" => {
                eprintln!("[claude-code] Rate limited for {key}");
                emit(handler, "onError", vec!["Rate limited. Please try again later.".into()]);
            }
            "SESSION_RESET" => {
                let mut st = self.lock();
                self.unpool(&mut st, key);
                drop(st);
                if !*retried_reset {
                    *retried_reset = true;
                    println!("[claude-code] Session reset for {key} — respawning fresh and resending");
                    return Some(true);
                }
                emit(handler, "onError", vec!["La sessione era scaduta ed è stata ripristinata. Riprova.".into()]);
            }
            _ => {
                if let Some(killed) = killed_cause(err) {
                    let mut st = self.lock();
                    if st.pool.get(key) == Some(&id) {
                        self.unpool(&mut st, key);
                    }
                    drop(st);
                    eprintln!("[claude-code] {key}: turn ended by a kill ({})", killed.cause.as_str());
                    self.end_killed_turn(handler, killed);
                } else if message.starts_with("PROCESS_D") {
                    let mut st = self.lock();
                    self.unpool(&mut st, key);
                    drop(st);
                    emit(handler, "onError", vec!["Process died unexpectedly".into()]);
                } else {
                    let shown = if message.is_empty() { "Unknown error" } else { message };
                    emit(handler, "onError", vec![shown.into()]);
                }
            }
        }
        Some(false)
    }

    pub(super) fn drop_queued_sends(&self, st: &mut State, key: &str, turn_end: &Value) {
        for queued in st.queued.get_mut(key).into_iter().flatten() {
            if !queued.cancelled {
                queued.cancelled = true;
                aborted(&queued.handler, turn_end.clone());
            }
        }
    }

    pub(super) fn abort(self: &Arc<Self>, key: &str, reason: AbortReason) {
        let mut st = self.lock();
        let st = &mut *st;
        // Queued sends: silently, their callers close the streams themselves.
        for queued in st.queued.get_mut(key).into_iter().flatten() {
            queued.cancelled = true;
        }
        if let Some(waiting) = st.waiting.get(key).filter(|w| !w.is_cancelled()).cloned() {
            waiting.cancelled.store(true, Ordering::SeqCst);
            waiting.wake.notify_one();
            aborted(&waiting.handler, self.cancelled(reason.as_str()));
            // Parked behind the CLI's own turn: that turn is what the person meant to stop.
            let parked_on = st.pooled(key);
            if !waiting.behind_cli_turn || !parked_on.is_some_and(|r| r.pp.alive && cli_in_own_turn(&r.pp)) {
                return;
            }
        }
        let Some(id) = st.pooled(key).filter(|r| r.pp.alive).map(|r| r.id) else { return };
        self.with_locked(st, id, |st, rec| {
            match reason {
                AbortReason::Stall => {
                    let why = if background_alive(&rec.pp, now()) { ClosedWhy::StuckTurn } else { ClosedWhy::Silent };
                    self.say_background_closed(&mut rec.pp, why, "the stall judge");
                }
                AbortReason::Watchdog => self.say_background_closed(&mut rec.pp, ClosedWhy::StuckTurn, "the watchdog stop"),
                AbortReason::WallClock => self.say_background_closed(&mut rec.pp, ClosedWhy::Deadline, "the delegation's deadline"),
                AbortReason::Superseded => self.say_background_closed(&mut rec.pp, ClosedWhy::Superseded, "a superseded card"),
                AbortReason::User | AbortReason::ServerShutdown => {}
            }
            // Before signalling: the exit that follows is a clean stop.
            rec.pp.aborting = true;
            rec.pp.abort_reason = Some(reason);
            rec.pp.stopped_exit.get_or_insert_with(StoppedExit::default);
            rec.pp.io.signal("SIGINT");
            // Its turn is over for the session here, not at its exit.
            self.note_cli_turn(st, rec, false);
            rec.pp.pending_inputs.clear();
            if let Some(sink) = rec.pp.stream_handler.clone() {
                aborted(&sink, self.cancelled(reason.as_str()));
                self.release_handler(&mut rec.pp);
            }
            self.stop_heartbeat(rec);
            if let Some(pending) = rec.pp.pending_send.take() {
                let _ = pending.send(Err(Error("ABORTED".into())));
            }
        });
    }

    pub(super) fn resume_with_tool_response(&self, key: &str, tool_call_id: &str, response: &Value) -> Result<(), Error> {
        let mut st = self.lock();
        let Some(id) = st.pooled(key).filter(|r| r.pp.alive).map(|r| r.id) else {
            return Err(Error(format!("claude-code: no live process for {key}")));
        };
        let out = self.with_locked(&mut st, id, |_, rec| {
            let Some(pending) = rec.pp.pending_inputs.get(tool_call_id).cloned() else {
                return Err(Error(format!("claude-code: no pending input for tool {tool_call_id}")));
            };
            let field = |name: &str| response.get(name);
            let serialized = match field("kind").and_then(Value::as_str) {
                Some("questions") => {
                    let mut body = serde_json::Map::new();
                    if let Some(answers) = field("answers") {
                        body.insert("answers".into(), answers.clone());
                    }
                    if let Some(metadata) = field("metadata").filter(|m| crate::provider::js::truthy(m)) {
                        body.insert("metadata".into(), metadata.clone());
                    }
                    js::stringify(&body.into())
                }
                Some("elicitation") => js::stringify(field("value").unwrap_or(&Value::Null)),
                Some("raw") => field("text").and_then(Value::as_str).unwrap_or("").to_owned(),
                _ => return Err(Error("unreachable: [object Object]".into())),
            };
            let line = json!({
                "type": "user",
                "message": {
                    "role": "user",
                    "content": [{
                        "type": "tool_result",
                        "tool_use_id": tool_call_id,
                        "content": [{ "type": "text", "text": serialized }],
                        "is_error": false,
                    }],
                },
            });
            let input = format!("{}\n", js::stringify(&line));
            rec.pp.last_activity = now();
            rec.pp.last_event_at = now();
            rec.pp.pending_inputs.shift_remove(tool_call_id);
            if self.use_bridge {
                if let Err(err) = self.deps.broker.send_write(key, &input, None) {
                    // Back, so a retry can succeed.
                    rec.pp.pending_inputs.insert(tool_call_id.to_owned(), pending);
                    return Err(Error(format!("claude-code: stdin write failed: {err}")));
                }
            } else {
                rec.pp.io.write_stdin(&input, None);
            }
            Ok(())
        });
        out.unwrap_or_else(|| Err(Error(format!("claude-code: no live process for {key}"))))
    }

    pub(super) fn reset_session(&self, key: &str) {
        let mut st = self.lock();
        self.drop_queued_sends(&mut st, key, &self.cancelled("user"));
        self.kill_pooled(&mut st, key, KillCause::Clear);
        // `/clear` kills the child without going through the stream's end.
        self.deps.host.release_human_hold(key, "sessione azzerata con /clear");
        self.forget_session_id(key);
        println!("[claude-code] resetSession: {key} riparte con una sessione nuova al prossimo turno");
    }
}

pub(super) async fn wait_ready(ready: Option<watch::Receiver<Option<Result<(), Error>>>>) {
    if let Some(mut ready) = ready {
        let _ = ready.wait_for(Option::is_some).await;
    }
}

fn option<'a>(options: &'a serde_json::Map<String, Value>, name: &str) -> Option<&'a str> {
    options.get(name).and_then(Value::as_str)
}

impl ClaudeCodeProvider {
    /// `sendChat`, with its answer.
    pub async fn send(&self, session_key: &str, text: &str, sink: Sink, options: SendOptions) -> Result<SendOutcome, Error> {
        let inner = &self.inner;
        if inner.deps.host.is_global_coordinator(session_key) {
            emit(&sink, "onError", vec!["Global coordinator is Codex-only; reopen it from the Kanban.".into()]);
            return Ok(SendOutcome::default());
        }
        // Serial queue: no concurrent stdin writes per session.
        let (ahead, _turn, token) = {
            let mut st = inner.lock();
            let (ahead, turn) = Inner::enqueue(&mut st, session_key);
            st.next_id += 1;
            let token = st.next_id;
            st.queued.entry(session_key.to_owned()).or_default().push(Queued { token, handler: sink.clone(), cancelled: false });
            (ahead, turn, token)
        };
        for mut before in ahead {
            let _ = before.wait_for(|done| *done).await;
        }
        let cancelled = {
            let mut st = inner.lock();
            let Some(parked) = st.queued.get_mut(session_key) else { return Ok(SendOutcome::not_sent()) };
            let at = parked.iter().position(|q| q.token == token);
            let cancelled = at.map(|at| parked.remove(at).cancelled);
            if parked.is_empty() {
                st.queued.shift_remove(session_key);
            }
            // Gone with `stop`: nothing is written.
            cancelled.unwrap_or(true)
        };
        if cancelled {
            return Ok(SendOutcome::not_sent());
        }
        let o = &options.options;
        inner.apply_fast_mode(session_key, o.get("fastMode") == Some(&Value::Bool(true))).await;
        let message = Message {
            text: text.to_owned(),
            row_id: option(o, "rowId").map(str::to_owned),
            reset_fallback: option(o, "resetFallbackContent").map(str::to_owned),
            slash_context: option(o, "slashContext").map(str::to_owned),
            reset_fallback_slash: option(o, "resetFallbackSlashContext").map(str::to_owned),
        };
        inner.send_internal(session_key, message, sink).await
    }

    /// The route asked for a turn that has not started yet.
    pub fn register_stream_handler(&self, session_key: &str, handler: Sink) {
        let inner = &self.inner;
        let mut st = inner.lock();
        let Some(id) = st.pool.get(session_key).copied() else { return };
        inner.with_locked(&mut st, id, |st, rec| {
            if rec.pp.stopped_exit.is_some() || !rec.pp.alive || rec.pp.replay_silent {
                return;
            }
            // A turn in progress is not taken over.
            if rec.pp.stream_handler.as_ref().is_some_and(|h| !Arc::ptr_eq(h, &handler)) {
                return;
            }
            if cli_busy_for_send(&rec.pp, &handler, now()) {
                return;
            }
            rec.pp.stream_handler = Some(handler.clone());
            rec.pp.pre_registered = Some(handler.clone());
            if !rec.pp.buffered_turn_ended {
                inner.drain_wake(st, rec);
            }
        });
    }

    /// Clears the handler, only if it is still `handler`.
    pub fn unregister_stream_handler(&self, session_key: &str, handler: Option<&Sink>) {
        let inner = &self.inner;
        let mut st = inner.lock();
        let Some(id) = st.pool.get(session_key).copied() else { return };
        inner.with_locked(&mut st, id, |_, rec| {
            let other = handler.is_some_and(|h| !rec.pp.stream_handler.as_ref().is_some_and(|c| Arc::ptr_eq(c, h)));
            if !other {
                inner.release_handler(&mut rec.pp);
            }
        });
    }

    /// Takes over a turn the CLI opened by itself.
    pub fn adopt_woken_turn(&self, session_key: &str, handler: Sink, row_id: Option<&str>) -> bool {
        let inner = &self.inner;
        let mut st = inner.lock();
        let Some(id) = st.pool.get(session_key).copied() else { return false };
        inner.with_locked(&mut st, id, |st, rec| inner.adopt_woken(st, rec, handler, row_id)).unwrap_or(false)
    }

    /// The `abandon` of a wake observer.
    pub fn abandon_woken_turn(&self, session_key: &str, ticket: WakeTicket) {
        let inner = &self.inner;
        let mut st = inner.lock();
        let Some(id) = st.pool.get(session_key).copied() else { return };
        inner.with_locked(&mut st, id, |_, rec| woken::abandon_wake(&mut rec.pp, ticket));
    }

    /// Is that turn still waiting for somebody to take it? A pick-up may have.
    pub fn holds_woken_turn(&self, session_key: &str, ticket: WakeTicket) -> bool {
        let st = self.inner.lock();
        st.pool.get(session_key).and_then(|id| st.recs.get(id)).is_some_and(|rec| woken::holds_wake(&rec.pp, ticket))
    }

    /// Makes the next turn respawn the child so a topic's new choice applies.
    /// `owed` is narrowed to what the running child lacks.
    pub fn refresh_session_config(&self, session_key: &str, owed: &mut Vec<OwedChange>) -> &'static str {
        let inner = &self.inner;
        let mut st = inner.lock();
        let Some(id) = st.pool.get(session_key).copied() else { return "none" };
        let busy = st.recs.get(&id).map(|r| (turn_in_flight(&r.pp), background_alive(&r.pp, now())));
        let Some((turn, background)) = busy else { return "none" };
        if turn || background {
            let topic = inner.topic_overrides(session_key);
            inner.with_locked(&mut st, id, |_, rec| {
                rec.pp.config_stale = true;
                let spawned = rec.pp.spawned_with.clone();
                let lacks = |c: &OwedChange| {
                    spawned.as_ref().is_none_or(|s| match c {
                        OwedChange::Autonomy => topic.autonomy != s.autonomy,
                        OwedChange::Model => topic.model != s.model,
                        OwedChange::Effort => topic.effort != s.effort,
                    })
                };
                owed.retain(lacks);
                rec.pp.owed_changes.retain(lacks);
                if background {
                    return "deferred-background";
                }
                rec.pp.owed_changes.extend(owed.iter().copied());
                "deferred-turn"
            })
            .unwrap_or("none")
        } else {
            println!("[claude-code] refreshSessionConfig: dropping idle process for {session_key} to pick up new config");
            inner.kill_pooled(&mut st, session_key, KillCause::Config);
            "applied"
        }
    }

    /// Drops the private session and its transcript after a `/btw` answer.
    pub async fn discard_ephemeral_session(&self, session_key: &str) -> Result<(), Error> {
        let inner = &self.inner;
        let transcript = inner
            .peek_session_id(session_key)
            .and_then(|id| inner.deps.transcripts.find_claude_transcript(&inner.workspace_for(session_key), &id));
        inner.reset_session(session_key);
        match transcript.map(std::fs::remove_file) {
            Some(Err(err)) if err.kind() != std::io::ErrorKind::NotFound => Err(Error(err.to_string())),
            _ => Ok(()),
        }
    }

    /// Forgets a pending question without touching stdin.
    pub fn clear_pending_input(&self, session_key: &str, tool_call_id: &str) -> bool {
        let inner = &self.inner;
        let mut st = inner.lock();
        let Some(id) = st.pool.get(session_key).copied() else { return false };
        st.recs.get_mut(&id).is_some_and(|r| r.pp.pending_inputs.shift_remove(tool_call_id).is_some())
    }

    /// Since when the session waits for an answer.
    pub fn pending_input_since(&self, session_key: &str) -> Option<i64> {
        let st = self.inner.lock();
        let pp = &st.pooled(session_key)?.pp;
        pp.pending_inputs.values().filter(|p| p.session_key == session_key).map(|p| p.awaiting_since).min()
    }

}
