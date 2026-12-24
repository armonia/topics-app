//! What this crate needs from the other cards, one trait per area. The wiring
//! is not ours: the tests use fakes.

use serde_json::Value;

/// What the streaming half of a chat turn (`stream`) needs: the turn state of
/// the sister card, the message writers, the providers, usage, attention.
///
/// Data crosses as `serde_json::Value` in the shape the app already sends
/// (camelCase); a key Bun leaves `undefined` is absent. Methods are
/// synchronous: what Bun does behind a promise (tool dispatch, turn-end hook)
/// comes back as a later call on the engine.
///
/// The wiring also has to do what stays outside the engine: put
/// `guardFinalizedTurn` / `onFirstModelEvent` in front of the event methods,
/// keep the SSE ping, and write through `writeWhenFree`.
pub trait StreamPorts: Send + Sync {
    fn now_ms(&self) -> i64;
    fn server_cwd(&self) -> String;

    // Frames and the SSE of the sender.
    fn broadcast_all(&self, frame: Value);
    fn broadcast_topic(&self, topic_id: &str, frame: Value);
    fn sse(&self, data: &str);
    fn stop_ping(&self);
    fn close_client(&self);

    // Registry of the live streams (sister card).
    fn is_streaming(&self, session_key: &str) -> bool;
    fn start_stream(&self, session_key: &str, message_id: &str, survives_restart: bool, broker_keeps: bool);
    /// The tool calls the close cancelled.
    fn end_stream(&self, session_key: &str, row_id: &str, keep_awaiting: &[String]) -> Vec<Value>;
    fn update_stream_content(&self, session_key: &str, content: &str, thinking: &str);
    fn update_stream_activity(&self, session_key: &str);
    fn set_stream_slow(&self, session_key: &str, slow: bool);
    fn set_stream_retry(&self, session_key: &str, retry: Option<Value>);
    fn set_stream_unattended(&self, session_key: &str);
    fn stream_unattended(&self, session_key: &str) -> bool;
    fn keep_stream_panel(&self, session_key: &str, tool_call_id: &str);
    /// True when the id was a kept panel; it is forgotten.
    fn take_stream_panel(&self, session_key: &str, tool_call_id: &str) -> bool;
    fn remember_live_tool_tail(&self, session_key: &str, tool_call_id: &str, partial: &str);
    fn forget_live_tool_tail(&self, session_key: &str, tool_call_id: &str);

