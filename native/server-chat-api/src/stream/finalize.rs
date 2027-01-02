//! `server/routes/chat-finalize.ts`: the one place a streamed turn ends.

use topics_server_core::js::iso_time;
use serde_json::{json, Value};

use super::js::{self, object, truthy};
use super::{ChatStream, Deferred, State};
use crate::markers::strip_slow_annotation;

const EMPTY_REPLY: &str = "⚠️ Nessuna risposta: il turno si è chiuso senza produrre niente. Il tuo messaggio è ancora qui: «Riprova» lo rimanda.";
const EMPTY_REPLY_BLOCK: &str = "Nessuna risposta: il turno si è chiuso senza produrre niente.";

impl ChatStream {
    /// `directAnswer`: is the turn the direct answer the resume sweep would resend?
    pub(super) fn direct_answer(&self) -> impl Fn() -> bool {
        let ports = self.ports.clone();
        let session_key = self.input.session_key.clone();
        let row_id = self.row_id.clone();
        let topic_id = self.topic_id().map(str::to_string);
        move || ports.outage_cut_picked_up(&session_key, &row_id, topic_id.as_deref())
    }

    fn row_has_work(&self) -> bool {
        if !self.tracked.is_empty() || !self.blocks.is_empty() {
            return true;
        }
        let mut row = self.ports.read_row_body(&self.row_id).unwrap_or_else(|| json!({ "toolCallsJson": null, "blocksJson": null }));
        row["content"] = json!("");
        self.ports.row_carries_work(&row)
    }

    /// Thinking alone is not an answer: a tool or a block of another kind is.
    fn answered_after_merge(&self) -> bool {
        if !self.tracked.is_empty() || self.blocks.iter().any(|b| b["kind"] != "thinking") {
            return true;
        }
        let mut row = self.ports.read_row_body(&self.row_id).unwrap_or_else(|| json!({ "toolCallsJson": null, "blocksJson": null }));
        row["content"] = json!("");
        row["blocksJson"] = without_thinking_blocks(&row["blocksJson"]);
        self.ports.row_carries_work(&row)
    }

    fn announce_error(&self, error: &str) {
        if self.topic.is_some() {
            let frame = self.frame("stream:error", [("error", json!(error))]);
            self.ports.broadcast_all(frame);
        }
    }

