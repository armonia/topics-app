//! `server/routes/chat-handler.ts`: the provider's events of a turn.

use topics_server_core::js::iso_time;
use serde_json::{json, Value};

use super::js::{self, object, truthy};
use super::{ChatStream, SAVE_INTERVAL};
use crate::markers::compute_clean_broadcast_delta;

/// One callback of Bun's `StreamHandler`.
#[derive(Debug, Clone)]
pub enum ProviderEvent {
    TextDelta(String),
    ThinkingStart,
    ThinkingEnd,
    ThinkingDelta(String),
    ToolStart { id: String, name: String, args: Option<Value> },
    ToolExecStart { id: String },
    ToolUpdate { id: String, partial: String },
    ToolActivity,
    Retry(Value),
    ToolArgsUpdate { id: String, args: Value, partial: bool },
    UserInputRequired { id: String, schema: Value },
    SubAgentUpdate { parent_id: String, snapshot: Value },
    ToolResult { id: String, result: String, is_error: bool },
    /// `{inputTokens, outputTokens, ...}` of one action.
    ToolUsage { id: String, usage: Value },
    Compaction(Value),
    CommandAnswer(Value),
    Plan(Value),
    CallUsage(Value),
    ContextSize { tokens: f64, model: Option<String>, window: Option<f64> },
    Done(Value),
    Error(String),
    Aborted(Value),
}

/// How a tool the route ran ended: `Ok` is the handler's result, `Err` its message.
pub type ToolDone = Result<Value, String>;

impl ChatStream {
    pub fn on_event(&mut self, event: ProviderEvent) {
        if self.finalized() {
            return self.on_late_event(event);
        }
        self.on_live_event(event);
    }

    pub(super) fn on_live_event(&mut self, event: ProviderEvent) {
        match event {
            ProviderEvent::TextDelta(text) => self.text_delta(&text),
            ProviderEvent::ThinkingStart => {
                self.reset_stream_timer();
                let frame = self.frame("stream:thinking_start", []);
                self.to_topic(frame);
                self.sse(json!({ "thinking": { "open": true } }).to_string());
            }
            ProviderEvent::ThinkingEnd => {
                let frame = self.frame("stream:thinking_end", []);
                self.to_topic(frame);
                self.sse(json!({ "thinking": { "open": false } }).to_string());
            }
            ProviderEvent::ThinkingDelta(text) => {
                self.reset_stream_timer();
                self.thinking.push_str(&text);
                self.append_text("thinking", &text);
                self.piece("stream:thinking_chunk", &text, js::len(&self.thinking));
                if !text.is_empty() {
                    self.sse(json!({ "choices": [{ "index": 0, "delta": { "thinking": text } }] }).to_string());
                }
            }
            ProviderEvent::ToolStart { id, name, args } => self.tool_start(&id, &name, args),
            ProviderEvent::ToolExecStart { id } => self.tool_exec_start(&id),
            ProviderEvent::ToolUpdate { id, partial } => {
                self.reset_stream_timer();
                self.ports.remember_live_tool_tail(&self.input.session_key, &id, &partial);
                let frame = self.frame("stream:tool_update", [("toolCallId", json!(id)), ("partialResult", json!(partial))]);
                self.turn_frame(frame);
            }
            // A tool's input is streaming: alive, with nothing new to show.
            ProviderEvent::ToolActivity => self.reset_stream_timer(),
            ProviderEvent::Retry(info) => self.retry(info),
            ProviderEvent::ToolArgsUpdate { id, args, partial } => self.tool_args(&id, args, partial),
            ProviderEvent::UserInputRequired { id, schema } => self.input_required(&id, schema),
            ProviderEvent::SubAgentUpdate { parent_id, snapshot } => self.sub_agent(&parent_id, &snapshot),
            ProviderEvent::ToolResult { id, result, is_error } => self.tool_result(&id, result, is_error),
            ProviderEvent::ToolUsage { id, usage } => self.tool_usage(&id, &usage),
            ProviderEvent::Compaction(marker) => self.compaction(marker),
            ProviderEvent::CommandAnswer(answer) => {
                // A command's answer is the pane's card, never a message (CMDUI-04).
                self.reset_stream_timer();
                self.answered_as_command = true;
                let outcome = if truthy(&answer["outcome"]) { answer["outcome"].clone() } else { Value::Null };
                let frame = self.frame("stream:command-answer", [("command", answer["command"].clone()), ("text", answer["text"].clone()), ("outcome", outcome)]);
                self.to_topic(frame);
            }
            ProviderEvent::Plan(steps) => self.plan(steps),
            ProviderEvent::CallUsage(usage) => self.call_usage(usage),
            ProviderEvent::ContextSize { tokens, model, window } => self.context_size(tokens, model, window),
            ProviderEvent::Done(message) => self.done(message),
            ProviderEvent::Error(error) => self.error(&error),
            ProviderEvent::Aborted(message) => self.aborted(message),
        }
    }

