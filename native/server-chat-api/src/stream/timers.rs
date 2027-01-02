//! `server/routes/chat-timers.ts`: soft, grace and hard timers, and the tool
//! bookkeeping they read. Timers are deadlines; [`ChatStream::advance`] fires them.

use serde_json::{json, Value};
use topics_server_chat::api::declared_wait::PIN_YOUR_QUESTION;
use topics_server_shared::shared::channel_origin::channel_kind_of_icon;

use super::js::{object, truthy};
use super::{ChatStream, Deferred, PendingHook, State};
use crate::markers::strip_slow_annotation;

const SOFT: usize = 0;
const GRACE: usize = 1;
const HARD: usize = 2;

impl ChatStream {
    pub(crate) fn arm_initial_timers(&mut self) {
        self.arm(HARD, self.windows.hard_ms);
        // The soft timer starts at once: initial silence is the case to watch.
        self.arm_soft_timer();
    }

    fn timer(&mut self, which: usize) -> &mut Option<i64> {
        match which {
            SOFT => &mut self.soft_timer,
            GRACE => &mut self.grace_timer,
            _ => &mut self.hard_timer,
        }
    }

    fn arm(&mut self, which: usize, after_ms: i64) {
        self.sequence += 1;
        self.timer_order[which] = self.sequence;
        let at = self.ports.now_ms() + after_ms.max(1);
        *self.timer(which) = Some(at);
    }

    pub(crate) fn defer(&mut self, after_ms: i64, work: Deferred) {
        self.sequence += 1;
        // `setTimeout(0)` is one millisecond in the runtime.
        self.deferred.push((self.ports.now_ms() + after_ms.max(1), self.sequence, work));
    }

    /// The earliest moment [`Self::advance`] has something to do.
    pub fn next_deadline(&self) -> Option<i64> {
        [self.soft_timer, self.grace_timer, self.hard_timer]
            .into_iter()
            .flatten()
            .chain(self.deferred.iter().map(|d| d.0))
            .min()
    }

    /// Fires, in order, every timer due at `now`.
    pub fn advance(&mut self, now: i64) {
        loop {
            let timers = [self.soft_timer, self.grace_timer, self.hard_timer];
            let timer = (0..3)
                .filter_map(|i| timers[i].map(|at| (at, self.timer_order[i], i)))
                .min();
            let later = self.deferred.iter().enumerate().map(|(i, d)| (d.0, d.1, i)).min();
            let take_timer = match (timer, later) {
                (Some(t), Some(d)) => (t.0, t.1) < (d.0, d.1),
                (Some(_), None) => true,
                _ => false,
            };
            let Some(due) = (if take_timer { timer } else { later }).filter(|due| due.0 <= now) else { return };
            if take_timer {
                *self.timer(due.2) = None;
                match due.2 {
                    SOFT => self.soft_timeout(),
                    GRACE => self.grace_expiry(),
                    _ => self.hard_timeout(),
                }
            } else {
                let (_, _, work) = self.deferred.remove(due.2);
                self.run_deferred(work);
            }
        }
    }

    fn run_deferred(&mut self, work: Deferred) {
        match work {
            Deferred::AttachMedia(request) => self.ports.attach_media(request),
            Deferred::AutoBind(topic) => self.ports.auto_bind_project(&topic),
            Deferred::AfterTurn { goal_turn, turn_error } => self.after_turn(goal_turn, turn_error),
        }
    }

