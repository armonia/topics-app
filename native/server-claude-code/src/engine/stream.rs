//! `handleStreamEvent`: one decoded line of a child, turned into handler calls.

use std::time::Duration;

use serde_json::{json, Map, Value};

use super::adapters::{line_kind, Decoder};
use super::lines::tool_result_text;
use super::{emit, now, Inner, Rec, State};
use crate::api::Sink;
use crate::ports::engine::WokenAnswer;
use crate::ports::turn::{ApiRetryMark, StreamLineKind};
use crate::provider::events::{self, StreamLineKind as Kind};
use crate::provider::{api_outage, compaction, row_turn, user_event_text};
use crate::turn::background_work::{background_work_key, note_background_line, BackgroundWork};
use crate::turn::partial_input::{self, InputContext};
use crate::turn::persistent_process::{CommandOutcome, PersistentProcess};
use crate::turn::sidechain::{is_sub_agent_tool_name, SidechainState};
use crate::turn::wake_source::resolve_wake_source;
use crate::turn::woken::{self, WakeTicket, WokenLine};

fn text<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

fn non_empty<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    text(v, key).filter(|s| !s.is_empty())
}

fn json_of(value: &impl serde::Serialize) -> Value {
    serde_json::to_value(value).unwrap_or(Value::Null)
}

fn update_of(snap: &SidechainState, finished: bool, result: Option<String>) -> Value {
    let mut out = Map::new();
    if let Some(kind) = &snap.sub_agent_type {
        out.insert("subAgentType".into(), kind.clone().into());
    }
    if let Some(description) = &snap.description {
        out.insert("description".into(), description.clone().into());
    }
    out.insert("actions".into(), json_of(&snap.actions));
    out.insert("finished".into(), finished.into());
    if let Some(result) = result {
        out.insert("result".into(), result.into());
    }
    out.into()
}

pub(super) fn emit_sub_agent_snapshot(sink: &Sink, parent: &str, snap: &SidechainState) {
    let result = (!snap.full_text.is_empty()).then(|| snap.full_text.clone());
    emit(sink, "onSubAgentUpdate", vec![parent.into(), update_of(snap, snap.finished, result)]);
}