    /// A piece of the answer, with the place it ends at in its row: a window that connects now is told the text so far,
    /// and this says whether the piece is already in it. Said after the text is up to date, never before, or a window
    /// that connects in between has the piece from neither.
    fn piece(&self, kind: &str, text: &str, end: usize) {
        self.ports.update_stream_content(&self.input.session_key, &self.content, &self.thinking);
        let frame = self.frame(kind, [("content", json!(text)), ("messageId", json!(self.row_id)), ("end", json!(end))]);
        self.to_topic(frame);
    }

    fn content_chunk(&mut self, delta: &str) {
        self.piece("stream:content_chunk", delta, js::len(&self.content));
        self.sse(json!({ "choices": [{ "index": 0, "delta": { "content": delta } }] }).to_string());
    }

    fn text_delta(&mut self, text: &str) {
        self.reset_stream_timer();
        if !text.is_empty() {
            self.content.push_str(text);
            self.append_text("text", text);
            // A dev server named in prose opens the browser pane: scan the delta plus a short carry.
            let window = format!("{}{text}", self.localhost_carry);
            if !self.input.global_orchestrator {
                self.ports.detect_localhost(&window, self.topic.as_ref());
            }
            self.localhost_carry = js::tail(&window, 24).to_string();
            let (cumulative, delta) = compute_clean_broadcast_delta(&self.content, &self.last_broadcast);
            let (cumulative, delta) = (cumulative.to_string(), delta.to_string());
            self.last_broadcast = cumulative;
            if !delta.is_empty() {
                self.content_chunk(&delta);
            } else {
                self.ports.update_stream_content(&self.input.session_key, &self.content, &self.thinking);
            }
        } else {
            self.ports.update_stream_content(&self.input.session_key, &self.content, &self.thinking);
        }
        self.chunk_count += 1;
        if self.chunk_count - self.last_save_chunk >= SAVE_INTERVAL {
            self.last_save_chunk = self.chunk_count;
            self.persist(true, false);
        }
    }

    fn tool_call_frame(&mut self, call: &Value) {
        let mut frame = self.frame("stream:tool_call", [("toolCall", call.clone())]);
        js::spread(&mut frame, &self.row_of_frame());
        self.turn_frame(frame);
        self.tool_call_sse(call);
    }

    fn tool_start(&mut self, id: &str, name: &str, args: Option<Value>) {
        let args = args.filter(truthy);
        let detail = self.ports.derive_tool_detail(name, args.as_ref(), None, None);
        // With `tool-phases` the call is only announced: queued, no clock.
        let queued = self.signals_exec_start;
        let started_at = if queued {
            Value::Null
        } else {
            let prior = self.prior_tool_times(id)["startedAt"].clone();
            if prior.is_null() { json!(self.ports.now_ms()) } else { prior }
        };
        let args = args.unwrap_or_else(|| json!({}));
        let call = object([
            ("id", json!(id)),
            ("name", json!(name)),
            ("args", args.clone()),
            ("status", json!(if queued { "pending" } else { "running" })),
            ("contentOffset", json!(js::len(&self.content))),
            ("detail", detail),
            ("startedAt", started_at),
        ]);
        // A tool call is activity, or a turn of silent tools would be swept as dead.
        self.ports.update_stream_activity(&self.input.session_key);
        self.tracked.push(id.to_string());
        self.tools_started += 1;
        // After the push, never before: the soft timer reads the set now.
        self.reset_stream_timer();
        self.ports.add_tool_call(&self.input.session_key, call.clone(), &self.row_id);
        self.append_tool_block(call.clone());
        self.tool_call_frame(&call);

        let Some(topic) = self.topic.clone() else { return };
        let global = self.input.global_orchestrator;
        if name == "sessions_spawn" && !global {
            self.ports.watch_subagents(topic["id"].as_str().unwrap_or_default(), &self.input.session_key);
        }
        // Native `browser_*` tools, only for providers that do not run them
        // themselves (BROWSER-CHAT-04).
        if name.starts_with("browser_")
            && self.input.has_browser_service
            && !global
            && !self.ports.runs_browser_tools_itself(&self.input.provider_name)
        {
            self.mark_tool_executing(id);
            self.route_tools.push(id.to_string());
            self.ports.dispatch_browser_tool(id, name, &args, &topic);
        }
        // Control tools, only where the route registered them.
        if self.ports.is_control_tool(name) && !global && self.ports.is_passthrough_provider(&self.input.provider_name) {
            self.mark_tool_executing(id);
            self.ports.dispatch_control_tool(id, name, &args, &topic);
        }
    }