    fn after_turn(&mut self, goal_turn: Value, turn_error: bool) {
        let ports = self.ports.clone();
        let Some(topic) = self.topic.clone() else { return };
        let topic_id = topic["id"].as_str().unwrap_or_default();
        // A chat in its own worktree gets a live preview when the turn touched the interface.
        if !self.input.dispatched {
            let clean = goal_turn["end"] == "end_turn" && !truthy(&goal_turn["discarded"]) && !turn_error;
            ports.on_chat_turn_end(topic_id, clean);
        }
        // The turn's last word, fixed before the goal loop can write anything.
        let hook = (self.input.has_hooks && self.input.provider_name == "topics").then(|| ports.hook_chain(&self.input.session_key));
        ports.goal_on_turn_end(goal_turn.clone());
        // What the report says it waits for is pinned above the chat (OPENQ-14).
        let ended_cleanly = goal_turn["end"] == "end_turn" && !truthy(&goal_turn["discarded"]) && !turn_error;
        let own_chat = !self.input.dispatched && !self.input.board_agent_turn && !self.input.native_child_chat && channel_kind_of_icon(topic["icon"].as_str()).is_none();
        let ask_to_pin = ended_cleanly
            && own_chat
            && ports.reconcile_declared_wait(
                &self.input.session_key,
                json!({ "topicId": topic_id, "report": goal_turn["lastAssistantText"], "byPerson": truthy(&goal_turn["fromHuman"]), "startedAtMs": self.request_start_ms }),
            );
        let Some(hook) = hook else { return };
        let chain_length = hook["chainLength"].clone();
        let cwd = if topic["projectPath"].is_null() { json!(self.input.workspace_dir) } else { topic["projectPath"].clone() };
        ports.run_turn_end_hook(json!({
            "hook_event_name": "turn-end",
            "session_id": self.input.session_key,
            "cwd": cwd,
            "stop_hook_active": chain_length.as_f64().is_some_and(|n| n > 0.0),
        }));
        self.pending_hook = Some(PendingHook { chain_length, turn_last_row_id: hook["turnLastRowId"].clone(), goal_turn, turn_error, ask_to_pin });
    }

    /// The `turn-end` hook answered; `goal_bought_turn` is `goalBoughtTurn` of
    /// the goal loop's outcome.
    pub fn on_hook_verdict(&mut self, verdict: Value, goal_bought_turn: bool) {
        let Some(pending) = self.pending_hook.take() else { return };
        let session_key = self.input.session_key.clone();
        if truthy(&verdict["ok"]) {
            let asked = verdict["continueWith"].as_str().filter(|t| !t.is_empty());
            let text: Vec<&str> = asked.into_iter().chain(pending.ask_to_pin.then_some(PIN_YOUR_QUESTION)).collect();
            // Sent on with no text too: an earlier request may still be owed.
            // The question to pin is its own request: what is owed is kept hook by hook.
            let mut requests = verdict["requests"].as_array().cloned().unwrap_or_else(|| {
                asked.map(|text| object([("text", json!(text)), ("askedBy", verdict["askedBy"].clone())])).into_iter().collect()
            });
            if pending.ask_to_pin {
                requests.push(json!({ "text": PIN_YOUR_QUESTION }));
            }
            let goal = &pending.goal_turn;
            let mut request = object([
                ("sessionKey", json!(session_key)),
                ("subagentChat", json!(self.input.native_child_chat)),
                ("text", json!(text.join("\n\n"))),
                ("chainLength", pending.chain_length),
                ("turnLastRowId", pending.turn_last_row_id),
                ("endedCleanly", json!(goal["end"] == "end_turn" && !truthy(&goal["discarded"]) && !pending.turn_error)),
                ("pendingAsk", goal["pendingAsk"].clone()),
                ("goalOwnsTurn", json!(goal_bought_turn)),
            ]);
            if verdict["askedBy"].is_object() {
                request["askedBy"] = verdict["askedBy"].clone();
            }
            request["requests"] = requests.into();
            self.ports.continue_after_turn_end_hook(request);
            return;
        }
        let reason = verdict["reason"].as_str().unwrap_or_default().to_string();
        let stored = self.ports.append_assistant_message(&session_key, &reason);
        self.ports.broadcast_all(json!({ "type": "message", "sessionKey": session_key, "message": object([
            ("id", stored["id"].clone()), ("role", json!("assistant")), ("content", json!(reason)), ("timestamp", stored["timestamp"].clone()),
        ]) }));
        self.ports.broadcast_all(object([
            ("type", json!("message:new")),
            ("topicId", self.topic_id_value()),
            ("sessionKey", json!(session_key)),
            ("role", json!("assistant")),
            ("messageId", stored["id"].clone()),
            ("content", json!(reason)),
            ("preview", json!(super::js::head(&reason, 100))),
        ]));
        let topic_id = self.topic_id().unwrap_or_default().to_string();
        self.ports.update_unread(&topic_id);
    }

    pub(crate) fn clear_all_timers(&mut self) {
        // The deferred block write goes too: every path here rewrites the row whole.
        self.ports.dispose_body();
        self.ports.release_body_flush(&self.input.session_key);
        self.soft_timer = None;
        self.grace_timer = None;
        self.hard_timer = None;
    }

