//! Runs one scenario of `stream.parity.test.ts` on the Rust engine with fake
//! ports: the scenario comes on stdin, the trace of the port calls goes out.
//! The fakes are the ones of the test, rule for rule.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::{json, Value};
use topics_server_chat_api::api::{ChatStream, ProviderEvent, TurnInput, Windows};
use topics_server_chat_api::ports::{StreamPorts, TurnBody};

const START: i64 = 1_800_000_000_000;

#[derive(Default)]
struct World {
    now: i64,
    log: Vec<Value>,
    sse: Vec<String>,
    unattended: bool,
    panels: HashSet<String>,
    waiting: HashMap<String, i64>,
    waited: i64,
    /// Content and thinking of the last body the engine asked to write.
    saved: Option<(String, String)>,
}

struct Fake {
    cfg: Value,
    world: Mutex<World>,
}

fn some(v: &Value) -> Option<Value> {
    (!v.is_null()).then(|| v.clone())
}

fn obj(pairs: &[(&str, Value)]) -> Value {
    Value::Object(pairs.iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k.to_string(), v.clone())).collect())
}

fn truthy(v: &Value) -> bool {
    !(v.is_null() || v == &json!(false) || v == &json!("") || v == &json!(0))
}

impl Fake {
    fn world(&self) -> MutexGuard<'_, World> {
        self.world.lock().unwrap_or_else(|p| p.into_inner())
    }
    fn say(&self, call: &str, args: Value) {
        self.world().log.push(json!({ "c": call, "a": args }));
    }
    fn flag(&self, key: &str) -> bool {
        truthy(&self.cfg[key])
    }
}