    /// The common end of a tool the route ran itself.
    fn dispatched_end(&mut self, id: &str, status: &str, result: &str, detail: Value) {
        let ended_at = self.ports.now_ms();
        self.ports.update_tool_result(&self.input.session_key, id, result, None, ended_at, &self.row_id);
        self.update_block_tool(id, object_with_detail(status, result, ended_at, &detail));
        let frame = self.frame(
            "stream:tool_result",
            [("toolCallId", json!(id)), ("status", json!(status)), ("result", json!(result)), ("detail", detail.clone()), ("endedAt", json!(ended_at))],
        );
        self.turn_frame(frame);
        self.tool_result_sse(object([("id", json!(id)), ("status", json!(status)), ("result", json!(result)), ("detail", detail), ("endedAt", json!(ended_at))]));
        self.settle_tracked_tool(id);
    }

    /// `name` and `args` are those of the `ToolStart` that dispatched.
    pub fn on_browser_tool_done(&mut self, id: &str, name: &str, args: &Value, outcome: ToolDone) {
        self.route_tools.retain(|t| t != id);
        let result = match outcome {
            Ok(result) => result,
            Err(message) => {
                let failed = json!({ "error": message }).to_string();
                self.dispatched_end(id, "error", &failed, Value::Null);
                return;
            }
        };
        let text = result.as_str().map_or_else(|| topics_server_core::js::stringify(&result), str::to_string);
        // A native pane resolves `{error}` instead of throwing (CHAT-BROWSER-01).
        let failed = result.as_object().is_some_and(|r| r.contains_key("error"));
        let detail = self.ports.derive_tool_detail(name, Some(args), Some(&text), Some(failed));
        self.dispatched_end(id, "success", &text, detail);
        // `browser_open` moves a server-side browser: open the visible pane too.
        if name != "browser_open" {
            return;
        }
        let Some(topic) = self.topic.clone() else { return };
        let url = result["url"].as_str().or_else(|| args["url"].as_str()).filter(|u| !u.is_empty());
        if let Some(url) = url {
            let topic_id = topic["id"].as_str().unwrap_or_default();
            let context_id = self.ports.browser_context_id(&topic);
            self.ports.broadcast_all(json!({ "type": "browser:navigate", "topicId": topic["id"], "contextId": context_id, "url": url }));
            self.ports.mark_browser_navigated(topic_id);
        }
    }

    pub fn on_control_tool_done(&mut self, id: &str, outcome: Result<String, String>) {
        match outcome {
            Ok(confirmation) => self.dispatched_end(id, "success", &confirmation, Value::Null),
            Err(message) => {
                let failed = json!({ "error": message }).to_string();
                self.dispatched_end(id, "error", &failed, Value::Null);
            }
        }
    }

    fn tool_exec_start(&mut self, id: &str) {
        self.ports.update_stream_activity(&self.input.session_key);
        self.mark_tool_executing(id);
        let Some(mut call) = self.find_tool_call(id).cloned() else { return };
        let started_at = self.ports.now_ms();
        js::spread(&mut call, &json!({ "status": "running", "startedAt": started_at }));
        // The cheap writer: one rewrite of the row per tool costs the turn squared.
        self.ports.add_tool_call(&self.input.session_key, call.clone(), &self.row_id);
        self.update_block_tool(id, json!({ "status": "running", "startedAt": started_at }));
        self.tool_call_frame(&call);
    }