impl Inner {
    /// Folds one event into the record and tells whoever drives it.
    pub(super) fn handle_stream_event(&self, st: &mut State, rec: &mut Rec, event: &Value) {
        let mut handler = rec.pp.stream_handler.clone();
        let line = events::classify_stream_line(event);
        let replaying = rec.pp.replay_mute || rec.pp.replay_silent;

        // A stopped child's tail belongs to nobody.
        if rec.pp.stopped_exit.is_some() && !replaying {
            return;
        }
        if rec.pp.replay_mute {
            let end = rec.pp.line_end_offset.unwrap_or(rec.pp.consumed_offset);
            row_turn::fold_row_turns(&mut rec.row_turns, event, end as f64);
        }
        if row_turn::is_delivery_mark(event) {
            if rec.pp.replay_mute && !row_turn::is_wake_mark(event) {
                rec.pp.replay_tail_open = true;
            }
            return;
        }

        // A forked chat's fork is spent by its first start.
        if line.label == "system/init" && rec.pp.spawn_meta.fork_from.is_some() && !rec.pp.fork_consumed && !replaying {
            rec.pp.fork_consumed = true;
            self.deps.host.consume_fork(&rec.pp.session_key);
        }
        if line.label == "system/init" || line.label == "system/commands_changed" {
            self.deps.host.record_cli_slash_commands(&rec.pp.session_key, event);
        }

        if let (false, Some(listener), Some(said)) = (rec.pp.replay_mute, &rec.lifecycle, super::steer::lifecycle_of(event)) {
            let _ = listener.send(said);
        }

        // Background work first, in every mode.
        let before = background_work_key(rec.pp.background.as_ref());
        let unattended = rec.pp.stream_handler.is_none();
        note_background_line(rec.pp.background.get_or_insert_with(BackgroundWork::new), event, now(), unattended, &Decoder);
        if !replaying && background_work_key(rec.pp.background.as_ref()) != before {
            self.deps.observers.background_changed(&rec.pp.session_key);
        }
        self.arm_wake_expiry(rec);
        self.say_config_owed(&mut rec.pp);

        // The CLI enters and leaves a turn, whoever started it.
        if !rec.pp.replay_mute {
            if line.kind == Kind::Result && text(event, "result") != Some("waiting for message") {
                self.note_cli_turn(st, rec, false);
            } else if line.label == "system/init" && !rec.pp.replay_silent {
                // A handler registered for a message not written yet does not own this turn.
                let early = match (&rec.pp.stream_handler, &rec.pp.pre_registered) {
                    (Some(a), Some(b)) => std::sync::Arc::ptr_eq(a, b),
                    _ => false,
                };
                if early && rec.pp.pending_send.is_none() {
                    rec.pp.stream_handler = None;
                }
                self.note_cli_turn(st, rec, true);
            }
        }

        let kind = line_kind(line.kind);
        if !replaying {
            if matches!(kind, StreamLineKind::Content | StreamLineKind::Partial | StreamLineKind::Result) {
                rec.pp.last_event_at = now();
            }
            let retry = api_outage::note_api_health(line.kind, event, now(), self.deps.api_hold.as_ref());
            if let Some(retry) = retry {
                let l = &retry.line;
                rec.pp.last_api_retry = Some(ApiRetryMark {
                    at: retry.at,
                    outage: l.outage,
                    attempt: l.attempt,
                    max_attempts: l.max_attempts,
                    delay_ms: l.delay_ms,
                    status: l.status.clone(),
                });
                if let Some(sink) = handler.as_ref().filter(|s| s.handles("onRetry")) {
                    let info = json!({
                        "attempt": l.attempt,
                        "maxAttempts": l.max_attempts,
                        "delayMs": l.delay_ms,
                        "reason": format!("API {}", l.status),
                    });
                    emit(sink, "onRetry", vec![info]);
                }
            }
            if woken::unattended_line_fate(&mut rec.pp, event, kind) != woken::LineFate::Pass {
                return;
            }
        }
        if woken::is_woken_turn_line(WokenLine {
            has_handler: handler.is_some(),
            replay_mute: rec.pp.replay_mute,
            replay_silent: rec.pp.replay_silent,
            kind,
            subagent: events::read_parent_tool_use_id(event).is_some(),
            wake_held: rec.pp.woken_buffer.is_some(),
        }) {
            self.note_cli_turn(st, rec, true);
            if self.buffer_wake(st, rec, event) {
                return;
            }
            // Adopted on the spot: from here on the new handler.
            handler = rec.pp.stream_handler.clone();
        }

        // Compaction boundary, before the generic `system` drop.
        if line.kind == Kind::Compaction {
            if !rec.pp.replay_mute {
                rec.pp.notification_turn_pending = false;
            }
            if !replaying {
                if let Some(marker) = compaction::parse_compact_boundary(event) {
                    rec.pp.last_event_at = now();
                    rec.pp.last_event_kind = Some("system/compact_boundary".into());
                    if let Some(sink) = &handler {
                        emit(sink, "onCompaction", vec![json_of(&marker)]);
                    }
                }
            }
            return;
        }

        self.observe_fast_mode(st, event);

        if line.kind == Kind::RateLimit {
            if !replaying {
                self.deps.host.observe_plan_usage(json_of(&events::read_rate_limit_usage(event)));
            }
            return;
        }

        if line.kind == Kind::Noise {
            if !replaying && rec.pp.command_turn.is_some() {
                if let Some(outcome) = events::read_command_outcome(event) {
                    let error = outcome.error.filter(|e| !e.is_empty());
                    rec.pp.command_outcome = Some(CommandOutcome { ok: outcome.ok, error });
                }
            }
            // A leftover task notification is a turn of its own.
            if line.label == "system/task_notification" && !rec.pp.replay_mute {
                rec.pp.notification_turn_pending = true;
            }
            if rec.pp.replay_mute && line.label == "system/init" {
                rec.pp.replay_tail_open = true;
                rec.pp.replay_tail_init_only = true;
            }
            return;
        }

        // The scan records the store's tail shape and emits nothing.
        if rec.pp.replay_mute {
            if line.kind == Kind::Result {
                let result = event.get("result").filter(|r| !r.is_null());
                let said = result.is_some_and(|r| crate::provider::js::truthy(r) && r != "waiting for message");
                if said {
                    rec.pp.replay_tail_open = false;
                    rec.pp.replay_last_result = Some(event.clone());
                    rec.pp.replay_after_last_result_offset = Some(rec.pp.line_end_offset.unwrap_or(rec.pp.consumed_offset));
                } else if rec.pp.replay_tail_init_only {
                    rec.pp.replay_tail_open = false;
                }
                rec.pp.replay_tail_init_only = false;
            } else if events::read_parent_tool_use_id(event).is_none() && text(event, "type") != Some("command_lifecycle") {
                rec.pp.replay_tail_init_only = false;
                rec.pp.replay_tail_open = true;
            }
            return;
        }

        rec.pp.last_event_at = now();
        rec.pp.last_event_kind = Some(line.label.clone());

        if line.kind == Kind::Partial {
            self.partial_event(st, rec, event, handler.as_ref());
            return;
        }
        if line.kind == Kind::Result {
            self.result_event(rec, event, handler.as_ref());
            return;
        }
        self.content_event(st, rec, event, handler);
    }

