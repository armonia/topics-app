//! `server/lib/stale-stream-sweep.ts`: one tick of the sweep of silent streams.
//! A live turn is never closed by a clock; a turn that is closed keeps every
//! character and every tool it produced, and says why.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Condvar, Mutex, PoisonError};
use std::time::Duration;

use serde_json::{json, Value};

use super::{js_round, js_trim, parse_time};
use crate::ports::{StaleHost, StaleInputs};

pub const INTERRUPTED_MARKER: &str = "⚠️ Risposta interrotta: nessuna attività per 3 minuti (il processo potrebbe essersi bloccato o disconnesso). Riprende da solo entro pochi minuti.";
pub const FOREGROUND_TOOL_HOLD_MS: f64 = (30 * 60 * 1000) as f64;

/// Since when a turn is really silent, against the clock the sweep moves.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SilenceMark {
    pub since: f64,
    pub bumped_to: f64,
}

/// What the sweep remembers between ticks.
#[derive(Debug, Default)]
pub struct SweepState {
    /// Who already spent its one resync.
    pub rescued: HashSet<String>,
    pub silence: HashMap<String, SilenceMark>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SweepOutcome {
    Dropped,
    Held,
    Rescued,
    Extended,
    Finalized,
}

fn status_of(entry: &Value) -> &Value {
    match &entry["status"] {
        Value::Null => &entry["toolCall"]["status"],
        status => status,
    }
}

fn running(entry: &Value) -> bool {
    let status = status_of(entry);
    status == "running" || status == "pending"
}

/// The list of a column, as JSON text or already parsed. `Err`: unreadable.
fn entries(raw: &Value) -> Option<Result<Vec<Value>, ()>> {
    let parsed = match raw {
        Value::Null => return None,
        Value::String(s) if s.is_empty() => return None,
        Value::String(s) => match serde_json::from_str::<Value>(s) {
            Ok(parsed) => parsed,
            Err(_) => return Some(Err(())),
        },
        other => other.clone(),
    };
    Some(match parsed {
        Value::Array(list) => Ok(list),
        _ => Err(()),
    })
}

/// Is a tool of this turn executing right now? In doubt, yes.
fn has_running_tool(raw: &Value) -> bool {
    match entries(raw) {
        None => false,
        Some(Err(())) => true,
        Some(Ok(list)) => list.iter().any(running),
    }
}

/// When the oldest running tool started; `None` when nobody knows.
fn running_tool_started_at(raw: &Value) -> Option<f64> {
    let list = entries(raw)?.ok()?;
    list.iter()
        .filter(|e| running(e))
        .filter_map(|e| match &e["startedAt"] {
            Value::Null => e["toolCall"]["startedAt"].as_f64(),
            at => at.as_f64(),
        })
        .reduce(f64::min)
}

fn oldest_start(partial: &Value) -> Option<f64> {
    running_tool_started_at(&partial["toolCalls"]).or_else(|| running_tool_started_at(&partial["blocks"]))
}

fn any_running(partial: &Value) -> bool {
    has_running_tool(&partial["toolCalls"]) || has_running_tool(&partial["blocks"])
}

/// A tool is running now and is younger than the cap.
pub fn foreground_tool_hold(partial: Option<&Value>, now: f64, cap_ms: f64) -> bool {
    let Some(partial) = partial.filter(|p| !p.is_null()) else { return false };
    any_running(partial) && oldest_start(partial).is_none_or(|at| now - at < cap_ms)
}

/// The e2e bench's thresholds; negative means "the caller's".
static BENCH_TIMEOUT_MS: AtomicI64 = AtomicI64::new(-1);
static BENCH_TICK_MS: AtomicI64 = AtomicI64::new(-1);
/// How often the tick changed, and who waits for a change.
static TICK_CHANGES: Mutex<u64> = Mutex::new(0);
static TICK_CHANGED: Condvar = Condvar::new();

pub fn set_bench_stale_timeout(ms: Option<i64>) {
    BENCH_TIMEOUT_MS.store(ms.unwrap_or(-1), Ordering::Relaxed);
}

pub fn set_bench_stale_tick(ms: Option<i64>) {
    BENCH_TICK_MS.store(ms.unwrap_or(-1), Ordering::Relaxed);
    *TICK_CHANGES.lock().unwrap_or_else(PoisonError::into_inner) += 1;
    TICK_CHANGED.notify_all();
}

pub fn stale_tick_ms(default_ms: i64) -> i64 {
    match BENCH_TICK_MS.load(Ordering::Relaxed) {
        -1 => default_ms,
        ms => ms,
    }
}

/// Sleeps one tick. A change of the tick starts it again at the new length, so a
/// spec does not wait out the old one.
pub fn wait_stale_tick(default_ms: i64) {
    loop {
        let changes = TICK_CHANGES.lock().unwrap_or_else(PoisonError::into_inner);
        let seen = *changes;
        let tick = Duration::from_millis(stale_tick_ms(default_ms).max(1) as u64);
        let (_held, waited) = TICK_CHANGED.wait_timeout_while(changes, tick, |now| *now == seen).unwrap_or_else(PoisonError::into_inner);
        if waited.timed_out() {
            return;
        }
    }
}

/// The provider that owns a session, as the rescue reaches it.
pub trait RescueOwner {
    fn name(&self) -> String;
    /// `None`: it has no stream to re-attach.
    fn resync_stream(&self, session_key: &str) -> Option<Result<bool, String>>;
}

/// The rescue's re-attach, with its outcome said.
pub fn rescue_by_owner(session_key: &str, owner: Option<&dyn RescueOwner>, mut warn: impl FnMut(String)) -> bool {
    let Some(owner) = owner else {
        warn(format!("[StaleStream] rescue of {session_key} cannot act: no provider owns the session, so there is no stream to re-attach"));
        return false;
    };
    let name = owner.name();
    match owner.resync_stream(session_key) {
        None => {
            warn(format!("[StaleStream] rescue of {session_key} cannot act: provider {name} has no stream to re-attach (no resyncStream); the turn is judged on its liveness alone"));
            false
        }
        Some(Ok(ok)) => {
            if !ok {
                warn(format!("[StaleStream] rescue of {session_key}: provider {name} did not re-attach the stream (the line before this one says why)"));
            }
            ok
        }
        Some(Err(error)) => {
            warn(format!("[StaleStream] rescue of {session_key} failed in provider {name}: {error}"));
            false
        }
    }
}

/// Pushes the stream's clock forward and records where it landed.
fn bump_and_mark(host: &mut dyn StaleHost, state: &mut SweepState, session: &str, since: f64, fallback: f64) {
    host.update_stream_activity(session);
    let stamped = host.stream(session).map_or(f64::NAN, |s| s.last_activity_ms);
    state.silence.insert(session.to_string(), SilenceMark { since, bumped_to: if stamped.is_finite() { stamped } else { fallback } });
}

fn announce_alive(host: &mut dyn StaleHost, session: &str, message_id: &str) {
    let topic = host.topic_id(session);
    host.broadcast(frame(json!({ "type": "stream:alive", "sessionKey": session }), topic, json!({ "messageId": message_id })));
}

/// `{...head, topicId, ...tail}`, with no `topicId` when there is none.
fn frame(mut head: Value, topic_id: Option<String>, tail: Value) -> Value {
    if let (Some(head), Value::Object(tail)) = (head.as_object_mut(), tail) {
        if let Some(topic) = topic_id {
            head.insert("topicId".into(), topic.into());
        }
        head.extend(tail.into_iter().filter(|(_, v)| !v.is_null()));
    }
    head
}

/// One tick. The outcome of each session it acted on, in the order visited.
pub fn sweep_stale_streams(host: &mut dyn StaleHost, state: &mut SweepState) -> Vec<(String, SweepOutcome)> {
    let now = host.now_ms();
    let mut outcomes = Vec::new();
    state.rescued.retain(|k| host.stream(k).is_some());
    state.silence.retain(|k, _| host.stream(k).is_some());

    for session in host.sessions() {
        let Some(stream) = host.stream(&session) else { continue };
        // The row is final but the entry lingered: dropped silently.
        let partial = host.message_by_id(&stream.message_id);
        let Some(partial) = partial.filter(|p| p["partial"] == true) else {
            host.drop_stream(&session);
            state.silence.remove(&session);
            host.announce_turn_ended(&session);
            outcomes.push((session, SweepOutcome::Dropped));
            continue;
        };
        // A turn waiting on a person is silent by design, while its child lives.
        if let Some(age) = host.human_hold_age_ms(&session) {
            let alive = host.child_alive(&session);
            if host.pending_ask_defers(age, alive) {
                let since = state.silence.get(&session).map_or(stream.last_activity_ms, |m| m.since);
                host.update_stream_activity(&session);
                state.silence.insert(session.clone(), SilenceMark { since, bumped_to: now });
                outcomes.push((session, SweepOutcome::Held));
                continue;
            }
            host.warn(format!("[StaleStream] {session} aveva una domanda a schermo non più onorabile — chiudo l'ask e finalizzo"));
            host.cancel_ask(&session, "il processo del turno è morto mentre la domanda era a schermo");
        }

        let last_activity = host.stream(&session).map_or(stream.last_activity_ms, |s| s.last_activity_ms);
        if state.silence.get(&session).is_some_and(|m| last_activity > m.bumped_to) {
            state.silence.remove(&session);
        }
        let silence_since = state.silence.get(&session).map_or(last_activity, |m| m.since);
        let minutes = js_round((now - silence_since) / 60_000.0);

        let started = oldest_start(&partial);
        let our_checks = host.waiting_on_our_checks(&session);
        let bench = BENCH_TIMEOUT_MS.load(Ordering::Relaxed);
        let inputs = StaleInputs {
            silent_ms: now - last_activity,
            true_silence_ms: now - silence_since,
            timeout_ms: if bench < 0 { host.timeout_ms() } else { bench as f64 },
            child_alive: host.child_alive(&session),
            tool_running: any_running(&partial),
            tool_running_ms: started.map(|at| now - at - host.frozen_ms_since(&session, at)),
            waiting_on_our_checks: our_checks,
            already_resynced: state.rescued.contains(&session),
        };
        match host.stale_verdict(&inputs).as_str() {
            "ok" => continue,
            "rescue" => {
                state.rescued.insert(session.clone());
                host.warn(format!("[StaleStream] {session} silent for 3 min but its child is ALIVE — re-attaching the stream and waiting"));
                host.resync_stream(&session);
                bump_and_mark(host, state, &session, silence_since, now);
                announce_alive(host, &session, &stream.message_id);
                outcomes.push((session, SweepOutcome::Rescued));
                continue;
            }
            "extend" => {
                host.warn(if our_checks {
                    format!("[StaleStream] {session} silent for {minutes} min, its tool is waiting on OUR pre-review checks: extending (that wait is ours)")
                } else {
                    format!("[StaleStream] {session} silent for {minutes} min but its child is ALIVE: extending (a live turn is never killed by a clock)")
                });
                bump_and_mark(host, state, &session, silence_since, now);
                announce_alive(host, &session, &stream.message_id);
                outcomes.push((session, SweepOutcome::Extended));
                continue;
            }
            "hung" => host.warn(format!(
                "[StaleStream] {session} ha un tool 'running' da {} min: non è lavoro, è una promessa che non torna — lo chiudo",
                js_round((now - started.unwrap_or(now)) / 60_000.0)
            )),
            "frozen" => host.warn(format!("[StaleStream] {session} vivo ma fermo da {minutes} min senza tool in corso: e' piantato, lo chiudo")),
            _ => {}
        }
        host.info(format!("[StaleStream] Auto-clearing stale stream for {session}"));
        state.rescued.remove(&session);
        state.silence.remove(&session);
        let topic = host.topic_id(&session);
        // The loop first, then the row.
        if let Err(error) = host.abort_provider(&session) {
            host.warn(format!("[StaleStream] provider abort failed for {session}: {error}"));
        }
        for tool in host.end_stream(&session) {
            host.broadcast(frame(
                json!({ "type": "stream:tool_result", "sessionKey": session }),
                topic.clone(),
                json!({ "toolCallId": tool.id, "status": "error", "result": "", "error": tool.error, "endedAt": tool.ended_at }),
            ));
        }
        // Prose and tool blocks stay; an empty bubble gets the marker.
        let had_prose = partial["content"].as_str().is_some_and(|c| !js_trim(c).is_empty());
        host.finalize_message(
            &stream.message_id,
            (!had_prose).then_some(INTERRUPTED_MARKER),
            json!({ "text": INTERRUPTED_MARKER, "cause": "watchdog", "at": super::now_iso() }),
        );
        host.record_turn_end(&session);
        host.broadcast(frame(
            json!({ "type": "stream:end", "sessionKey": session }),
            topic.clone(),
            json!({ "reason": "stale_timeout", "stopReason": "cancelled", "stopCause": "watchdog" }),
        ));
        if let Some(topic) = topic.filter(|t| !t.is_empty()) {
            host.attention_turn_ended(&topic);
        }
        if let Err(error) = host.abort_stream(&session) {
            host.warn(format!("[StaleStream] abort SSE fallito per {session}: {error}"));
        }
        outcomes.push((session, SweepOutcome::Finalized));
    }
    outcomes
}

/// `Date.parse(lastActivity)` for a host that keeps the text.
pub fn activity_ms(last_activity: &str) -> f64 {
    parse_time(last_activity)
}