    fn retry(&mut self, info: Value) {
        // Reset first (it clears a previous announcement), then announce.
        self.reset_stream_timer();
        self.retry_announced = true;
        let mut waiting = info.clone();
        js::spread(&mut waiting, &json!({ "at": self.ports.now_ms() }));
        self.ports.set_stream_retry(&self.input.session_key, Some(waiting));
        if self.topic.is_some() {
            let frame = self.frame(
                "stream:retry",
                [
                    ("messageId", json!(self.row_id)),
                    ("attempt", info["attempt"].clone()),
                    ("maxAttempts", info["maxAttempts"].clone()),
                    ("delayMs", info["delayMs"].clone()),
                    ("reason", info["reason"].clone()),
                ],
            );
            self.ports.broadcast_all(frame);
        }
    }

    fn tool_args(&mut self, id: &str, args: Value, partial: bool) {
        self.reset_stream_timer();
        let Some(call) = self.find_tool_call(id).cloned() else { return };
        let detail = self.ports.derive_tool_detail(call["name"].as_str().unwrap_or_default(), Some(&args), None, None);
        let mut fields = json!({ "args": args, "detail": detail });
        // `false`, not a missing key: a client merges by spread.
        if partial {
            fields["inputStreaming"] = json!(true);
        } else if truthy(&call["inputStreaming"]) {
            fields["inputStreaming"] = json!(false);
        }
        let mut merged = call;
        js::spread(&mut merged, &fields);
        // A partial update is superseded within half a second: not written.
        if !partial {
            self.ports.add_tool_call(&self.input.session_key, merged.clone(), &self.row_id);
        }
        self.update_block_tool(id, fields);
        self.tool_call_frame(&merged);
    }

    fn input_required(&mut self, id: &str, schema: Value) {
        let session_key = self.input.session_key.clone();
        // Nobody in front of a woken turn: no panel, unless a window has the chat open.
        if self.ports.stream_unattended(&session_key) {
            if self.input.global_orchestrator || !self.ports.chat_is_open(self.topic_id()) {
                return;
            }
            self.ports.keep_stream_panel(&session_key, id);
        }
        // From here the turn waits for the person: not part of its duration.
        self.ports.human_wait_open(id, self.ports.now_ms());
        let patch = json!({ "status": "waiting_for_input", "userInputSchema": schema });
        self.ports.update_tool_fields(&session_key, id, patch.clone(), &self.row_id);
        self.update_block_tool(id, patch);
        let frame = self.frame("stream:tool_user_input_required", [("toolCallId", json!(id)), ("schema", schema)]);
        self.ports.broadcast_all(frame);
        // The sender gets it on its SSE too, in order with the rest of the row.
        if let Some(call) = self.find_tool_call(id).cloned() {
            self.tool_call_sse(&call);
        }
    }

    fn sub_agent(&mut self, parent_id: &str, snapshot: &Value) {
        self.reset_stream_timer();
        let keep = |key: &str| if truthy(&snapshot[key]) { snapshot[key].clone() } else { Value::Null };
        let detail = object([
            ("type", json!("sub_agent")),
            ("subAgentType", keep("subAgentType")),
            ("description", keep("description")),
            ("actions", snapshot["actions"].clone()),
            ("result", keep("result")),
        ]);
        self.update_block_tool(parent_id, json!({ "detail": detail }));
        let frame = self.frame("stream:tool_detail", [("toolCallId", json!(parent_id)), ("detail", detail), ("finished", snapshot["finished"].clone())]);
        self.turn_frame(frame);
    }