    /// `true`: the line is held (or dropped), not to be processed now.
    fn buffer_wake(&self, st: &mut State, rec: &mut Rec, event: &Value) -> bool {
        let at = rec.pp.line_start_offset;
        let observers = self.deps.observers.clone();
        let transcripts = self.deps.transcripts.clone();
        let mut adopt: Option<(Sink, Option<String>)> = None;
        let held = {
            let adopt = &mut adopt;
            let mut observer = |pp: &mut PersistentProcess, events: Vec<crate::turn::wake_source::WakeEvent>, ticket: WakeTicket| {
                let events = events.iter().map(json_of).collect();
                Ok(match observers.woken_turn(&pp.session_key, events, ticket)? {
                    WokenAnswer::Declined => Some(false),
                    WokenAnswer::Pending => None,
                    WokenAnswer::Adopt { sink, row_id } => {
                        // The buffer is still empty: adopting is taking the handler.
                        pp.stream_handler = Some(sink.clone());
                        *adopt = Some((sink, row_id));
                        None
                    }
                })
            };
            woken::buffer_woken(&mut rec.pp, event, Some(&mut observer), at, |pp| {
                Ok(resolve_wake_source(pp.background.as_mut(), transcripts.as_ref()))
            })
        };
        if let Some((sink, row_id)) = adopt {
            if st.is_pooled(rec) {
                rec.pp.stream_handler = None;
                self.adopt_woken(st, rec, sink, row_id.as_deref());
            }
        }
        held
    }

    /// `adoptWokenTurn` on the record.
    pub(super) fn adopt_woken(&self, st: &mut State, rec: &mut Rec, sink: Sink, row_id: Option<&str>) -> bool {
        if !rec.pp.alive || rec.pp.stopped_exit.is_some() {
            return false;
        }
        // Someone else really drives: the held events belong to their stream.
        if rec.pp.stream_handler.as_ref().is_some_and(|h| !std::sync::Arc::ptr_eq(h, &sink)) {
            rec.pp.woken_buffer = None;
            rec.pp.buffered_turn_ended = false;
            return false;
        }
        // Nothing is held (dropped, or already folded into another turn): there is no
        // turn to take, and a yes left the row opened for it empty and open.
        if rec.pp.woken_buffer.is_none() {
            return false;
        }
        rec.pp.stream_handler = Some(sink);
        if let (Some(row), Some(from)) = (row_id.filter(|r| !r.is_empty()), rec.pp.woken_from) {
            rec.pp.io.write_stdin("", Some(&row_turn::wake_mark(row, from)));
        }
        self.clear_inactivity(rec);
        self.drain_wake(st, rec);
        true
    }