impl StreamPorts for Fake {
    /// The scenario's share, for the figures that name a priced turn.
    fn quota_pct(&self, figures: &Value, provider: Option<&str>) -> Option<f64> {
        let pct = self.cfg["quotaPct"].as_f64()?;
        self.say("quota", json!([figures, provider]));
        Some(pct)
    }
    fn now_ms(&self) -> i64 {
        self.world().now
    }
    fn server_cwd(&self) -> String {
        text(&self.cfg["cwd"])
    }
    fn broadcast_all(&self, frame: Value) {
        self.say("all", json!([frame]));
    }
    fn broadcast_topic(&self, topic_id: &str, frame: Value) {
        self.say("topic", json!([topic_id, frame]));
    }
    fn sse(&self, data: &str) {
        self.world().sse.push(data.to_string());
    }
    fn stop_ping(&self) {
        self.say("stopPing", json!([]));
    }
    fn close_client(&self) {
        self.world().sse.push("<closed>".into());
    }
    fn is_streaming(&self, _: &str) -> bool {
        false
    }
    fn start_stream(&self, sk: &str, message: &str, survives: bool, broker: bool) {
        self.say("startStream", json!([sk, message, survives, broker]));
    }
    fn end_stream(&self, sk: &str, row: &str, keep: &[String]) -> Vec<Value> {
        self.say("endStream", json!([sk, row, keep]));
        self.cfg["interrupted"].as_array().cloned().unwrap_or_default()
    }
    fn update_stream_content(&self, sk: &str, content: &str, thinking: &str) {
        self.say("streamContent", json!([sk, content, thinking]));
    }
    fn update_stream_activity(&self, sk: &str) {
        self.say("streamActivity", json!([sk]));
    }
    fn set_stream_slow(&self, _: &str, slow: bool) {
        self.say("slow", json!([slow]));
    }
    fn set_stream_retry(&self, _: &str, retry: Option<Value>) {
        self.say("retry", json!([retry]));
    }
    fn set_stream_unattended(&self, _: &str) {
        self.world().unattended = true;
        self.say("unattended", json!([]));
    }
    fn stream_unattended(&self, _: &str) -> bool {
        self.world().unattended
    }
    fn keep_stream_panel(&self, _: &str, id: &str) {
        self.world().panels.insert(id.into());
    }
    fn take_stream_panel(&self, _: &str, id: &str) -> bool {
        self.world().panels.remove(id)
    }
    fn remember_live_tool_tail(&self, _: &str, id: &str, partial: &str) {
        self.say("rememberTail", json!([id, partial]));
    }
    fn forget_live_tool_tail(&self, _: &str, id: &str) {
        self.say("forgetTail", json!([id]));
    }
    fn close_kept_partials(&self, sk: &str) {
        self.say("closeKept", json!([sk]));
    }
    fn open_partial_row(&self, sk: &str, kind: &str) -> Value {
        self.say("openRow", json!([sk, kind]));
        let born = self.now_ms() - 5000;
        obj(&[("id", json!("row-1")), ("parentId", json!("user-1")), ("timestamp", json!(born)), ("reusedBody", self.cfg["reusedBody"].clone())])
    }
    fn read_row_body(&self, _: &str) -> Option<Value> {
        some(&self.cfg["row"])
    }
    fn last_message_id(&self, _: &str) -> Option<String> {
        Some(self.cfg["lastRowId"].as_str().unwrap_or("row-1").into())
    }
    fn update_message(&self, sk: &str, patch: Value, row: Option<&str>) -> Option<Value> {
        self.say("updateMessage", json!([sk, patch, row]));
        (!self.flag("rowGone")).then(|| json!({ "id": "row-1" }))
    }
    fn close_row_as_error(&self, row: &str) {
        self.say("closeRowAsError", json!([row]));
    }
    fn set_row_tool_calls(&self, row: &str, calls: Value) {
        self.say("setRowToolCalls", json!([row, calls]));
    }
    fn add_tool_call(&self, sk: &str, call: Value, row: &str) {
        self.say("addToolCall", json!([sk, call, row]));
    }
    fn update_tool_result(&self, sk: &str, id: &str, result: &str, error: Option<&str>, ended: i64, row: &str) {
        self.say("toolResult", json!([sk, id, result, error, ended, row]));
    }
    fn update_tool_fields(&self, sk: &str, id: &str, patch: Value, row: &str) {
        self.say("toolFields", json!([sk, id, patch, row]));
    }
    fn discard_if_empty_turn(&self, sk: &str, message: Option<Value>) -> Option<String> {
        self.say("discard", json!([sk, message]));
        self.flag("discard").then(|| "row-1".into())
    }
    fn append_assistant_message(&self, sk: &str, content: &str) -> Value {
        self.say("appendAssistant", json!([sk, content]));
        json!({ "id": "note-1", "timestamp": "2026-01-02T03:04:05.000Z" })
    }
    fn persist_body(&self, body: TurnBody<'_>, with_text: bool, bytes: usize, force: bool) {
        if with_text {
            self.world().saved = Some((body.content.to_string(), body.thinking.to_string()));
        }
        self.say("persist", json!([with_text, bytes, force]));
    }
    fn dispose_body(&self) {
        self.say("disposeBody", json!([]));
    }
    fn register_body_flush(&self, sk: &str) {
        self.say("registerFlush", json!([sk]));
    }
    fn release_body_flush(&self, _: &str) {
        self.say("releaseFlush", json!([]));
    }
    fn stop_turn_body(&self, row: &str) {
        self.say("stopTurnBody", json!([row]));
    }
    fn late_answer_open(&self) -> bool {
        false
    }
    fn open_compaction(&self, _: &str) -> bool {
        self.flag("openCompaction")
    }
    fn insert_compaction(&self, sk: &str, topic: Option<&str>, after: Option<&str>, marker: Value) -> Option<Value> {
        self.say("insertCompaction", json!([sk, topic, after, marker]));
        Some(json!({ "id": "mark-1", "afterMessageId": after, "trigger": marker["trigger"], "preTokens": marker["preTokens"], "createdAt": 1 }))
    }
    fn backfill_post_tokens(&self, sk: &str, tokens: f64) -> Option<Value> {
        self.say("backfill", json!([sk, tokens]));
        self.flag("backfill").then(|| json!({ "id": "mark-1", "afterMessageId": null, "trigger": "manual", "preTokens": 500, "postTokens": tokens, "createdAt": 1 }))
    }
    fn record_session_context(&self, row: Value) {
        self.say("sessionContext", json!([row]));
    }
    fn finalize_turn_activity(&self, topic: &Value, visible: Option<bool>) {
        self.say("turnActivity", json!([topic["id"], visible]));
    }
    fn save_topic(&self, topic: &Value) {
        self.say("saveTopic", json!([topic]));
    }
    fn update_unread(&self, topic_id: &str) {
        self.say("unread", json!([topic_id]));
    }
    fn watch_subagents(&self, topic_id: &str, sk: &str) {
        self.say("watchSubagents", json!([topic_id, sk]));
    }
    fn detect_localhost(&self, window: &str, topic: Option<&Value>) {
        self.say("localhost", json!([window, topic.map(|t| &t["id"])]));
    }
    fn auto_bind_project(&self, topic: &Value) {
        self.say("autoBind", json!([topic["id"]]));
    }
    fn resolve_topic_cwd(&self, _: &Value) -> Option<String> {
        None
    }
    fn board_owns_session(&self, _: &str) -> bool {
        false
    }
    fn attach_media(&self, request: Value) {
        self.say("attachMedia", json!([request]));
    }
    fn get_active_goal(&self, _: &str) -> Option<Value> {
        self.flag("goal").then(|| json!({ "id": "goal-1" }))
    }
    fn replace_goal_steps(&self, goal: &str, steps: Value) {
        self.say("replaceSteps", json!([goal, steps]));
    }
    fn session_has_open_question(&self, _: &str) -> bool {
        self.flag("openQuestion")
    }
    fn chat_is_open(&self, _: Option<&str>) -> bool {
        self.flag("chatOpen")
    }
    fn start_turn_attention(&self, topic: Option<&Value>, board: bool) {
        self.say("startAttention", json!([topic.map(|t| &t["id"]), board]));
    }
    fn end_turn_attention(&self, topic: &Value, frame: Value, extra: Value) {
        let extra = if extra.is_null() { json!({}) } else { extra };
        self.say("endAttention", json!([topic["id"], frame, extra]));
    }
    fn background_for_attention(&self, _: &str, _: Option<&str>) -> Option<Value> {
        some(&self.cfg["background"])
    }
    fn plan_approval_opened(&self, sk: &str, id: &str, text: &str) {
        self.say("planOpened", json!([sk, id, text]));
    }
    fn log_stream(&self, kind: &str, entry: Value) {
        self.say("log", json!([kind, entry]));
    }
    fn classify_shell(&self, _: Option<&Value>, _: &str, _: bool) -> Option<Value> {
        some(&self.cfg["shell"])
    }
    fn register_shell(&self, shell: Value) {
        self.say("registerShell", json!([shell]));
    }
    fn note_shell_output(&self, sk: &str, id: &str, output: Value) {
        self.say("shellOutput", json!([sk, id, output]));
    }
    fn close_shell(&self, sk: &str, id: &str) {
        self.say("closeShell", json!([sk, id]));
    }
    fn session_cli_pid(&self, _: &str) -> Option<i64> {
        Some(42)
    }
    fn provider_has_capability(&self, _: &str) -> bool {
        self.flag("toolPhases")
    }
    fn provider_process_alive(&self, _: &str) -> bool {
        self.flag("alive")
    }
    fn provider_resync(&self, sk: &str) {
        self.say("resync", json!([sk]));
    }
    fn provider_unregister_handler(&self, sk: &str) {
        self.say("unregister", json!([sk]));
    }
    fn provider_abort(&self, sk: &str, reason: &str) {
        self.say("abort", json!([sk, reason]));
    }
    fn provider_survives_restart(&self) -> bool {
        true
    }
    fn turn_survives_restart(&self, reattaches: bool, card: bool) -> bool {
        reattaches || card
    }
    fn runs_browser_tools_itself(&self, provider: &str) -> bool {
        provider == "topics"
    }
    fn is_passthrough_provider(&self, provider: &str) -> bool {
        provider == "anthropic"
    }
    fn is_control_tool(&self, name: &str) -> bool {
        name == "switch_topic"
    }
    fn dispatch_browser_tool(&self, _: &str, name: &str, args: &Value, topic: &Value) {
        self.say("dispatchBrowser", json!([name, args, topic["id"]]));
    }
    fn dispatch_control_tool(&self, _: &str, name: &str, args: &Value, topic: &Value) {
        self.say("dispatchControl", json!([name, args, topic["id"]]));
    }
    fn browser_context_id(&self, topic: &Value) -> String {
        format!("ctx-{}", topic["id"].as_str().unwrap_or_default())
    }
    fn mark_browser_navigated(&self, topic_id: &str) {
        self.say("navigated", json!([topic_id]));
    }
    fn clear_runtime_hold(&self, provider: &str) {
        self.say("clearHold", json!([provider]));
    }
    fn parse_codex_usage_limit(&self, error: &str) -> Option<Value> {
        error.contains("codex-limit").then(|| json!({ "untilMs": 5 }))
    }
    fn parse_claude_usage_limit(&self, error: &str) -> Option<Value> {
        error.contains("claude-limit").then(|| json!({ "untilMs": 9 }))
    }
    fn set_provider_hold(&self, hold: Value) {
        self.say("setHold", json!([hold]));
    }
    fn remember_codex_hold_login(&self) {
        self.say("rememberCodex", json!([]));
    }
    fn hold_label(&self, _: &Value) -> String {
        "label".into()
    }
    fn provider_hold_key(&self, provider: &str) -> String {
        if provider.starts_with("claude") { "claude".into() } else { provider.into() }
    }
    fn is_billing_failed(&self, error: &str) -> bool {
        error.contains("402")
    }
    fn hold_for_billing_failure(&self, provider: &str) -> Value {
        self.say("holdBilling", json!([provider]));
        json!({ "untilMs": 7 })
    }
    fn apply_usage_fallback(&self, error: &str, current: &str, topic: &Value) -> Option<(String, Value)> {
        if !error.contains("spent") {
            return None;
        }
        self.say("fallback", json!([error, current]));
        let mut moved = topic.clone();
        moved["provider"] = json!("other");
        Some(("other".into(), moved))
    }
    fn fallback_notice(&self, from: &str, to: &str) -> String {
        format!("moved {from} {to}")
    }
    fn trailing_fallback_notice(&self, error: &str) -> Option<String> {
        error.find("NOTE:").map(|at| error[at..].to_string())
    }
    fn nudge_resume_soon(&self) {
        self.say("nudgeResume", json!([]));
    }
    fn cancelled(&self, cause: &str, detail: Option<&str>) -> Value {
        obj(&[("end", json!("cancelled")), ("cause", json!(cause)), ("detail", json!(detail))])
    }
    fn record_turn_start(&self, sk: &str, turn: &str, by_person: bool, key: &Value) {
        self.say("turnStart", json!([sk, turn, { "byPerson": by_person, "key": key }]));
    }
    fn record_turn_end(&self, sk: &str, info: Value) {
        self.say("turnEnd", json!([sk, info]));
    }
    fn read_turn_end(&self, _: &str) -> Option<Value> {
        some(&self.cfg["deposited"]).map(|info| json!({ "info": info, "atMs": START }))
    }
    fn classify_turn_error(&self, message: &str) -> Value {
        json!({ "end": "error", "cause": if message.contains("429") { "rate-limit" } else { "provider-error" } })
    }
    fn is_machine_stop(&self, cause: Option<&str>) -> bool {
        cause == Some("land")
    }
    fn is_acp_stop_reason(&self, end: &str) -> bool {
        ["end_turn", "max_tokens", "refusal", "cancelled"].contains(&end)
    }
    fn append_interrupted_verdict(&self, blocks: &[Value], text: &str, cause: &str) -> Value {
        let mut out = blocks.to_vec();
        out.push(json!({ "kind": "error", "text": text, "cause": cause }));
        Value::Array(out)
    }
    fn cancelled_notice(&self, info: &Value, produced: bool, resumes: bool) -> Option<String> {
        let end = info["end"].as_str().unwrap_or_default();
        let cause = info["cause"].as_str().unwrap_or("-");
        if end == "cancelled" && cause == "-" {
            return None;
        }
        Some(format!("⚠️ notice end={end} cause={cause} produced={produced} resumes={resumes}"))
    }
    fn outage_cut_picked_up(&self, _: &str, _: &str, _: Option<&str>) -> bool {
        true
    }
    fn outage_cut_not_resent(&self, cause: Option<&str>, _: &[Value], direct: &dyn Fn() -> bool) -> bool {
        cause == Some("outage") && !direct()
    }
    fn resumes_by_itself(&self, cause: Option<&str>, _: &[Value], _: &dyn Fn() -> bool) -> bool {
        cause == Some("server-shutdown")
    }
    fn abort_log_title(&self, info: &Value) -> String {
        format!("aborted by {}", info["cause"].as_str().unwrap_or("-"))
    }
    fn readable_error(&self, error: &str) -> String {
        format!("readable: {error}")
    }
    fn row_carries_work(&self, row: &Value) -> bool {
        truthy(&row["toolCallsJson"]) || truthy(&row["blocksJson"])
    }
    fn send_failure_notice(&self, row: Option<&Value>, error: &str) -> Option<String> {
        (!row.is_some_and(|r| self.row_carries_work(r))).then(|| format!("⚠️ failed: {error}"))
    }
    fn short_error_detail(&self, error: &str) -> String {
        error.into()
    }
    fn find_plan_awaiting_approval(&self, blocks: &[Value]) -> Option<Value> {
        blocks.iter().find(|b| b["toolCall"]["name"] == "ExitPlanMode").map(|b| json!({ "toolCallId": b["toolCall"]["id"], "text": "the plan" }))
    }
    fn permission_mode(&self, autonomy: Option<&str>) -> Value {
        json!(if autonomy == Some("ask") { "plan" } else { "default" })
    }
    fn should_ask_plan_approval(&self, reason: &str, mode: &Value, plan: Option<&Value>) -> bool {
        reason == "done" && mode == "plan" && plan.is_some()
    }
    fn plan_approval_schema(&self) -> Value {
        json!({ "kind": "plan" })
    }
    fn tool_outcome_at_turn_end(&self, reason: &str, _: Option<&Value>, _: Option<&str>) -> Value {
        if reason == "done" { json!({ "status": "success" }) } else { json!({ "status": "error", "error": format!("{reason} cut") }) }
    }
    fn merge_reattached_row(&self, snapshot: &Value, current: Value) -> Value {
        let content = if truthy(&current["content"]) { current["content"].clone() } else { snapshot["content"].clone() };
        obj(&[("content", content), ("thinking", current["thinking"].clone()), ("blocks", current["blocks"].clone()), ("toolCallsJson", snapshot["toolCallsJson"].clone())])
    }
    fn replayed_view(&self, _: Option<&Value>, blocks: &[Value]) -> Value {
        json!(blocks)
    }
    fn derive_tool_detail(&self, name: &str, _: Option<&Value>, result: Option<&str>, failed: Option<bool>) -> Value {
        obj(&[("type", json!("unknown")), ("name", json!(name)), ("result", json!(result)), ("failed", json!(failed))])
    }
    fn failed_tool_text(&self, result: &str, name: Option<&str>) -> String {
        if result.is_empty() { format!("failed {}", name.unwrap_or("?")) } else { result.into() }
    }
    fn tools_suspend_soft_timer(&self, announced: usize, executing: usize, signals: bool) -> bool {
        if signals { executing > 0 } else { announced > 0 }
    }
    fn is_awaiting_human(&self, status: Option<&str>) -> bool {
        status == Some("waiting_for_input")
    }
    fn woken_banner(&self, source: &Value) -> Vec<Value> {
        vec![obj(&[("kind", json!("woken")), ("source", source.clone())])]
    }
    fn command_wake_banner(&self, exit: &Value) -> Vec<Value> {
        if truthy(exit) { vec![obj(&[("kind", json!("woken")), ("source", exit["processId"].clone())])] } else { Vec::new() }
    }
    fn tool_times_of_row(&self, _: &Value, _: &Value) -> Value {
        self.cfg["adopted"].clone()
    }
    fn first_times(&self, a: Option<&Value>, b: Option<&Value>) -> Value {
        let pick = |key: &str| a.map(|v| v[key].clone()).filter(|v| !v.is_null()).or_else(|| b.map(|v| v[key].clone())).unwrap_or(Value::Null);
        obj(&[("startedAt", pick("startedAt")), ("endedAt", pick("endedAt"))])
    }
    fn is_automatic_wake(&self, body: &Value) -> bool {
        truthy(&body["wake"])
    }
    fn is_nudge(&self, body: &Value) -> bool {
        truthy(&body["nudge"])
    }
    fn answers_wake_row(&self, _: &str, _: Option<&str>) -> bool {
        self.flag("wakeRow")
    }
    fn extract_final_text(&self, message: &Value) -> Option<String> {
        message["text"].as_str().map(str::to_string)
    }
    fn native_result_text(&self, _: &str, message: &Value) -> Option<String> {
        message["result"].as_str().map(str::to_string)
    }
    fn missing_final_text(&self, content: &str, _: &[Value], text: Option<&str>) -> String {
        text.filter(|t| !t.is_empty() && !content.contains(t)).unwrap_or_default().to_string()
    }
    fn capture_provider_usage(&self, message: &Value) -> Value {
        match message.get("usage") {
            Some(u) => json!({ "usagePromptTokens": u["prompt"], "usageCompletionTokens": u["completion"], "costCents": 3, "usageModel": "m" }),
            None => json!({}),
        }
    }
    fn undo_inline_mark(&self) {
        self.say("undoInline", json!([]));
    }
    fn human_wait_open(&self, id: &str, at: i64) {
        self.world().waiting.entry(id.into()).or_insert(at);
    }
    fn human_wait_close(&self, id: &str, at: i64) {
        let mut w = self.world();
        if let Some(from) = w.waiting.remove(id) {
            w.waited += at - from;
        }
    }
    fn human_wait_close_all(&self, at: i64) {
        let mut w = self.world();
        let total: i64 = w.waiting.drain().map(|(_, from)| at - from).sum();
        w.waited += total;
    }
    fn human_wait_total_ms(&self) -> i64 {
        self.world().waited
    }
    fn empty_turn_usage(&self) -> Value {
        json!({ "calls": 0, "promptTokens": 0, "completionTokens": 0 })
    }
    fn accumulate_turn_usage(&self, live: &Value, call: &Value) -> Value {
        let add = |a: &str, b: &str| live[a].as_i64().unwrap_or(0) + call[b].as_i64().unwrap_or(0);
        json!({ "calls": live["calls"].as_i64().unwrap_or(0) + 1, "promptTokens": add("promptTokens", "inputTokens"), "completionTokens": add("completionTokens", "outputTokens") })
    }
    fn turn_usage_wire(&self, live: &Value) -> Value {
        json!({ "promptTokens": live["promptTokens"], "completionTokens": live["completionTokens"], "cacheReadTokens": 0, "cacheCreationTokens": 0, "cacheCreation1hTokens": 0 })
    }
    fn calls_cost_usd(&self, calls: &[Value], model: &str) -> Option<f64> {
        (model != "unknown").then(|| calls.iter().map(|c| c["outputTokens"].as_f64().unwrap_or(0.0)).sum::<f64>() * 0.001)
    }
    fn build_context_update(&self, tokens: f64, _: Option<&str>, _: Option<&str>, window: Option<f64>) -> Value {
        json!({ "usage": { "used": tokens, "size": window.unwrap_or(200000.0) }, "estimated": window.is_none() })
    }
    fn background_of_turn(&self, _: &str, _: Option<&str>) -> Value {
        json!({ "backgroundRunning": false })
    }
    fn on_chat_turn_end(&self, topic_id: &str, clean: bool) {
        self.say("chatTurnEnd", json!([topic_id, { "clean": clean }]));
    }
    fn hook_chain(&self, _: &str) -> Value {
        json!({ "chainLength": self.cfg["chain"].as_i64().unwrap_or(0), "turnLastRowId": "row-1" })
    }
    fn goal_on_turn_end(&self, turn: Value) {
        self.say("goalTurnEnd", json!([turn]));
    }
    fn reconcile_declared_wait(&self, _: &str, request: Value) -> bool {
        self.say("reconcileWait", json!([request]));
        self.cfg["askToPin"] == true
    }
    fn run_turn_end_hook(&self, event: Value) {
        self.say("runHook", json!([event]));
    }
    fn continue_after_turn_end_hook(&self, request: Value) {
        self.say("continueHook", json!([request]));
    }
    fn checkpoints_enabled(&self) -> bool {
        true
    }
    fn capture_turn_checkpoint(&self, path: &str, sk: &str, label: &str) {
        self.say("checkpoint", json!([path, sk, label, "after"]));
    }
}