    /// Closes the turn in the registry and tells the screens what it cancelled.
    pub(crate) fn end_stream_and_announce(&mut self, keep_awaiting: &[String]) -> Vec<Value> {
        let interrupted = self.ports.end_stream(&self.input.session_key, &self.row_id, keep_awaiting);
        for call in &interrupted {
            let frame = self.frame(
                "stream:tool_result",
                [
                    ("toolCallId", call["id"].clone()),
                    ("status", json!("error")),
                    ("result", call["result"].clone()),
                    ("error", call["error"].clone()),
                    ("endedAt", call["endedAt"].clone()),
                ],
            );
            self.turn_frame(frame);
        }
        interrupted
    }

    /// Reads `tracked`/`executing` as they are now: apply the event first.
    fn arm_soft_timer(&mut self) {
        if self.state != State::Streaming {
            return;
        }
        // Announced is not running.
        if self.ports.tools_suspend_soft_timer(self.tracked.len(), self.executing.len(), self.signals_exec_start) {
            self.soft_timer = None;
            return;
        }
        self.arm(SOFT, self.windows.soft_ms);
    }

    fn soft_timeout(&mut self) {
        if self.state != State::Streaming {
            return;
        }
        self.state = State::SoftTimedOut;
        self.soft_timed_out_at = Some(self.ports.now_ms());
        // Kept on the registry too, for whoever attaches later.
        self.ports.set_stream_slow(&self.input.session_key, true);
        // Slowness is said, never written in the message.
        if self.topic.is_some() {
            let frame = self.frame("stream:slow", [("messageId", json!(self.row_id)), ("graceMs", json!(self.windows.grace_ms))]);
            self.ports.broadcast_all(frame);
        }
        self.ports.log_stream("soft_timeout", self.log_entry(self.ports.now_ms() - self.request_start_ms));
        self.arm(GRACE, self.windows.grace_ms);
    }

    fn log_entry(&self, duration_ms: i64) -> Value {
        object([
            ("sessionKey", json!(self.input.session_key)),
            ("topicId", self.topic_id_value()),
            ("durationMs", json!(duration_ms)),
            ("toolCallCount", json!(self.tracked.len())),
        ])
    }

    fn grace_expiry(&mut self) {
        if self.state != State::SoftTimedOut || self.stepped_back() {
            return;
        }
        let session_key = self.input.session_key.clone();
        // A live child is silent, not dead (compaction, a long tool): extend,
        // after asking the provider to re-attach in case we stopped hearing it.
        if self.ports.provider_process_alive(&session_key) {
            eprintln!("[StreamWS] Grace expired but provider process is alive on {session_key}: extending grace {}s", self.windows.grace_ms / 1000);
            self.ports.provider_resync(&session_key);
            self.ports.update_stream_content(&session_key, &self.content, &self.thinking);
            self.arm(GRACE, self.windows.grace_ms);
            return;
        }
        eprintln!("[StreamWS] Grace expired without recovery on {session_key}: finalize as timeout");
        const MESSAGE: &str = "⚠️ Response timed out. The AI service took too long to respond. Please try again.";
        self.watchdog_close("grace expired", "grace-expiry", MESSAGE, "\n\n---\n*[Response timed out]*");
    }

    fn hard_timeout(&mut self) {
        if self.state == State::Finalized || self.stepped_back() {
            return;
        }
        let session_key = self.input.session_key.clone();
        // Never kill a turn whose child process is alive.
        if self.ports.provider_process_alive(&session_key) {
            eprintln!("[StreamWS] Hard cap reached but provider process is alive on {session_key}: extending");
            self.ports.update_stream_content(&session_key, &self.content, &self.thinking);
            self.arm(HARD, self.windows.hard_ms);
            return;
        }
        let minutes = topics_server_core::js::number(self.windows.hard_ms as f64 / 60_000.0);
        let message = format!("⚠️ Hard timeout ({minutes} min) reached. The provider stopped responding.");
        let footnote = format!("\n\n---\n*[Hard timeout ({minutes} min) reached]*");
        self.watchdog_close("hard cap reached", "hard-timeout", &message, &footnote);
    }