    /// `reason`: done, error or aborted. Idempotent once the turn is closed.
    pub(crate) fn finalize(&mut self, reason: &str, error_message: Option<String>, turn_end: Option<Value>) {
        if self.state == State::Finalized {
            return;
        }
        let ports = self.ports.clone();
        let session_key = self.input.session_key.clone();
        let error_message = error_message.filter(|m| !m.is_empty() || reason == "error");
        self.clear_all_timers();
        // The provider succeeded after the soft timeout: show the real content.
        if self.state == State::SoftTimedOut {
            let stripped = strip_slow_annotation(&self.content).to_string();
            let changed = stripped != self.content;
            self.content = stripped;
            if changed && self.topic.is_some() {
                let frame = self.frame("stream:resumed", [("messageId", json!(self.row_id))]);
                ports.broadcast_all(frame);
            }
            ports.log_stream("recovered", self.recovered_entry(json!({ "finalizeReason": reason })));
        }
        self.state = State::Finalized;
        // The notice this turn leaves in the chat, if it died.
        let mut turn_error: Option<String> = None;

        let end_info = turn_end.clone().unwrap_or_else(|| match reason {
            "error" => ports.classify_turn_error(error_message.as_deref().unwrap_or("")),
            "aborted" => json!({ "end": "cancelled" }),
            _ => json!({ "end": "end_turn" }),
        });
        let end = end_info["end"].as_str().unwrap_or_default().to_string();
        let cause = end_info["cause"].as_str().map(str::to_string);
        let wanted_by_machine = reason == "aborted" && ports.is_machine_stop(cause.as_deref());

        let error_text = error_message.clone().filter(|m| reason == "error" && !m.is_empty());
        if let Some(message) = &error_text {
            let fallback_line = ports.trailing_fallback_notice(message);
            let direct = self.direct_answer();
            let resumes = !ports.outage_cut_not_resent(cause.as_deref(), &self.blocks, &direct);
            let verdict = ports.cancelled_notice(&end_info, true, resumes).filter(|v| !v.is_empty());
            let shown = match verdict {
                Some(verdict) => match fallback_line.filter(|l| !l.is_empty() && !verdict.contains(l.as_str())) {
                    Some(line) => format!("{verdict}\n\n{line}"),
                    None => verdict,
                },
                None => ports.readable_error(message),
            };
            self.blocks.push(json!({ "kind": "error", "text": js::without_warning_sign(&shown) }));
            self.announce_error(&shown);
            turn_error = Some(shown);
        }

        // A plan the model proposed and could not hand over: the app asks.
        let pending_plan = ports.find_plan_awaiting_approval(&self.blocks);
        let autonomy = self.topic.as_ref().and_then(|t| ports.effective_policy(t).or(t["autonomyLevel"].as_str()));
        let mode = ports.permission_mode(autonomy);
        let asking_plan = ports.should_ask_plan_approval(reason, &mode, pending_plan.as_ref());
        let plan_id = pending_plan.as_ref().filter(|_| asking_plan).and_then(|p| p["toolCallId"].as_str()).map(str::to_string);
        if let (Some(plan), Some(id)) = (pending_plan.as_ref().filter(|_| asking_plan), &plan_id) {
            let schema = ports.plan_approval_schema();
            let patch = json!({ "status": "waiting_for_input", "userInputSchema": schema });
            ports.update_tool_fields(&session_key, id, patch.clone(), &self.row_id);
            self.update_block_tool(id, patch);
            let frame = self.frame("stream:tool_user_input_required", [("toolCallId", json!(id)), ("schema", schema)]);
            ports.broadcast_all(frame);
            ports.plan_approval_opened(&session_key, id, plan["text"].as_str().unwrap_or_default());
        }

        // Tools started and never answered: a cut turn leaves no successful ones.
        let outcome = ports.tool_outcome_at_turn_end(reason, turn_end.as_ref(), error_message.as_deref());
        let failed = outcome["status"] == "error";
        let tool_error = outcome["error"].as_str().map(str::to_string);
        let ended_at = ports.now_ms();
        // Nothing here shrinks `tracked`: the list is the turn's to the end.
        for id in self.tracked.clone() {
            if plan_id.as_deref() == Some(id.as_str()) {
                continue;
            }
            let status = if failed { "error" } else { "success" };
            let error = tool_error.as_deref().filter(|_| failed);
            let error_value = error.map_or(Value::Null, |e| json!(e));
            ports.update_tool_result(&session_key, &id, "", error, ended_at, &self.row_id);
            let mut patch = json!({ "status": status, "endedAt": ended_at });
            if failed {
                patch["error"] = error_value.clone();
            }
            self.update_block_tool(&id, patch);
            let frame = self.frame(
                "stream:tool_result",
                [
                    ("toolCallId", json!(id)),
                    ("status", json!(status)),
                    ("result", if failed { json!("") } else { Value::Null }),
                    ("error", error_value.clone()),
                    ("endedAt", json!(ended_at)),
                ],
            );
            self.turn_frame(frame);
            self.tool_result_sse(object([("id", json!(id)), ("status", json!(status)), ("error", error_value), ("endedAt", json!(ended_at))]));
        }

        ports.human_wait_close_all(ports.now_ms());
        // Re-adoption: what the replay did not re-emit comes back.
        if let (true, Some(snapshot)) = (self.input.is_reattach, self.snapshot.clone()) {
            let current = object([
                ("content", json!(self.content)),
                ("thinking", if self.thinking.is_empty() { Value::Null } else { json!(self.thinking) }),
                ("trackedTools", json!(self.tracked.len())),
                ("blocks", Value::Array(self.blocks.clone())),
            ]);
            let merged = ports.merge_reattached_row(&snapshot, current);
            self.content = merged["content"].as_str().unwrap_or_default().to_string();
            if let Some(thinking) = merged["thinking"].as_str() {
                self.thinking = thinking.to_string();
            }
            if let Some(blocks) = merged["blocks"].as_array() {
                self.blocks = blocks.clone();
            }
            if let Some(tool_calls) = merged.get("toolCallsJson") {
                ports.set_row_tool_calls(&self.row_id, tool_calls.clone());
            }
        }

        // Only an otherwise empty row takes the notice in its text.
        if let Some(message) = &error_text {
            if js::trim(&self.content).is_empty() {
                self.content = format!("⚠️ {}", ports.readable_error(message));
            }
        }

        // A compaction or a command answer is not a missing reply.
        let only_compaction = self.compacted_this_turn || self.answered_as_command;
        let direct = self.direct_answer();
        let resumes = ports.resumes_by_itself(cause.as_deref(), &self.blocks, &direct);
        let cut_notice = if reason == "done" && matches!(end.as_str(), "max_tokens" | "refusal" | "error") {
            let produced = !js::trim(&self.content).is_empty() || self.row_has_work();
            ports.cancelled_notice(&end_info, produced, resumes).filter(|n| !n.is_empty())
        } else {
            None
        };
        // On a sub-agent's results reading them may be all there is to do.
        let empty_response = reason == "done"
            && cut_notice.is_none()
            && js::trim(&self.content).is_empty()
            && !(if truthy(&self.input.body["subagentResults"]) { self.row_has_work() } else { self.answered_after_merge() })
            && !asking_plan
            && !only_compaction
            && !(self.input.is_reattach && !self.reused_row);
        // Deposited before the SSE closes, and after the merge: an empty response is not a finished turn.
        let mut deposit = if empty_response && !self.input.is_woken {
            json!({ "end": "error", "cause": "provider-error", "detail": "empty response: no text and no tool call" })
        } else {
            end_info.clone()
        };
        js::spread(&mut deposit, &object([("turnId", self.turn_id.clone().map_or(Value::Null, Value::String))]));
        ports.record_turn_end(&session_key, deposit);
        if empty_response {
            self.content = EMPTY_REPLY.to_string();
            self.blocks.push(json!({ "kind": "error", "text": EMPTY_REPLY_BLOCK }));
            turn_error = Some(EMPTY_REPLY.to_string());
            self.announce_error(EMPTY_REPLY);
        }
        if let Some(notice) = cut_notice {
            // The cause travels with the notice, or the banner does not show it.
            let cut_cause = match end.as_str() {
                "refusal" => Some("refusal".to_string()),
                "error" => cause.clone(),
                _ => None,
            };
            self.push_notice(&notice, cut_cause);
            self.announce_error(&notice);
            turn_error = Some(notice);
        }
        // A turn cancelled by someone other than the person must say so.
        if reason == "aborted" {
            let produced = !js::trim(&self.content).is_empty() || self.blocks.iter().any(|b| b["kind"] == "tool");
            let notice = if wanted_by_machine { None } else { ports.cancelled_notice(&end_info, produced, resumes).filter(|n| !n.is_empty()) };
            if let Some(notice) = notice {
                let cause = cause.clone().filter(|_| end == "error");
                self.push_notice(&notice, cause);
                self.announce_error(&notice);
                turn_error = Some(notice);
            }
        }

        let latency_ms = (ports.now_ms() - self.turn_start_ms - ports.human_wait_total_ms()).max(0);
        let usage = self.usage.clone();
        let end_reason = if end == "error" { "error" } else if reason == "aborted" { "stopped" } else { reason };
        let mut patch = object([
            ("content", json!(self.content)),
            ("thinking", if self.thinking.is_empty() { Value::Null } else { json!(self.thinking) }),
            ("blocks", if self.blocks.is_empty() { Value::Null } else { Value::Array(self.blocks.clone()) }),
            ("clearsPartial", json!(true)),
            ("endReason", json!(end_reason)),
            ("latencyMs", json!(latency_ms)),
            ("usagePromptTokens", usage["usagePromptTokens"].clone()),
            ("usageCompletionTokens", usage["usageCompletionTokens"].clone()),
            ("costCents", usage["costCents"].clone()),
            ("model", usage["usageModel"].clone()),
        ]);
        let cache = |key: &str| usage[key].clone();
        js::spread(
            &mut patch,
            &object([("cacheReadTokens", cache("cacheReadTokens")), ("cacheCreationTokens", cache("cacheCreationTokens")), ("cacheCreation1hTokens", cache("cacheCreation1hTokens"))]),
        );
        let finalized = ports.update_message(&session_key, patch, Some(&self.row_id));
        // The row is whole: nothing may still owe it a write.
        ports.dispose_body();
        ports.release_body_flush(&session_key);
        // A turn that produced nothing leaves nothing (stop, compaction, silent wake).
        let discardable = reason == "aborted"
            || (reason == "done" && (self.compacted_this_turn || self.answered_as_command || self.input.is_woken || (self.input.is_reattach && !self.reused_row)));
        let discarded = if discardable { ports.discard_if_empty_turn(&session_key, finalized.clone()) } else { None };
        // Cancels every tool still awaiting a person, except the plan just asked.
        let keep: Vec<String> = plan_id.clone().into_iter().collect();
        let interrupted = self.end_stream_and_announce(&keep);
        ports.provider_unregister_handler(&session_key);

        if let Some(topic) = self.topic.clone() {
            let topic_id = topic["id"].as_str().unwrap_or_default();
            if !self.input.global_orchestrator && js::mentions_sub_agent(&self.content) {
                ports.watch_subagents(topic_id, &session_key);
            }
            if discarded.is_none() && finalized.is_some() {
                ports.broadcast_all(json!({
                    "type": "message:new", "topicId": topic["id"], "sessionKey": session_key, "role": "assistant",
                    "messageId": self.row_id, "content": self.content, "preview": js::head(&self.content, 100),
                }));
            }
            let own_wake = own_wake_ids(&self.input.body["processExit"]);
            // What the chat waits on as the turn ends, read before the frame.
            let work = ports.background_for_attention(&session_key, own_wake.as_deref());
            let completed = end == "end_turn" && discarded.is_none();
            let mut figures = usage.clone();
            figures["model"] = usage["usageModel"].clone();
            figures["timestamp"] = json!(iso_time(self.row_born_ms));
            let quota = self.quota_of(&figures);
            let mut end_frame = self.frame(
                "stream:end",
                [
                    ("messageId", json!(self.row_id)),
                    ("discardedMessageId", discarded.clone().map_or(Value::Null, Value::String)),
                    ("latencyMs", json!(latency_ms)),
                    ("usagePromptTokens", usage["usagePromptTokens"].clone()),
                    ("usageCompletionTokens", usage["usageCompletionTokens"].clone()),
                    ("costCents", usage["costCents"].clone()),
                    ("quotaPct", quota),
                    ("model", if truthy(&usage["usageModel"]) { usage["usageModel"].clone() } else { Value::Null }),
                ],
            );
            js::spread(
                &mut end_frame,
                &object([
                    ("cacheReadTokens", cache("cacheReadTokens")),
                    ("cacheCreationTokens", cache("cacheCreationTokens")),
                    ("cacheCreation1hTokens", cache("cacheCreation1hTokens")),
                    ("stopReason", if ports.is_acp_stop_reason(&end) { json!(end) } else { Value::Null }),
                    ("stopCause", cause.clone().filter(|c| !c.is_empty() && !wanted_by_machine).map_or(Value::Null, Value::String)),
                    ("completed", json!(completed)),
                    ("dispatched", if self.input.dispatched { json!(true) } else { Value::Null }),
                    ("reason", if turn_error.is_some() { json!("error") } else { Value::Null }),
                    ("error", turn_error.clone().map_or(Value::Null, Value::String)),
                    ("background", work.as_ref().map_or(Value::Null, |w| json!({ "count": w["count"], "kinds": w["kinds"] }))),
                ]),
            );
            ports.broadcast_all(end_frame.clone());
            let mut attention = end_frame;
            attention["dispatched"] = json!(self.input.board_agent_turn);
            let extra = object([("background", work.map_or(Value::Null, |w| w["tasks"].clone())), ("preview", json!(self.content))]);
            ports.end_turn_attention(&topic, attention, extra);
            ports.finalize_turn_activity(&topic, Some(discarded.is_none() && finalized.is_some()));

            // The turn is over, the objective may not be: decided one tick later.
            let mut goal_turn = object([
                ("sessionKey", json!(session_key)),
                ("topicId", topic["id"].clone()),
                ("dispatched", json!(self.input.dispatched)),
                ("end", end_info["end"].clone()),
                ("cause", end_info["cause"].clone()),
                ("discarded", json!(discarded.is_some())),
                ("pendingAsk", json!(asking_plan || !interrupted.is_empty() || ports.session_has_open_question(&session_key))),
            ]);
            js::spread(&mut goal_turn, &ports.background_of_turn(&session_key, own_wake.as_deref()));
            js::spread(
                &mut goal_turn,
                &object([
                    ("fromHuman", json!(self.input.sent_by_person)),
                    ("woken", json!(self.input.is_woken || truthy(&self.input.body["processExit"]) || truthy(&self.input.body["subagentResults"]))),
                    ("usedTools", json!(self.tools_started > 0)),
                    ("lastAssistantText", json!(self.content)),
                ]),
            );
            self.defer(0, Deferred::AfterTurn { goal_turn, turn_error: turn_error.is_some() });
        }

        // One row per stream end, so timeouts and aborts leave a trail.
        let log = object([
            ("sessionKey", json!(session_key)),
            ("topicId", self.topic_id_value()),
            ("durationMs", json!(latency_ms)),
            ("toolCallCount", json!(self.tracked.len())),
            ("promptTokens", usage["usagePromptTokens"].clone()),
            ("completionTokens", usage["usageCompletionTokens"].clone()),
            ("costCents", usage["costCents"].clone()),
        ]);
        match reason {
            "done" => ports.log_stream("complete", log),
            "aborted" => {
                let mut log = log;
                log["title"] = json!(ports.abort_log_title(&end_info));
                ports.log_stream("aborted", log);
            }
            _ => {
                let mut log = log;
                if let Some(message) = &error_message {
                    log["errorMessage"] = json!(message);
                }
                ports.log_stream("error", log);
            }
        }

        // Media of this turn: only what it named in one of its calls.
        let tools: Vec<Value> = self
            .blocks
            .iter()
            .filter(|b| b["kind"] == "tool")
            .map(|b| object([("name", b["toolCall"]["name"].clone()), ("args", b["toolCall"]["args"].clone()), ("result", b["toolCall"]["result"].clone())]))
            .collect();
        let media = object([
            ("sessionKey", json!(session_key)),
            ("topicId", self.topic_id_value()),
            ("requestStartMs", json!(self.request_start_ms)),
            ("toolsOfTurn", Value::Array(tools)),
            ("rowId", json!(self.row_id)),
        ]);
        self.defer(1000, Deferred::AttachMedia(media));
        if let Some(topic) = self.topic.clone() {
            if !truthy(&topic["projectPath"]) && !self.input.global_orchestrator {
                self.defer(500, Deferred::AutoBind(topic));
            }
        }

        // An end_turn that left an error verdict failed all the same.
        let written = if turn_error.is_some() && end == "end_turn" { json!({ "end": "error" }) } else { end_info };
        self.write_turn_end(Some(&written));
        self.sse("[DONE]".into());
        self.close_client();

        // The "after" snapshot of the automatic checkpoint, on every kind of end.
        if self.checkpoint_mark.is_some() && ports.checkpoints_enabled() {
            if let Some(mark) = self.checkpoint_mark.take() {
                ports.capture_turn_checkpoint(mark["projectPath"].as_str().unwrap_or_default(), &session_key, mark["label"].as_str().unwrap_or_default());
            }
        }
    }