    /// Replays the held events, in order, onto the registered handler.
    pub(super) fn drain_wake(&self, st: &mut State, rec: &mut Rec) {
        // `drain_woken` lends the process record alone: collect, then fold.
        let mut held: Vec<(Option<u64>, Value)> = Vec::new();
        woken::drain_woken(&mut rec.pp, |pp, event| {
            held.push((pp.line_start_offset, event.clone()));
            Ok(())
        });
        let reader = rec.pp.line_start_offset;
        for (at, event) in held {
            rec.pp.line_start_offset = at;
            self.handle_stream_event(st, rec, &event);
        }
        rec.pp.line_start_offset = reader;
    }

    fn partial_event(&self, st: &State, rec: &mut Rec, event: &Value, handler: Option<&Sink>) {
        let pooled = st.is_pooled(rec).then(|| rec.pp.session_key.clone());
        let key_of = |_: &PersistentProcess| pooled.clone();
        let input = self.deps.input.clone();
        let ctx = InputContext { events: &Decoder, host: input.as_ref(), session_key_of: &key_of, now: now() };
        partial_input::handle_partial_stream_event(&mut rec.pp, event, handler, ctx);
    }

    fn result_event(&self, rec: &mut Rec, event: &Value, handler: Option<&Sink>) {
        rec.pp.streaming_tool_inputs.clear();
        if let Some(error) = events::read_result_error_text(event) {
            if crate::turn::session::looks_like_failed_start(&rec.pp.spawn_meta, &error) {
                self.mark_missing_session(rec);
            }
        }
        // Not the turn's end: the child exits now and the send goes again on a fresh session.
        if rec.pp.recovering {
            return;
        }
        // An empty result still closes the turn (a compaction has no text).
        let result = text(event, "result").unwrap_or("").to_owned();
        if result == "waiting for message" {
            return;
        }
        if rec.pp.notification_turn_pending {
            rec.pp.notification_turn_pending = false;
            if row_turn::is_notification_turn_end(event) {
                return;
            }
        }
        if let Some(sink) = handler {
            // The answer of a command is not a reply.
            let held = rec.pp.synthetic_held.take().filter(|h| !h.is_empty());
            let outcome = rec.pp.command_outcome.take();
            let command = rec.pp.command_turn.clone().filter(|c| !c.is_empty());
            let answered = match command {
                Some(command)
                    if (held.is_some() || outcome.is_some())
                        && sink.handles("onCommandAnswer")
                        && events::is_command_answer(true, event) =>
                {
                    let said = held.clone().or_else(|| outcome.as_ref().and_then(|o| o.error.clone())).unwrap_or_default();
                    let mut answer = json!({ "command": command, "text": said });
                    if let Some(o) = &outcome {
                        let mut shown = json!({ "ok": o.ok });
                        if let Some(error) = &o.error {
                            shown["error"] = error.clone().into();
                        }
                        answer["outcome"] = shown;
                    }
                    emit(sink, "onCommandAnswer", vec![answer]);
                    true
                }
                _ => {
                    if let Some(held) = held {
                        rec.pp.full_text.push_str(&held);
                        emit(sink, "onTextDelta", vec![held.into(), rec.pp.full_text.clone().into()]);
                    }
                    false
                }
            };
            let mut done = Map::new();
            done.insert("result".into(), if answered { "".into() } else { result.into() });
            done.insert("usage".into(), json_of(&events::read_result_usage(event)));
            for (from, to) in [("duration_ms", "durationMs"), ("total_cost_usd", "costUsd")] {
                if let Some(value) = event.get(from) {
                    done.insert(to.into(), value.clone());
                }
            }
            done.insert("turnEnd".into(), self.deps.host.classify_result_event(event));
            emit(sink, "onDone", vec![done.into()]);
            self.release_handler(&mut rec.pp);
            self.stop_heartbeat(rec);
        }
        if let Some(pending) = rec.pp.pending_send.take() {
            let _ = pending.send(Ok(String::new()));
        }
    }