    /// After a restart a message sent again can be picked up twice: two streams on one row,
    /// and the provider speaks to the second. Once that one has closed the row, this one
    /// leaves: its timeout was written over an answer already given, and its abort reached
    /// the turn that came next.
    fn stepped_back(&mut self) -> bool {
        if !self.ports.row_closed(&self.row_id) {
            return false;
        }
        eprintln!("[StreamWS] {}: the row {} was closed by another stream, leaving it as it is", self.input.session_key, self.row_id);
        self.state = State::Finalized;
        self.clear_all_timers();
        let end = self.ports.read_turn_end(&self.input.session_key).filter(|d| d["atMs"].as_i64().is_some_and(|at| at >= self.request_start_ms));
        self.write_turn_end(end.as_ref().map(|d| &d["info"]));
        self.sse("[DONE]".into());
        self.close_client();
        true
    }

    /// The shared tail of the two watchdog ends; `finalize` never runs for them.
    fn watchdog_close(&mut self, detail: &str, path: &str, message: &str, footnote: &str) {
        let ports = self.ports.clone();
        let session_key = self.input.session_key.clone();
        self.state = State::Finalized;
        // Without this a headless driver would read the default `end_turn`.
        let mut end = ports.cancelled("watchdog", Some(detail));
        super::js::spread(&mut end, &object([("turnId", self.turn_id.clone().map_or(Value::Null, Value::String))]));
        ports.record_turn_end(&session_key, end);
        self.content = strip_slow_annotation(&self.content).to_string();
        if super::js::trim(&self.content).is_empty() {
            self.content = message.to_string();
        } else {
            self.content.push_str(footnote);
        }
        let blocks = ports.append_interrupted_verdict(&self.blocks, message, "watchdog");
        ports.update_message(
            &session_key,
            object([("content", json!(self.content)), ("blocks", blocks), ("clearsPartial", json!(true)), ("endReason", json!("closed-outside"))]),
            Some(&self.row_id),
        );
        self.end_stream_and_announce(&[]);
        ports.provider_unregister_handler(&session_key);
        // Unregistering is a no-op for some providers: the process must be stopped too.
        ports.provider_abort(&session_key, "watchdog");
        if let Some(topic) = self.topic.clone() {
            let error = self.frame("stream:error", [("error", json!(message))]);
            ports.broadcast_all(error);
            let end = self.frame(
                "stream:end",
                [
                    ("messageId", json!(self.row_id)),
                    ("stopReason", json!("cancelled")),
                    ("stopCause", json!("watchdog")),
                    ("reason", json!("error")),
                    ("error", json!(message)),
                    ("dispatched", if self.input.dispatched { json!(true) } else { Value::Null }),
                ],
            );
            ports.broadcast_all(end);
            ports.end_turn_attention(
                &topic,
                json!({ "messageId": self.row_id, "stopCause": "watchdog", "reason": "error", "error": message, "dispatched": self.input.board_agent_turn }),
                Value::Null,
            );
            ports.finalize_turn_activity(&topic, None);
        }
        if path == "hard-timeout" {
            ports.log_stream("hard_timeout", self.log_entry(ports.now_ms() - self.request_start_ms));
        }
        let cancelled = ports.cancelled("watchdog", None);
        self.clear_all_timers();
        self.write_turn_end(Some(&cancelled));
        self.sse("[DONE]".into());
        self.close_client();
    }

    fn recover_from_soft_timeout(&mut self) {
        if self.state != State::SoftTimedOut {
            return;
        }
        self.grace_timer = None;
        self.state = State::Streaming;
        self.content = strip_slow_annotation(&self.content).to_string();
        let ports = self.ports.clone();
        ports.update_message(&self.input.session_key, json!({ "content": self.content }), Some(&self.row_id));
        ports.set_stream_slow(&self.input.session_key, false);
        if self.topic.is_some() {
            let frame = self.frame("stream:resumed", [("messageId", json!(self.row_id))]);
            ports.broadcast_all(frame);
        }
        ports.log_stream("recovered", self.recovered_entry(Value::Null));
        self.soft_timed_out_at = None;
    }

    pub(crate) fn recovered_entry(&self, extra: Value) -> Value {
        let duration = self.soft_timed_out_at.map_or(Value::Null, |at| json!(self.ports.now_ms() - at));
        object([("sessionKey", json!(self.input.session_key)), ("topicId", self.topic_id_value()), ("durationMs", duration), ("extra", extra)])
    }