    fn tool_result(&mut self, id: &str, mut result: String, is_error: bool) {
        let session_key = self.input.session_key.clone();
        // Activity first; the timer re-arms only at the end, once this tool left the set.
        self.ports.update_stream_activity(&session_key);
        self.ports.human_wait_close(id, self.ports.now_ms());
        let status = if is_error { "error" } else { "success" };
        let mut detail = None;
        let mut name = None;
        if let Some(call) = self.find_tool_call(id) {
            name = call["name"].as_str().map(str::to_string);
            let args = call.get("args").cloned();
            detail = Some(self.ports.derive_tool_detail(name.as_deref().unwrap_or_default(), args.as_ref(), Some(&result), Some(is_error)));
        }
        // A failure with an empty body is still a failure with a message.
        if is_error {
            result = self.ports.failed_tool_text(&result, name.as_deref());
        }
        let prior = self.prior_tool_times(id);
        let ended_at = prior["endedAt"].as_i64().unwrap_or_else(|| self.ports.now_ms());
        // The refusal of a panel kept on screen is not its answer: the row stays open.
        if self.ports.take_stream_panel(&session_key, id) {
            self.settle_tracked_tool(id);
            return;
        }
        let error = is_error.then(|| result.clone());
        self.ports.update_tool_result(&session_key, id, &result, error.as_deref(), ended_at, &self.row_id);
        let detail_value = detail.clone().unwrap_or(Value::Null);
        let mut patch = json!({ "status": status, "result": result, "error": error, "endedAt": ended_at });
        if let Some(detail) = detail.as_ref().filter(|d| truthy(d)) {
            patch["detail"] = detail.clone();
        }
        self.update_block_tool(id, patch);
        let error_value = error.clone().map_or(Value::Null, Value::String);
        let frame = self.frame(
            "stream:tool_result",
            [
                ("toolCallId", json!(id)),
                ("status", json!(status)),
                ("result", json!(result)),
                ("error", error_value.clone()),
                ("detail", detail_value.clone()),
                ("endedAt", json!(ended_at)),
            ],
        );
        self.turn_frame(frame);
        self.tool_result_sse(object([
            ("id", json!(id)),
            ("status", json!(status)),
            ("result", json!(result)),
            ("error", error_value),
            ("detail", detail_value),
            ("endedAt", json!(ended_at)),
        ]));
        // Background shells outlive their tool: this is the one place they pass.
        self.track_background_shell(detail.as_ref(), &result, is_error);
        self.settle_tracked_tool(id);
    }

    fn model_for_price(&self) -> String {
        self.live_model
            .clone()
            .filter(|m| !m.is_empty())
            .or_else(|| self.input.override_model.clone().filter(|m| !m.is_empty()))
            .unwrap_or_else(|| "unknown".into())
    }

    /// `Math.round(usd * 100)`, when there is something to charge.
    fn cents(&self, calls: &[Value]) -> Option<i64> {
        let usd = self.ports.calls_cost_usd(calls, &self.model_for_price())?;
        (usd > 0.0).then(|| (usd * 100.0 + 0.5).floor() as i64)
    }

    fn tool_usage(&mut self, id: &str, usage: &Value) {
        let tokens = usage["inputTokens"].as_f64().unwrap_or(0.0) + usage["outputTokens"].as_f64().unwrap_or(0.0);
        let cost = self.cents(std::slice::from_ref(usage));
        let patch = object([("tokens", json!(tokens)), ("costCents", cost.map_or(Value::Null, |c| json!(c)))]);
        self.ports.update_tool_fields(&self.input.session_key, id, patch.clone(), &self.row_id);
        self.update_block_tool(id, patch.clone());
        let frame = self.frame("stream:tool_usage", [("toolCallId", json!(id)), ("tokens", json!(tokens)), ("costCents", patch["costCents"].clone())]);
        self.turn_frame(frame);
    }

    fn compaction(&mut self, marker: Value) {
        self.reset_stream_timer();
        self.compacted_this_turn = true;
        let session_key = self.input.session_key.clone();
        let Some(stored) = self.ports.insert_compaction(&session_key, self.topic_id(), self.row_parent.as_deref(), marker) else { return };
        let frame = self.compaction_frame(&stored);
        self.to_topic(frame);
    }

    fn compaction_frame(&self, stored: &Value) -> Value {
        let mut frame = self.frame(
            "stream:compaction",
            [
                ("markerId", stored["id"].clone()),
                ("trigger", stored["trigger"].clone()),
                ("preTokens", stored["preTokens"].clone()),
                ("postTokens", stored["postTokens"].clone()),
                ("createdAt", stored["createdAt"].clone()),
            ],
        );
        // `afterMessageId` is sent even when null.
        frame["afterMessageId"] = stored["afterMessageId"].clone();
        frame
    }