    fn content_event(&self, st: &State, rec: &mut Rec, event: &Value, handler: Option<Sink>) {
        let content = events::read_event_content(event).cloned();
        let parent = events::read_parent_tool_use_id(event).map(str::to_owned);
        let mut call_usage = None;

        // Context size and consumption of the one call behind this event.
        if let (None, Some(sink)) = (&parent, &handler) {
            if let Some(usage) = events::read_assistant_call_usage(event) {
                let size = events::read_assistant_context_tokens(event);
                if size > 0.0 {
                    emit(sink, "onContextSize", vec![size.into(), json_of(&usage.model)]);
                }
                // Once per API call: the CLI sends one event per block.
                let first = match events::read_assistant_message_id(event) {
                    Some(id) => rec.pp.billed_call_ids.insert(id.to_owned()),
                    None => true,
                };
                if first {
                    emit(sink, "onCallUsage", vec![json_of(&usage)]);
                }
                call_usage = Some(usage);
            }
        }
        let (Some(content), Some(sink)) = (content, handler) else { return };

        if let Some(parent) = parent {
            self.sub_agent_blocks(rec, event, &parent, &content, &sink);
            return;
        }

        let block_type = |b: &Value| text(b, "type").unwrap_or("").to_owned();
        let mut new_actions = 0;
        if call_usage.is_some() && sink.handles("onToolUsage") {
            for b in &content {
                if block_type(b) != "tool_use" {
                    continue;
                }
                if let Some(id) = non_empty(b, "id") {
                    if !rec.pp.settled_tool_calls.contains(id) && !rec.pp.attributed_tool_calls.contains(id) {
                        new_actions += 1;
                    }
                }
            }
        }
        // A `user` event is not the model speaking.
        let injected = text(event, "type") == Some("user");
        let held_synthetic = !injected
            && rec.pp.command_turn.as_deref().is_some_and(|c| !c.is_empty())
            && events::read_synthetic_text(event).is_some();
        if !injected {
            rec.pp.pending_skill_tool_ids.clear();
        }
        for block in &content {
            match block_type(block).as_str() {
                "text" => {
                    let Some(said) = non_empty(block, "text") else { continue };
                    if injected {
                        self.absorb_injected(rec, &sink, said, event.get("isSynthetic") == Some(&Value::Bool(true)));
                        continue;
                    }
                    if held_synthetic {
                        rec.pp.synthetic_held.get_or_insert_with(String::new).push_str(said);
                        continue;
                    }
                    let mut rest = said;
                    if let Some(streamed) = rec.pp.streamed_text.as_deref().filter(|s| !s.is_empty()) {
                        if let Some(after) = rest.strip_prefix(streamed) {
                            rest = after;
                            rec.pp.streamed_text = None;
                        }
                    }
                    if rest.is_empty() {
                        continue;
                    }
                    rec.pp.full_text.push_str(rest);
                    emit(&sink, "onTextDelta", vec![rest.into(), rec.pp.full_text.clone().into()]);
                }
                "thinking" => {
                    if let Some(thought) = non_empty(block, "thinking").filter(|_| !injected) {
                        emit(&sink, "onThinkingDelta", vec![thought.into()]);
                    }
                }
                "tool_use" => {
                    let tool_id = text(block, "id").map(str::to_owned).unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                    if rec.pp.settled_tool_calls.contains(&tool_id) {
                        continue;
                    }
                    let name = block.get("name").filter(|n| !n.is_null()).map(crate::provider::js::string).unwrap_or_default();
                    if name == "Skill" {
                        let skill = block.get("input").and_then(|i| text(i, "skill")).unwrap_or("").to_owned();
                        rec.pp.skill_tool_names.insert(tool_id.clone(), skill);
                    }
                    let input = block.get("input").cloned();
                    let pooled = st.is_pooled(rec).then(|| rec.pp.session_key.clone());
                    let key_of = |_: &PersistentProcess| pooled.clone();
                    let host = self.deps.input.clone();
                    let ctx = InputContext { events: &Decoder, host: host.as_ref(), session_key_of: &key_of, now: now() };
                    if rec.pp.active_tool_calls.contains(&tool_id) {
                        // Announced from the partials: the complete input now.
                        let args = match input.filter(|i| !i.is_null()) {
                            Some(Value::Object(map)) => map,
                            _ => Map::new(),
                        };
                        partial_input::finalize_tool_args(&mut rec.pp, Some(&sink), &tool_id, &name, args, ctx);
                    } else {
                        rec.pp.active_tool_calls.insert(tool_id.clone());
                        if is_sub_agent_tool_name(&name) {
                            rec.pp.sidechain.update_parent_input(&tool_id, input.as_ref().unwrap_or(&Value::Null));
                        }
                        let shown = input.clone().unwrap_or(Value::Null);
                        emit(&sink, "onToolStart", vec![tool_id.clone().into(), name.clone().into(), shown.clone()]);
                        rec.pp.args_finalized.insert(tool_id.clone());
                        partial_input::detect_user_input_for_tool(&mut rec.pp, Some(&sink), &tool_id, &name, &shown, ctx);
                    }
                    if let Some(usage) = &call_usage {
                        if sink.handles("onToolUsage") && new_actions > 0 && !rec.pp.attributed_tool_calls.contains(&tool_id) {
                            rec.pp.attributed_tool_calls.insert(tool_id.clone());
                            let share = events::split_call_usage(usage, f64::from(new_actions));
                            emit(&sink, "onToolUsage", vec![tool_id.into(), json_of(&share)]);
                        }
                    }
                }
                "tool_result" => {
                    let Some(tool_id) = non_empty(block, "tool_use_id") else { continue };
                    if rec.pp.settled_tool_calls.contains(tool_id) {
                        continue;
                    }
                    let result = tool_result_text(block.get("content").unwrap_or(&Value::Null));
                    let is_error = block.get("is_error") == Some(&Value::Bool(true));
                    if rec.pp.sidechain.has(tool_id) && sink.handles("onSubAgentUpdate") {
                        if let Some(snap) = rec.pp.sidechain.finish(tool_id, &result) {
                            let said = if snap.full_text.is_empty() { result.clone() } else { snap.full_text.clone() };
                            emit(&sink, "onSubAgentUpdate", vec![tool_id.into(), update_of(&snap, true, Some(said))]);
                        }
                        rec.pp.sidechain.delete(tool_id);
                    }
                    emit(&sink, "onToolResult", vec![tool_id.into(), result.into(), is_error.into()]);
                    rec.pp.active_tool_calls.remove(tool_id);
                    rec.pp.settled_tool_calls.insert(tool_id.to_owned());
                    if rec.pp.skill_tool_names.contains_key(tool_id) {
                        rec.pp.pending_skill_tool_ids.push(tool_id.to_owned());
                    }
                    if rec.pp.pending_inputs.shift_remove(tool_id).is_some() {
                        self.deps.host.end_ask(&rec.pp.session_key);
                    }
                }
                _ => {}
            }
        }
    }