    /// The single entry point of every provider event.
    pub(crate) fn reset_stream_timer(&mut self) {
        if self.state == State::Finalized {
            return;
        }
        // Any event proves the stream alive to the stale-stream sweeper.
        self.ports.update_stream_content(&self.input.session_key, &self.content, &self.thinking);
        if self.state == State::SoftTimedOut {
            self.recover_from_soft_timeout();
        }
        if self.retry_announced {
            self.retry_announced = false;
            self.ports.set_stream_retry(&self.input.session_key, None);
            if self.topic.is_some() {
                let frame = self.frame("stream:resumed", [("messageId", json!(self.row_id))]);
                self.ports.broadcast_all(frame);
            }
        }
        self.arm_soft_timer();
    }

    /// A tool ended: it leaves the sets first, then the timer re-arms.
    pub(crate) fn settle_tracked_tool(&mut self, id: &str) {
        self.ports.forget_live_tool_tail(&self.input.session_key, id);
        if let Some(at) = self.tracked.iter().position(|t| t == id) {
            self.tracked.remove(at);
        }
        if let Some(at) = self.executing.iter().position(|t| t == id) {
            self.executing.remove(at);
        }
        self.reset_stream_timer();
    }

    pub(crate) fn mark_tool_executing(&mut self, id: &str) {
        if !self.executing.iter().any(|t| t == id) {
            self.executing.push(id.to_string());
        }
        self.reset_stream_timer();
    }

    /// Shells the agent leaves in the background stay in the Processes panel.
    pub(crate) fn track_background_shell(&mut self, detail: Option<&Value>, result: &str, is_error: bool) {
        let ports = self.ports.clone();
        let Some(action) = ports.classify_shell(detail, result, is_error) else { return };
        let session_key = self.input.session_key.clone();
        let shell_id = action["shellId"].as_str().unwrap_or_default();
        match action["kind"].as_str() {
            Some("start") => {
                // The topic's folder comes before the tool's: the panel groups by project.
                let cwd = self
                    .topic
                    .as_ref()
                    .and_then(|t| ports.resolve_topic_cwd(t))
                    .filter(|c| !c.is_empty())
                    .or_else(|| action["cwd"].as_str().filter(|c| !c.is_empty()).map(str::to_string))
                    .unwrap_or_else(|| ports.server_cwd());
                let topic_id = self.topic.as_ref().map_or(Value::Null, |t| t["id"].clone());
                let mut shell = json!({ "sessionKey": session_key, "topicId": topic_id, "cwd": cwd });
                for key in ["shellId", "outputPath", "command"] {
                    if !action[key].is_null() {
                        shell[key] = action[key].clone();
                    }
                }
                if let Some(pid) = ports.session_cli_pid(&session_key) {
                    shell["ownerPid"] = json!(pid);
                }
                ports.register_shell(shell);
            }
            Some("output") => {
                let keep = |key: &str| if truthy(&action[key]) { action[key].clone() } else { Value::Null };
                ports.note_shell_output(&session_key, shell_id, object([("output", keep("output")), ("status", keep("status")), ("exitCode", action["exitCode"].clone())]));
            }
            _ => ports.close_shell(&session_key, shell_id),
        }
    }

    /// The end was decided outside (stale-stream sweeper, the abort route):
    /// only the SSE client is left to free.
    pub fn on_external_abort(&mut self) {
        if self.state == State::Finalized {
            return;
        }
        // The blocks are saved before the turn is declared over, the last moment one can.
        self.persist_blocks(true);
        self.state = State::Finalized;
        self.clear_all_timers();
        let session_key = self.input.session_key.clone();
        self.ports.provider_unregister_handler(&session_key);
        // Deposited by whoever aborted; an older one is another turn's.
        let info = self
            .ports
            .read_turn_end(&session_key)
            .filter(|d| d["atMs"].as_i64().is_some_and(|at| at >= self.request_start_ms))
            .map_or_else(|| json!({ "end": "cancelled" }), |d| d["info"].clone());
        self.write_turn_end(Some(&info));
        self.sse("[DONE]".into());
        self.close_client();
    }
}