    fn plan(&mut self, steps: Value) {
        // The agent's plan becomes the steps of the topic's goal (3.4).
        self.reset_stream_timer();
        let Some(topic_id) = self.topic_id().filter(|id| !id.is_empty()).map(str::to_string) else { return };
        // Without an active goal none is made up.
        let Some(goal) = self.ports.get_active_goal(&topic_id) else { return };
        self.ports.replace_goal_steps(goal["id"].as_str().unwrap_or_default(), steps);
        let goal = self.ports.get_active_goal(&topic_id).unwrap_or(Value::Null);
        self.ports.broadcast_all(json!({ "type": "goal:updated", "topicId": topic_id, "goal": goal }));
    }

    fn call_usage(&mut self, usage: Value) {
        self.live = self.ports.accumulate_turn_usage(&self.live, &usage);
        if let Some(model) = usage["model"].as_str().filter(|m| !m.is_empty()) {
            self.live_model = Some(model.to_string());
        }
        // What Automatic looks at next turn (MSEL-15): the latest call, not the sum.
        if self.input.provider_name == "topics" {
            if let Some(id) = self.topic.as_ref().and_then(|t| t["id"].as_str()) {
                self.ports.record_prompt_size(id, usage["inputTokens"].as_f64().unwrap_or(0.0));
            }
        }
        self.live_calls.push(usage);
        if self.topic.is_none() {
            return;
        }
        // Disjoint shares, one door for the saved row and the wire (migration 070).
        let wire = self.ports.turn_usage_wire(&self.live);
        let calls = std::mem::take(&mut self.live_calls);
        let cost = self.cents(&calls).map_or(Value::Null, |c| json!(c));
        self.live_calls = calls;
        let model = self.live_model.clone().filter(|m| !m.is_empty()).map_or(Value::Null, Value::String);
        // On the row too, for whoever opens the chat later.
        self.ports.update_message(
            &self.input.session_key,
            object([
                ("usagePromptTokens", wire["promptTokens"].clone()),
                ("usageCompletionTokens", wire["completionTokens"].clone()),
                ("cacheReadTokens", wire["cacheReadTokens"].clone()),
                ("cacheCreationTokens", wire["cacheCreationTokens"].clone()),
                ("cacheCreation1hTokens", wire["cacheCreation1hTokens"].clone()),
                ("costCents", cost.clone()),
                ("model", model.clone()),
            ]),
            Some(&self.row_id),
        );
        let mut frame = self.frame("stream:usage", [("calls", self.live["calls"].clone())]);
        js::spread(&mut frame, &wire);
        let figures = object([
            ("timestamp", json!(iso_time(self.ports.now_ms()))),
            ("model", model.clone()),
            ("usagePromptTokens", wire["promptTokens"].clone()),
            ("usageCompletionTokens", wire["completionTokens"].clone()),
            ("cacheReadTokens", wire["cacheReadTokens"].clone()),
            ("cacheCreationTokens", wire["cacheCreationTokens"].clone()),
            ("cacheCreation1hTokens", wire["cacheCreation1hTokens"].clone()),
        ]);
        let quota = self.quota_of(&figures);
        js::spread(&mut frame, &object([("costCents", cost), ("quotaPct", quota), ("model", model)]));
        self.ports.broadcast_all(frame);
    }

    fn context_size(&mut self, tokens: f64, model: Option<String>, window: Option<f64>) {
        // The real size of the context: the prompt of one call.
        let spawned = self.input.spawned_model.clone();
        let update = self.ports.build_context_update(tokens, model.as_deref(), spawned.as_deref(), window);
        let used = update["usage"]["used"].as_f64().unwrap_or(f64::NAN);
        if used != self.last_context_used {
            self.last_context_used = used;
            self.ports.record_session_context(object([
                ("sessionKey", json!(self.input.session_key)),
                ("usedTokens", update["usage"]["used"].clone()),
                ("windowTokens", update["usage"]["size"].clone()),
                ("estimated", update["estimated"].clone()),
                ("model", json!(model.or(spawned))),
            ]));
            let mut frame = self.frame("stream:context", []);
            js::spread(&mut frame, &update);
            self.to_topic(frame);
        }
        // The first call after a boundary is the only honest post-compaction size.
        if !(self.compacted_this_turn || self.inherits_open_compaction) || self.post_compaction_filled {
            return;
        }
        self.post_compaction_filled = true;
        let Some(filled) = self.ports.backfill_post_tokens(&self.input.session_key, tokens) else { return };
        let frame = self.compaction_frame(&filled);
        self.to_topic(frame);
    }