    /// A verdict in the blocks, and in the text only when there is none.
    fn push_notice(&mut self, notice: &str, cause: Option<String>) {
        let mut block = json!({ "kind": "error", "text": js::without_warning_sign(notice) });
        if let Some(cause) = cause.filter(|c| !c.is_empty()) {
            block["cause"] = json!(cause);
            block["at"] = json!(topics_server_core::js::iso_time(self.ports.now_ms()));
        }
        self.blocks.push(block);
        if js::trim(&self.content).is_empty() {
            self.content = notice.to_string();
        }
    }
}

/// The processes whose wake opened this turn, comma separated, as
/// `command_wake_state` takes them.
fn own_wake_ids(process_exit: &Value) -> Option<String> {
    let first = process_exit["processId"].as_str()?;
    let also = process_exit["also"].as_array().into_iter().flatten().filter_map(|o| o["processId"].as_str());
    Some(std::iter::once(first).chain(also).collect::<Vec<_>>().join(","))
}

/// The persisted blocks minus the thinking ones; unreadable JSON is left as it is.
fn without_thinking_blocks(stored: &Value) -> Value {
    let Some(Ok(Value::Array(blocks))) = stored.as_str().map(serde_json::from_str::<Value>) else {
        return stored.clone();
    };
    let kept: Vec<Value> = blocks.into_iter().filter(|b| b["kind"] != "thinking").collect();
    Value::String(Value::Array(kept).to_string())
}