    fn sub_agent_blocks(&self, rec: &mut Rec, event: &Value, parent: &str, content: &[Value], sink: &Sink) {
        if !rec.pp.sidechain.has(parent) {
            rec.pp.sidechain.register_parent(parent, &json!({}));
        }
        for block in content {
            match text(block, "type") {
                Some("text") => {
                    // In `user` events the text is the CLI's injection, not the sub-agent's.
                    if let Some(said) = non_empty(block, "text").filter(|_| text(event, "type") != Some("user")) {
                        rec.pp.sidechain.record_child_text(parent, said);
                    }
                }
                Some("tool_use") => {
                    let child = text(block, "id").map(str::to_owned).unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                    let name = block.get("name").filter(|n| !n.is_null()).map(crate::provider::js::string).unwrap_or_default();
                    let input = block.get("input").unwrap_or(&Value::Null);
                    rec.pp.sidechain.record_child_tool_use(parent, &child, &name, input);
                }
                Some("tool_result") => {
                    if let Some(child) = non_empty(block, "tool_use_id") {
                        let result = tool_result_text(block.get("content").unwrap_or(&Value::Null));
                        rec.pp.sidechain.record_child_tool_result(child, &result, block.get("is_error") == Some(&Value::Bool(true)));
                    }
                }
                _ => {}
            }
        }
        self.emit_sub_agent(rec, parent, sink);
    }