    fn capture_usage(&mut self, message: &Value) {
        let usage = self.ports.capture_provider_usage(message);
        js::spread(&mut self.usage, &usage);
    }

    fn done(&mut self, message: Value) {
        if truthy(&message) {
            // What the stream did not carry joins the content and the timeline.
            let final_text = self
                .ports
                .extract_final_text(&message)
                .or_else(|| self.ports.native_result_text(&self.input.provider_name, &message));
            let extra = self.ports.missing_final_text(&self.content, &self.blocks, final_text.as_deref());
            if !extra.is_empty() {
                self.content.push_str(&extra);
                self.append_text("text", &extra);
                self.content_chunk(&extra);
            }
            self.capture_usage(&message);
        }
        self.ports.clear_runtime_hold(&self.input.provider_name);
        let turn_end = Some(message["turnEnd"].clone()).filter(|v| !v.is_null());
        self.finalize("done", None, turn_end);
    }

    fn error(&mut self, error: &str) {
        let provider = self.input.provider_name.clone();
        // Codex publishes no usage endpoint, only this sentence in the error.
        if provider == "codex" {
            if let Some(mut hold) = self.ports.parse_codex_usage_limit(error) {
                js::spread(&mut hold, &json!({ "window": "usage_limit", "provider": "codex" }));
                self.ports.set_provider_hold(hold);
                self.ports.remember_codex_hold_login();
            }
        }
        if self.ports.provider_hold_key(&provider) == "claude" {
            if let Some(mut hold) = self.ports.parse_claude_usage_limit(error) {
                js::spread(&mut hold, &json!({ "window": "usage_limit" }));
                self.ports.set_provider_hold(hold);
            }
        }
        // A failed billing is that provider's wall.
        if self.ports.is_billing_failed(error) {
            self.ports.hold_for_billing_failure(&provider);
        }
        // A spent plan is not transient: pin the chat to the next provider.
        let mut note = String::new();
        if let Some(topic) = self.topic.clone() {
            let pinned = topic["provider"].as_str().filter(|p| !p.is_empty());
            let explicit = self.input.explicit_provider.as_deref();
            let eligible = !self.input.global_orchestrator
                && !self.input.forced_global_provider
                && (explicit.is_none() || pinned.is_none() || explicit == pinned);
            if eligible {
                if let Some((next, moved)) = self.ports.apply_usage_fallback(error, &provider, &topic) {
                    self.topic = Some(moved.clone());
                    self.ports.save_topic(&moved);
                    note = self.ports.fallback_notice(&provider, &next);
                    self.ports.nudge_resume_soon();
                }
            }
        }
        // In doubt the preamble is sent again.
        if self.input.sent_epoch.is_none() && self.inline_mark_open {
            self.ports.undo_inline_mark();
        }
        self.inline_mark_open = false;
        let message = if note.is_empty() { error.to_string() } else { format!("{error}\n\n{note}") };
        self.finalize("error", Some(message), None);
    }

    fn aborted(&mut self, message: Value) {
        if truthy(&message) {
            if let Some(text) = self.ports.extract_final_text(&message) {
                if js::len(&text) > js::len(&self.content) {
                    self.content = text;
                }
            }
            // A cancelled turn has still been paid for.
            self.capture_usage(&message);
        }
        let turn_end = Some(message["turnEnd"].clone()).filter(|v| !v.is_null());
        self.finalize("aborted", None, turn_end);
    }
}

fn object_with_detail(status: &str, result: &str, ended_at: i64, detail: &Value) -> Value {
    object([("status", json!(status)), ("result", json!(result)), ("endedAt", json!(ended_at)), ("detail", detail.clone())])
}