fn text(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

fn event(e: &Value) -> Option<ProviderEvent> {
    use ProviderEvent as E;
    let id = text(&e["id"]);
    Some(match e["ev"].as_str()? {
        "text" => E::TextDelta(text(&e["text"])),
        "thinkingStart" => E::ThinkingStart,
        "thinkingEnd" => E::ThinkingEnd,
        "thinking" => E::ThinkingDelta(text(&e["text"])),
        "toolStart" => E::ToolStart { id, name: text(&e["name"]), args: some(&e["args"]) },
        "toolExec" => E::ToolExecStart { id },
        "toolUpdate" => E::ToolUpdate { id, partial: text(&e["partial"]) },
        "toolActivity" => E::ToolActivity,
        "retryEvent" => E::Retry(e["info"].clone()),
        "toolArgs" => E::ToolArgsUpdate { id, args: e["args"].clone(), partial: truthy(&e["partial"]) },
        "ask" => E::UserInputRequired { id, schema: e["schema"].clone() },
        "subAgent" => E::SubAgentUpdate { parent_id: id, snapshot: e["snapshot"].clone() },
        "toolResultEvent" => E::ToolResult { id, result: text(&e["result"]), is_error: truthy(&e["isError"]) },
        "toolUsage" => E::ToolUsage { id, usage: e["usage"].clone() },
        "compaction" => E::Compaction(e["marker"].clone()),
        "command" => E::CommandAnswer(e["answer"].clone()),
        "plan" => E::Plan(e["steps"].clone()),
        "callUsage" => E::CallUsage(e["usage"].clone()),
        "contextSize" => E::ContextSize { tokens: e["tokens"].as_f64().unwrap_or(0.0), model: e["model"].as_str().map(str::to_string), window: e["window"].as_f64() },
        "done" => E::Done(e["message"].clone()),
        "error" => E::Error(text(&e["error"])),
        "aborted" => E::Aborted(e["message"].clone()),
        _ => return None,
    })
}

#[cfg(test)]
#[path = "stream_driver/restart.rs"]
mod restart;

#[cfg(test)]
#[path = "stream_driver/quota.rs"]
mod quota;

#[cfg(test)]
#[path = "stream_driver/frames_tests.rs"]
mod frames_tests;

fn main() {
    let mut raw = String::new();
    if std::io::stdin().read_to_string(&mut raw).is_err() {
        std::process::exit(2);
    }
    let Ok(scenario) = serde_json::from_str::<Value>(&raw) else { std::process::exit(2) };
    let fake = Arc::new(Fake { cfg: scenario["cfg"].clone(), world: Mutex::new(World { now: START, unattended: truthy(&scenario["cfg"]["unattended"]), ..World::default() }) });
    let i = &scenario["input"];
    let input = TurnInput {
        session_key: text(&i["sessionKey"]),
        topic: some(&i["topic"]),
        body: i["body"].clone(),
        provider_name: text(&i["provider"]),
        override_model: i["overrideModel"].as_str().map(str::to_string),
        spawned_model: i["spawnedModel"].as_str().map(str::to_string),
        explicit_provider: i["explicitProvider"].as_str().map(str::to_string),
        forced_global_provider: truthy(&i["forcedGlobal"]),
        global_orchestrator: truthy(&i["global"]),
        is_woken: truthy(&i["woken"]),
        is_reattach: truthy(&i["reattach"]),
        resume_attempt: i["resumeAttempt"].as_u64().unwrap_or(0) as u32,
        dispatched: truthy(&i["dispatched"]),
        board_agent_turn: truthy(&i["dispatched"]),
        sent_by_person: truthy(&i["sentByPerson"]),
        internal_request: false,
        idempotency_key: i["idempotencyKey"].clone(),
        sent_epoch: i["sentEpoch"].as_f64(),
        has_browser_service: true,
        has_hooks: truthy(&i["hooks"]),
        native_child_chat: false,
        checkpoint_mark: some(&i["checkpoint"]),
        workspace_dir: "/work".into(),
    };
    let mut turn = ChatStream::start(fake.clone(), input, Windows::default());
    let empty = Vec::new();
    for step in scenario["steps"].as_array().unwrap_or(&empty) {
        if let Some(e) = event(step) {
            turn.on_event(e);
            continue;
        }
        match step["ev"].as_str().unwrap_or_default() {
            "advance" => {
                let until = fake.now_ms() + step["ms"].as_i64().unwrap_or(0);
                while let Some(at) = turn.next_deadline().filter(|at| *at <= until) {
                    fake.world().now = at;
                    turn.advance(at);
                }
                fake.world().now = until;
            }
            "browserDone" => {
                let outcome = match step["error"].as_str() {
                    Some(e) => Err(e.to_string()),
                    None => Ok(step["result"].clone()),
                };
                turn.on_browser_tool_done(&text(&step["id"]), &text(&step["name"]), &step["args"], outcome);
            }
            "controlDone" => {
                let outcome = match step["error"].as_str() {
                    Some(e) => Err(e.to_string()),
                    None => Ok(text(&step["result"])),
                };
                turn.on_control_tool_done(&text(&step["id"]), outcome);
            }
            "hookVerdict" => turn.on_hook_verdict(step["verdict"].clone(), truthy(&step["goalBought"])),
            "externalAbort" => turn.on_external_abort(),
            "failure" => {
                let wire = turn.close_turn_with_failure(&text(&step["error"]));
                fake.say("failureWire", json!([wire]));
            }
            _ => std::process::exit(3),
        }
    }
    let world = fake.world();
    println!("{}", json!({ "log": world.log, "sse": world.sse }));
}