    // Message rows.
    fn close_kept_partials(&self, session_key: &str);
    /// `kind`: "new", "woken" or "reattach". `{id, parentId?, timestamp, reusedBody?}`,
    /// with `timestamp` in epoch milliseconds (Bun stores the ISO text).
    fn open_partial_row(&self, session_key: &str, kind: &str) -> Value;
    /// `{content, thinking, toolCallsJson, blocksJson}`, decoded and whole.
    fn read_row_body(&self, row_id: &str) -> Option<Value>;
    fn last_message_id(&self, session_key: &str) -> Option<String>;
    /// `clearsPartial` in the patch: `partial` and `streamedAt` are cleared.
    fn update_message(&self, session_key: &str, patch: Value, row_id: Option<&str>) -> Option<Value>;
    fn close_row_as_error(&self, row_id: &str);
    fn set_row_tool_calls(&self, row_id: &str, tool_calls_json: Value);
    fn add_tool_call(&self, session_key: &str, tool_call: Value, row_id: &str);
    fn update_tool_result(&self, session_key: &str, tool_call_id: &str, result: &str, error: Option<&str>, ended_at: i64, row_id: &str);
    fn update_tool_fields(&self, session_key: &str, tool_call_id: &str, patch: Value, row_id: &str);
    fn discard_if_empty_turn(&self, session_key: &str, message: Option<Value>) -> Option<String>;
    fn append_assistant_message(&self, session_key: &str, content: &str) -> Value;
    fn persist_body(&self, body: TurnBody<'_>, with_text: bool, blocks_bytes: usize, force: bool);
    /// Drops the deferred write.
    fn dispose_body(&self);
    fn register_body_flush(&self, session_key: &str);
    fn release_body_flush(&self, session_key: &str);
    fn stop_turn_body(&self, row_id: &str);
    /// Is a late answer being written on this turn's row (`late-answer-lane`)?
    fn late_answer_open(&self) -> bool;
    fn open_compaction(&self, session_key: &str) -> bool;
    fn insert_compaction(&self, session_key: &str, topic_id: Option<&str>, after_message_id: Option<&str>, marker: Value) -> Option<Value>;
    fn backfill_post_tokens(&self, session_key: &str, tokens: f64) -> Option<Value>;
    fn record_session_context(&self, row: Value);

    // Topic and its side effects.
    fn finalize_turn_activity(&self, topic: &Value, visible: Option<bool>);
    fn save_topic(&self, topic: &Value);
    fn update_unread(&self, topic_id: &str);
    fn watch_subagents(&self, topic_id: &str, session_key: &str);
    fn detect_localhost(&self, scan_window: &str, topic: Option<&Value>);
    fn auto_bind_project(&self, topic: &Value);
    fn resolve_topic_cwd(&self, topic: &Value) -> Option<String>;
    fn board_owns_session(&self, session_key: &str) -> bool;
    fn attach_media(&self, request: Value);
    fn get_active_goal(&self, topic_id: &str) -> Option<Value>;
    fn replace_goal_steps(&self, goal_id: &str, steps: Value);
    fn session_has_open_question(&self, session_key: &str) -> bool;
    fn chat_is_open(&self, topic_id: Option<&str>) -> bool;

    // Attention, activity log, processes.
    fn start_turn_attention(&self, topic: Option<&Value>, board_agent: bool);
    fn end_turn_attention(&self, topic: &Value, frame: Value, extra: Value);
    fn background_for_attention(&self, session_key: &str, own_wake: Option<&str>) -> Option<Value>;
    fn plan_approval_opened(&self, session_key: &str, tool_call_id: &str, text: &str);
    /// `kind`: complete, aborted, error, recovered, soft_timeout, hard_timeout.
    fn log_stream(&self, kind: &str, entry: Value);
    fn classify_shell(&self, detail: Option<&Value>, result: &str, is_error: bool) -> Option<Value>;
    fn register_shell(&self, shell: Value);
    fn note_shell_output(&self, session_key: &str, shell_id: &str, output: Value);
    fn close_shell(&self, session_key: &str, shell_id: &str);
    fn session_cli_pid(&self, session_key: &str) -> Option<i64>;

    // Provider of this turn and the provider registry.
    fn provider_has_capability(&self, capability: &str) -> bool;
    fn provider_process_alive(&self) -> bool;
    fn provider_resync(&self, session_key: &str);
    fn provider_unregister_handler(&self, session_key: &str);
    fn provider_abort(&self, session_key: &str, reason: &str);
    fn provider_survives_restart(&self) -> bool;
    fn turn_survives_restart(&self, provider_reattaches: bool, board_card: bool) -> bool;
    fn runs_browser_tools_itself(&self, provider: &str) -> bool;
    fn is_passthrough_provider(&self, provider: &str) -> bool;
    fn is_control_tool(&self, name: &str) -> bool;
    /// The end comes back as `ChatStream::on_browser_tool_done`.
    fn dispatch_browser_tool(&self, tool_call_id: &str, name: &str, args: &Value, topic: &Value);
    /// The end comes back as `ChatStream::on_control_tool_done`.
    fn dispatch_control_tool(&self, tool_call_id: &str, name: &str, args: &Value, topic: &Value);
    fn browser_context_id(&self, topic: &Value) -> String;
    fn mark_browser_navigated(&self, topic_id: &str);
    fn clear_runtime_hold(&self, provider: &str);
    fn parse_codex_usage_limit(&self, error: &str) -> Option<Value>;
    fn parse_claude_usage_limit(&self, error: &str) -> Option<Value>;
    fn set_provider_hold(&self, hold: Value);
    fn remember_codex_hold_login(&self);
    fn hold_label(&self, until_ms: &Value) -> String;
    fn provider_hold_key(&self, provider: &str) -> String;
    fn is_billing_failed(&self, error: &str) -> bool;
    fn hold_for_billing_failure(&self, provider: &str) -> Value;
    /// `(next provider, the topic pinned to it)`.
    fn apply_usage_fallback(&self, error: &str, current: &str, topic: &Value) -> Option<(String, Value)>;
    fn fallback_notice(&self, from: &str, to: &str) -> String;
    fn trailing_fallback_notice(&self, error: &str) -> Option<String>;
    fn nudge_resume_soon(&self);

    // Ends, notices and texts (shared and lib modules of other entries).
    fn cancelled(&self, cause: &str, detail: Option<&str>) -> Value;
    fn record_turn_start(&self, session_key: &str, turn_id: &str, by_person: bool, key: &Value);
    fn record_turn_end(&self, session_key: &str, info: Value);
    /// `{info, atMs}`.
    fn read_turn_end(&self, session_key: &str) -> Option<Value>;
    fn classify_turn_error(&self, message: &str) -> Value;
    fn is_machine_stop(&self, cause: Option<&str>) -> bool;
    fn is_acp_stop_reason(&self, end: &str) -> bool;
    fn append_interrupted_verdict(&self, blocks: &[Value], text: &str, cause: &str) -> Value;
    fn cancelled_notice(&self, info: &Value, has_produced: bool, resumes_by_itself: bool) -> Option<String>;
    fn outage_cut_picked_up(&self, session_key: &str, row_id: &str, topic_id: Option<&str>) -> bool;
    fn outage_cut_not_resent(&self, cause: Option<&str>, blocks: &[Value], direct_answer: &dyn Fn() -> bool) -> bool;
    fn resumes_by_itself(&self, cause: Option<&str>, blocks: &[Value], direct_answer: &dyn Fn() -> bool) -> bool;
    fn abort_log_title(&self, info: &Value) -> String;
    fn readable_error(&self, error: &str) -> String;
    fn row_carries_work(&self, row: &Value) -> bool;
    fn send_failure_notice(&self, row: Option<&Value>, error: &str) -> Option<String>;
    fn short_error_detail(&self, error: &str) -> String;
    fn find_plan_awaiting_approval(&self, blocks: &[Value]) -> Option<Value>;
    fn permission_mode(&self, autonomy: Option<&str>) -> Value;
    fn should_ask_plan_approval(&self, reason: &str, permission_mode: &Value, plan: Option<&Value>) -> bool;
    fn plan_approval_schema(&self) -> Value;
    /// `{status, error?}`.
    fn tool_outcome_at_turn_end(&self, reason: &str, turn_end: Option<&Value>, error: Option<&str>) -> Value;
    fn merge_reattached_row(&self, snapshot: &Value, current: Value) -> Value;
    fn replayed_view(&self, snapshot: Option<&Value>, blocks: &[Value]) -> Value;
    fn derive_tool_detail(&self, name: &str, args: Option<&Value>, result: Option<&str>, failed: Option<bool>) -> Value;
    fn failed_tool_text(&self, result: &str, name: Option<&str>) -> String;
    fn tools_suspend_soft_timer(&self, announced: usize, executing: usize, signals_exec_start: bool) -> bool;
    fn is_awaiting_human(&self, status: Option<&str>) -> bool;
    fn woken_banner(&self, source: &Value) -> Vec<Value>;
    fn command_wake_banner(&self, process_exit: &Value) -> Vec<Value>;
    /// `{startedAt?, endedAt?}` per tool call id, of the adopted row.
    fn tool_times_of_row(&self, blocks_json: &Value, tool_calls_json: &Value) -> Value;
    fn first_times(&self, on_timeline: Option<&Value>, adopted: Option<&Value>) -> Value;
    fn is_automatic_wake(&self, body: &Value) -> bool;
    fn is_nudge(&self, body: &Value) -> bool;
    fn answers_wake_row(&self, session_key: &str, resend_of: Option<&str>) -> bool;
    /// Text the composed turn gets back from the provider's final message (`chat.ts`).
    fn extract_final_text(&self, message: &Value) -> Option<String>;
    fn native_result_text(&self, provider: &str, message: &Value) -> Option<String>;
    fn missing_final_text(&self, content: &str, blocks: &[Value], final_text: Option<&str>) -> String;
    /// The usage fields of `chat.ts` `captureProviderUsage`: `{usagePromptTokens?, ...}`.
    fn capture_provider_usage(&self, message: &Value) -> Value;
    /// Drops the optimistic "preamble already sent" mark.
    fn undo_inline_mark(&self);

    // Human wait ledger.
    fn human_wait_open(&self, tool_call_id: &str, at: i64);
    fn human_wait_close(&self, tool_call_id: &str, at: i64);
    fn human_wait_close_all(&self, at: i64);
    fn human_wait_total_ms(&self) -> i64;

    // Usage and prices.
    fn empty_turn_usage(&self) -> Value;
    fn accumulate_turn_usage(&self, live: &Value, call: &Value) -> Value;
    fn turn_usage_wire(&self, live: &Value) -> Value;
    /// `None` when the model is unknown (Bun throws).
    fn calls_cost_usd(&self, calls: &[Value], model: &str) -> Option<f64>;
    fn build_context_update(&self, tokens: f64, model: Option<&str>, fallback: Option<&str>, window: Option<f64>) -> Value;

    // After the turn.
    fn background_of_turn(&self, session_key: &str, own_wake: Option<&str>) -> Value;
    fn on_chat_turn_end(&self, topic_id: &str, clean: bool);
    fn hook_chain(&self, session_key: &str) -> Value;
    /// The goal loop's end of turn; its outcome comes back with the hook verdict.
    fn goal_on_turn_end(&self, turn: Value);
    /// The verdict comes back as `ChatStream::on_hook_verdict`.
    fn run_turn_end_hook(&self, event: Value);
    fn continue_after_turn_end_hook(&self, request: Value);
    fn checkpoints_enabled(&self) -> bool;
    fn capture_turn_checkpoint(&self, project_path: &str, session_key: &str, label: &str);
}

/// The body of the turn as it stands, for whoever writes it to its row.
pub struct TurnBody<'a> {
    pub session_key: &'a str,
    pub row_id: &'a str,
    pub blocks: &'a [Value],
    pub content: &'a str,
    pub thinking: &'a str,
    pub tracked_tools: usize,
    pub reattach_snapshot: Option<&'a Value>,
}