    /// Text the CLI injected: only a skill's body has a home, its tool row.
    fn absorb_injected(&self, rec: &mut Rec, sink: &Sink, said: &str, synthetic: bool) {
        if !synthetic || rec.pp.pending_skill_tool_ids.is_empty() {
            return;
        }
        let pending = rec.pp.pending_skill_tool_ids.remove(0);
        if pending.is_empty() {
            return;
        }
        if let Some(skill) = user_event_text::skill_body_from_injected_text(said) {
            emit(sink, "onToolResult", vec![pending.into(), skill.body.into(), false.into()]);
        }
    }

    /// A sub-agent's snapshot, bursts coalesced; a finished one never waits.
    fn emit_sub_agent(&self, rec: &mut Rec, parent: &str, sink: &Sink) {
        if !sink.handles("onSubAgentUpdate") {
            return;
        }
        if rec.pp.sidechain.snapshot(parent).is_some_and(|s| s.finished) {
            if let Some(timer) = rec.pp.sub_agent_emit.get_mut(parent).and_then(|slot| slot.timer.take()) {
                timer.abort();
            }
            self.send_sub_agent(rec, parent);
            return;
        }
        let window = self.timing.subagent_coalesce_ms as i64;
        let slot = rec.pp.sub_agent_emit.entry(parent.to_owned()).or_default();
        if slot.timer.is_some() {
            return;
        }
        let since = now() - slot.last_at;
        if since >= window {
            self.send_sub_agent(rec, parent);
            return;
        }
        let (me, id, generation, parent_id) = (self.weak(), rec.id, rec.heartbeat_gen, parent.to_owned());
        let delay = Duration::from_millis((window - since).max(0) as u64);
        let task = self.runtime.spawn(async move {
            tokio::time::sleep(delay).await;
            let Some(inner) = me.upgrade() else { return };
            inner.with(id, |_, rec| {
                // `stop_heartbeat` drops the queued updates.
                if rec.heartbeat_gen == generation {
                    inner.send_sub_agent(rec, &parent_id);
                }
            });
        });
        if let Some(slot) = rec.pp.sub_agent_emit.get_mut(parent) {
            slot.timer = Some(task.abort_handle());
        }
    }

    fn send_sub_agent(&self, rec: &mut Rec, parent: &str) {
        let Some(snap) = rec.pp.sidechain.snapshot(parent) else { return };
        if let Some(slot) = rec.pp.sub_agent_emit.get_mut(parent) {
            slot.last_at = now();
            slot.timer = None;
        }
        if let Some(sink) = &rec.pp.stream_handler {
            emit_sub_agent_snapshot(sink, parent, &snap);
        }
        if snap.finished {
            rec.pp.sub_agent_emit.shift_remove(parent);
        }
    }
}
