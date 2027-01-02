//! `StreamPorts`: everything the streaming half of a turn does to the server.


use serde_json::{json, Value};
use topics_server_hub::local::LocalHub;
use topics_server_chat::api::{KeptPartials, TurnBodyFlushers};
use topics_server_chat::resume::{plan_approval, resume_sweep_clock};
use topics_server_chat::turn::interrupted_turn_block;
use topics_server_chat::external::chat_turn_origin;
use topics_server_chat_api::api::TurnMessage;
use topics_server_chat_api::intake as notices;
use topics_server_chat_api::ports::{StreamPorts, TurnBody};
use topics_server_chat_around::subagent_watch::SubagentWatcher;
use topics_server_chat_around::{control_tools, goals};
use topics_server_chat_around::live_tool_tail::cap_live_tool_tail;
use topics_server_chat_around::reattach_merge::{self, MergePhase};
use topics_server_chat_around::{crashed_turn_notice, final_text_tail, soft_timer_suspension, tool_call_times, tool_finalize_status, user_row_marks};
use topics_server_claude_code::provider::usage_limit::parse_claude_usage_limit;
use topics_server_claude_code::turn::background_shell::classify_shell_tool_result;
use topics_server_core::js::{iso_time};
use topics_server_core::rusqlite::{OptionalExtension};
use topics_server_db::compaction_markers::{backfill_post_tokens};
use topics_server_db::SystemEnv;
use topics_server_metering::money::api::TurnUsage;
use topics_server_metering::money::pricing;
use topics_server_prompt::{EndStreamOpts};
use topics_server_providers::{Capability, StopCause};
use topics_server_shared::api::{get_app_settings, process_env};
use topics_server_shared::server::device_time_zone::device_time_zone;
use topics_server_shared::server::provider_hold::{ProviderHolds};
use topics_server_shared::server::{abort_cause, cancelled_notice};

use super::{around};
use super::ports::{lock, skipped, Ports};
use crate::wire::browser::pages;
use crate::wire::chat::resume::Resume;
use crate::wire::chat::TurnEnds;
use crate::wire::metering::money::message_quota_pct;
use crate::wire::providers::plan_limits;

mod context;
mod helpers;
mod provider;
mod rows;
mod turn_end;

pub(crate) use helpers::Columns;
pub(super) use helpers::{abort_reason, patch_tool, patch_tool_calls};
use context::context_update;
use helpers::*;

impl StreamPorts for Ports {
    fn quota_pct(&self, figures: &Value, provider: Option<&str>) -> Option<f64> {
        message_quota_pct(&self.app, figures, provider)
    }

    fn effective_policy(&self, topic: &Value) -> Option<&'static str> {
        self.db("permission policy", |db| Ok(crate::wire::chat_api::effective_policy(db, topic)))?
    }

    fn now_ms(&self) -> i64 {
        self.now()
    }

    fn server_cwd(&self) -> String {
        self.app.root.to_string_lossy().into_owned()
    }

    fn broadcast_all(&self, frame: Value) {
        self.publish(frame);
    }

    fn broadcast_topic(&self, _topic_id: &str, frame: Value) {
        self.publish(frame);
    }

    fn sse(&self, data: &str) {
        self.queue_sse(format!("data: {data}\n\n").into_bytes());
    }

    fn stop_ping(&self) {
        self.stop_comments();
    }

    fn close_client(&self) {
        self.close_sse();
    }

    fn is_streaming(&self, session_key: &str) -> bool {
        self.prompt.streams().is_streaming(session_key).is_some()
    }

    fn start_stream(&self, session_key: &str, message_id: &str, survives_restart: bool, broker_keeps: bool) {
        Ports::start_stream(self, session_key, message_id, survives_restart, broker_keeps);
    }

    fn end_stream(&self, session_key: &str, row_id: &str, keep_awaiting: &[String]) -> Vec<Value> {
        let opts = EndStreamOpts { keep_awaiting: keep_awaiting.to_vec(), row_id: Some(row_id.to_string()), ..EndStreamOpts::default() };
        self.thread("end stream", |t| Ok(self.prompt.end_stream(t, session_key, &opts))).unwrap_or_default()
    }

    fn update_stream_content(&self, session_key: &str, content: &str, thinking: &str) {
        Ports::update_stream_content(self, session_key, content, thinking);
    }

    fn update_stream_activity(&self, session_key: &str) {
        self.prompt.streams().update_stream_activity(self.now(), session_key, None);
    }

    fn set_stream_slow(&self, session_key: &str, slow: bool) {
        if let Some(stream) = self.prompt.streams().entry_mut(session_key) {
            stream.slow = slow;
        }
    }

    fn set_stream_retry(&self, session_key: &str, retry: Option<Value>) {
        if let Some(stream) = self.prompt.streams().entry_mut(session_key) {
            stream.retry = retry;
        }
    }

    fn set_stream_unattended(&self, session_key: &str) {
        if let Some(stream) = self.prompt.streams().entry_mut(session_key) {
            stream.unattended = true;
        }
    }

    fn stream_unattended(&self, session_key: &str) -> bool {
        self.prompt.streams().is_streaming(session_key).is_some_and(|s| s.unattended)
    }

    fn keep_stream_panel(&self, session_key: &str, tool_call_id: &str) {
        if let Some(stream) = self.prompt.streams().entry_mut(session_key) {
            stream.panels.insert(tool_call_id.to_string());
        }
    }

    fn take_stream_panel(&self, session_key: &str, tool_call_id: &str) -> bool {
        self.prompt.streams().entry_mut(session_key).is_some_and(|s| s.panels.remove(tool_call_id))
    }

    fn remember_live_tool_tail(&self, session_key: &str, tool_call_id: &str, partial: &str) {
        if let Some(stream) = self.prompt.streams().entry_mut(session_key) {
            stream.live_tool_tails.insert(tool_call_id.to_string(), cap_live_tool_tail(partial).to_string());
        }
    }

    fn forget_live_tool_tail(&self, session_key: &str, tool_call_id: &str) {
        if let Some(stream) = self.prompt.streams().entry_mut(session_key) {
            stream.live_tool_tails.remove(tool_call_id);
        }
    }

    fn close_kept_partials(&self, session_key: &str) {
        let Some(kept) = self.app.services.find::<KeptPartials>() else { return skipped("server-chat::KeptPartials") };
        self.db("kept partials", |db| kept.close_kept_partials(db, session_key));
    }

    fn open_partial_row(&self, session_key: &str, kind: &str) -> Value {
        Ports::open_partial_row(self, session_key, kind)
    }

    fn read_row_body(&self, row_id: &str) -> Option<Value> {
        Ports::read_row_body(self, row_id)
    }

    fn row_closed(&self, row_id: &str) -> bool {
        self.db("row closed", |db| db.query_row("SELECT COALESCE(partial, 0) = 0 FROM messages WHERE id = ?", [row_id], |r| r.get(0)).optional()).flatten().unwrap_or(false)
    }

    fn last_message_id(&self, session_key: &str) -> Option<String> {
        self.db("last row", |db| db.query_row("SELECT id FROM messages WHERE session_key = ? ORDER BY sort_order DESC LIMIT 1", [session_key], |r| r.get(0)).optional())?
    }

    fn update_message(&self, session_key: &str, patch: Value, row_id: Option<&str>) -> Option<Value> {
        Ports::update_message(self, session_key, patch, row_id)
    }

    fn close_row_as_error(&self, row_id: &str) {
        topics_server_chat_api::ports::IntakePort::close_crashed_row(self, row_id, None);
    }

    fn set_row_tool_calls(&self, row_id: &str, tool_calls_json: Value) {
        Ports::set_row_tool_calls(self, row_id, tool_calls_json);
    }

    /// The cheap writer, as Bun's `mirroredInBlocks`: once the timeline is on the row
    /// the call lives there, and rewriting the column at every event costs the turn squared.
    fn add_tool_call(&self, session_key: &str, tool_call: Value, row_id: &str) {
        self.mirrored_call(|| {
            self.thread("add a tool call", |t| t.add_tool_call_to_last_message(session_key, &tool_call, true, Some(row_id))).is_some()
        });
    }

    fn update_tool_result(&self, session_key: &str, tool_call_id: &str, result: &str, error: Option<&str>, ended_at: i64, row_id: &str) {
        let extra = map(json!({ "endedAt": ended_at }));
        self.mirrored_call(|| {
            self.thread("result of a tool call", |t| t.update_tool_call_result(session_key, tool_call_id, result, error, Some(&extra), true, Some(row_id))).is_some()
        });
    }

    fn update_tool_fields(&self, session_key: &str, tool_call_id: &str, patch: Value, row_id: &str) {
        self.mirrored_call(|| {
            patch_tool(self, session_key, tool_call_id, patch, Some(row_id));
            // This one fills the column: the next event empties it again.
            false
        });
    }

    fn discard_if_empty_turn(&self, session_key: &str, message: Option<Value>) -> Option<String> {
        topics_server_chat_api::ports::IntakePort::discard_if_empty_turn(self, session_key, message.as_ref())
    }

    fn append_assistant_message(&self, session_key: &str, content: &str) -> Value {
        topics_server_chat_api::ports::IntakePort::append_local_message(self, session_key, "assistant", &content.into(), None, None, None).unwrap_or_else(|error| {
            eprintln!("[chat] a notice of {session_key} was not written: {error}");
            Value::Null
        })
    }

    fn persist_body(&self, body: TurnBody<'_>, with_text: bool, blocks_bytes: usize, force: bool) {
        Ports::persist_body(self, body, with_text, blocks_bytes, force);
    }

    fn dispose_body(&self) {
        self.body.dispose();
    }

    fn register_body_flush(&self, session_key: &str) {
        let Some(flushers) = self.app.services.find::<TurnBodyFlushers>() else { return skipped("server-chat::TurnBodyFlushers") };
        lock(&self.body.unsaved).session_key = session_key.to_string();
        lock(&self.live).flush = Some(flushers.register(session_key, self.body.clone()));
    }

    fn release_body_flush(&self, _session_key: &str) {
        let registration = lock(&self.live).flush.take();
        if let (Some(flushers), Some(registration)) = (self.app.services.find::<TurnBodyFlushers>(), registration) {
            flushers.unregister(&registration);
        }
    }

    fn stop_turn_body(&self, row_id: &str) {
        if let Some(flushers) = self.app.services.find::<TurnBodyFlushers>() {
            flushers.stop_turn_body_of(Some(row_id));
        }
    }

    fn open_compaction(&self, session_key: &str) -> bool {
        self.db("open compaction", |db| {
            db.query_row("SELECT 1 FROM compaction_markers WHERE session_key = ? AND post_tokens IS NULL LIMIT 1", [session_key], |_| Ok(())).optional()
        })
        .flatten()
        .is_some()
    }

    fn insert_compaction(&self, session_key: &str, topic_id: Option<&str>, after_message_id: Option<&str>, marker: Value) -> Option<Value> {
        Ports::insert_compaction(self, session_key, topic_id, after_message_id, marker)
    }

    fn backfill_post_tokens(&self, session_key: &str, tokens: f64) -> Option<Value> {
        self.db("post tokens of a compaction", |db| {
            Ok(backfill_post_tokens(db, &SystemEnv, session_key, tokens).map_err(|e| eprintln!("[compaction] {e}")).ok().flatten())
        })
        .flatten()
        .map(|m| marker_value(&m))
    }

    fn record_session_context(&self, row: Value) {
        Ports::record_session_context(self, row);
    }

    fn record_prompt_size(&self, topic_id: &str, tokens: f64) {
        self.db("prompt size", |db| Ok(topics_server_db::auto_model::record_prompt_size(db, topic_id, tokens).map_err(|e| eprintln!("[chat] prompt size: {e}"))));
    }

    fn finalize_turn_activity(&self, topic: &Value, _visible: Option<bool>) {
        let Some(id) = topic["id"].as_str() else { return };
        if let Some(fresh) = topics_server_chat_api::ports::IntakePort::touch_topic_activity(self, id, &iso_time(self.now())) {
            self.publish(json!({ "type": "topic:updated", "topic": fresh }));
        }
    }

    fn save_topic(&self, topic: &Value) {
        topics_server_chat_api::ports::IntakePort::save_topic(self, topic);
    }

    fn update_unread(&self, topic_id: &str) {
        topics_server_chat_api::ports::IntakePort::update_unread_count(self, topic_id);
    }

    fn watch_subagents(&self, topic_id: &str, session_key: &str) {
        match self.app.services.find::<SubagentWatcher>() {
            Some(watcher) => watcher.watch(topic_id, session_key),
            None => skipped("server-chat-around::SubagentWatcher"),
        }
    }

    fn detect_localhost(&self, scan_window: &str, topic: Option<&Value>) {
        self.localhost_auto_nav(scan_window, topic);
    }

    fn auto_bind_project(&self, topic: &Value) {
        around::auto_bind(self, topic);
    }

    fn resolve_topic_cwd(&self, topic: &Value) -> Option<String> {
        topics_server_chat_api::ports::IntakePort::resolve_topic_cwd(self, topic)
    }

    fn board_owns_session(&self, session_key: &str) -> bool {
        self.topic_by_session_key(session_key)
            .and_then(|t| t["id"].as_str().map(str::to_string))
            .is_some_and(|id| topics_server_chat_api::ports::IntakePort::running_task_owns_topic(self, &id))
    }

    fn attach_media(&self, request: Value) {
        around::attach_media(self, &request);
    }

    fn get_active_goal(&self, topic_id: &str) -> Option<Value> {
        self.db("active goal", |db| Ok(goals::get_active_goal(db, topic_id).map_err(|e| eprintln!("[goal] {e:?}")).ok().flatten())).flatten()
    }

    fn replace_goal_steps(&self, goal_id: &str, steps: Value) {
        Ports::replace_goal_steps(self, goal_id, steps);
    }

    fn session_has_open_question(&self, session_key: &str) -> bool {
        topics_server_chat_api::ports::IntakePort::open_questions(self, session_key).is_ok_and(|q| !q.is_empty())
    }

    fn chat_is_open(&self, topic_id: Option<&str>) -> bool {
        let Some(hub) = self.app.services.find::<LocalHub>() else {
            skipped("server-hub::LocalHub (a wake's question is not shown to who watches)");
            return false;
        };
        topic_id.is_some_and(|id| hub.chat_is_open(id))
    }

    fn start_turn_attention(&self, topic: Option<&Value>, board_agent: bool) {
        notices::start_turn_attention(self, topic, board_agent);
    }

    fn end_turn_attention(&self, topic: &Value, frame: Value, extra: Value) {
        let background = Some(extra["background"].clone()).filter(|b| !b.is_null());
        notices::end_turn_attention(self, Some(topic), &frame, background, extra["preview"].as_str());
    }

    fn background_for_attention(&self, session_key: &str, own_wake: Option<&str>) -> Option<Value> {
        let provider = self.provider().map(|p| p.name().to_string()).unwrap_or_default();
        topics_server_chat_api::api::background_for_attention(self, &provider, session_key, own_wake)
    }

    fn plan_approval_opened(&self, session_key: &str, tool_call_id: &str, text: &str) {
        around::plan_opened(self, session_key, tool_call_id, text);
    }

    fn log_stream(&self, kind: &str, entry: Value) {
        Ports::log_stream(self, kind, entry);
    }

    fn classify_shell(&self, detail: Option<&Value>, result: &str, is_error: bool) -> Option<Value> {
        serde_json::to_value(classify_shell_tool_result(detail, Some(result), is_error)?).ok()
    }

    fn register_shell(&self, shell: Value) {
        Ports::register_shell(self, shell);
    }

    fn note_shell_output(&self, session_key: &str, shell_id: &str, output: Value) {
        let Some(commands) = self.commands() else { return };
        let exit_code = output["exitCode"].as_f64().map(|code| code as i64);
        commands.note_background_shell_output(session_key, shell_id, output["output"].as_str(), output["status"].as_str(), exit_code);
    }

    fn close_shell(&self, session_key: &str, shell_id: &str) {
        let Some(commands) = self.commands() else { return };
        commands.close_background_shell(session_key, shell_id, "killed", None);
    }

    fn session_cli_pid(&self, session_key: &str) -> Option<i64> {
        topics_server_providers::core::procs::session_cli_pid(session_key).map(i64::from)
    }

    fn provider_has_capability(&self, capability: &str) -> bool {
        let wanted: Option<Capability> = serde_json::from_str(&Value::from(capability).to_string()).ok();
        wanted.is_some_and(|c| self.provider().is_some_and(|p| p.capabilities().contains(&c)))
    }

    fn provider_process_alive(&self, session_key: &str) -> bool {
        self.provider().is_some_and(|p| p.is_turn_process_alive(session_key) == Some(true))
    }

    fn provider_resync(&self, session_key: &str) {
        Ports::provider_resync(self, session_key);
    }

    fn provider_unregister_handler(&self, session_key: &str) {
        Ports::provider_unregister_handler(self, session_key);
    }

    fn provider_abort(&self, session_key: &str, reason: &str) {
        Ports::provider_abort(self, session_key, reason);
    }

    fn provider_survives_restart(&self) -> bool {
        self.provider().is_some_and(|p| p.reattaches())
    }

    fn turn_survives_restart(&self, provider_reattaches: bool, board_card: bool) -> bool {
        topics_server_chat_api::ports::IntakePort::turn_survives_restart(self, provider_reattaches, board_card)
    }

    fn runs_browser_tools_itself(&self, provider: &str) -> bool {
        !super::intake::passthrough(provider)
    }

    fn is_passthrough_provider(&self, provider: &str) -> bool {
        super::intake::passthrough(provider)
    }

    fn is_control_tool(&self, name: &str) -> bool {
        control_tools::is_control_tool(name)
    }

    fn dispatch_browser_tool(&self, tool_call_id: &str, name: &str, args: &Value, topic: &Value) {
        let Some(inbox) = lock(&self.live).inbox.clone() else { return };
        let (app, id, name, args) = (self.app.clone(), tool_call_id.to_string(), name.to_string(), args.clone());
        let context = self.browser_context_id(topic);
        tokio::spawn(async move {
            let outcome = pages::dispatch(&app, &name, args.clone(), &context).await.map(|result| opened_context(&name, result, &context));
            // A turn that is over still waits for this one; a closed inbox is a server going down.
            let _ = inbox.send(TurnMessage::BrowserToolDone { id, name, args, outcome });
        });
    }

    fn dispatch_control_tool(&self, tool_call_id: &str, name: &str, args: &Value, topic: &Value) {
        let outcome = around::control_tool(self, name, args, topic);
        if let Some(inbox) = lock(&self.live).inbox.clone() {
            // A closed inbox is a turn that is over.
            let _ = inbox.send(TurnMessage::ControlToolDone { id: tool_call_id.to_string(), outcome });
        }
    }

    fn browser_context_id(&self, topic: &Value) -> String {
        context_of(topic)
    }

    fn mark_browser_navigated(&self, topic_id: &str) {
        lock(&super::router_state(&self.app).navigated).insert(topic_id.to_string());
    }

    fn clear_runtime_hold(&self, provider: &str) {
        match self.app.services.find::<ProviderHolds>() {
            Some(holds) => holds.clear_runtime_hold(provider),
            None => skipped("server-shared::ProviderHolds"),
        }
    }

    fn parse_codex_usage_limit(&self, error: &str) -> Option<Value> {
        serde_json::to_value(plan_limits::codex_limit(&self.app, error)?).ok()
    }

    fn parse_claude_usage_limit(&self, error: &str) -> Option<Value> {
        serde_json::to_value(parse_claude_usage_limit(error, self.now())?).ok()
    }

    fn set_provider_hold(&self, hold: Value) {
        Ports::set_provider_hold(self, hold);
    }

    fn remember_codex_hold_login(&self) {
        plan_limits::remember_codex_login();
    }

    fn hold_label(&self, until_ms: &Value) -> String {
        until_ms.as_i64().map(iso_time).unwrap_or_default()
    }

    fn provider_hold_key(&self, provider: &str) -> String {
        topics_server_providers::registry::small::provider_hold_key(provider).unwrap_or(provider).to_string()
    }

    fn is_billing_failed(&self, error: &str) -> bool {
        topics_server_providers::registry::small::is_billing_failed_error(Some(error))
    }

    fn hold_for_billing_failure(&self, provider: &str) -> Value {
        let Some(holds) = self.app.services.find::<ProviderHolds>() else {
            skipped("server-shared::ProviderHolds");
            return Value::Null;
        };
        serde_json::to_value(holds.hold_for_billing_failure(provider, holds.now())).unwrap_or(Value::Null)
    }

    fn apply_usage_fallback(&self, error: &str, current: &str, topic: &Value) -> Option<(String, Value)> {
        plan_limits::fallback(&self.app, error, current, topic)
    }

    fn fallback_notice(&self, from: &str, to: &str) -> String {
        topics_server_providers::registry::small::fallback_notice(from, to)
    }

    fn trailing_fallback_notice(&self, error: &str) -> Option<String> {
        Some(topics_server_providers::registry::small::trailing_fallback_notice(error).to_string()).filter(|n| !n.is_empty())
    }

    fn nudge_resume_soon(&self) {
        resume_sweep_clock::nudge_resume_soon();
    }

    fn cancelled(&self, cause: &str, detail: Option<&str>) -> Value {
        let mut end = json!({ "end": "cancelled", "cause": cause });
        if let Some(detail) = detail {
            end["detail"] = detail.into();
        }
        end
    }

    fn record_turn_start(&self, session_key: &str, turn_id: &str, by_person: bool, key: &Value) {
        Ports::record_turn_start(self, session_key, turn_id, by_person, key);
    }

    fn record_turn_end(&self, session_key: &str, info: Value) {
        Ports::record_turn_end(self, session_key, info);
    }

    fn read_turn_end(&self, session_key: &str) -> Option<Value> {
        let (info, at) = self.app.services.find::<TurnEnds>()?.read(session_key)?;
        Some(json!({ "info": info, "atMs": at }))
    }

    fn classify_turn_error(&self, message: &str) -> Value {
        serde_json::to_value(topics_server_providers::core::stop_reason::classify_turn_error(message, None::<StopCause>)).unwrap_or(Value::Null)
    }

    fn is_machine_stop(&self, cause: Option<&str>) -> bool {
        cause.is_some_and(|c| abort_cause::machine_stop_tool_error(c).is_some())
    }

    fn is_acp_stop_reason(&self, end: &str) -> bool {
        matches!(end, "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled")
    }

    fn append_interrupted_verdict(&self, blocks: &[Value], text: &str, cause: &str) -> Value {
        let mut blocks = blocks.to_vec();
        interrupted_turn_block::append_interrupted_verdict(&mut blocks, text, cause, &iso_time(self.now()));
        Value::Array(blocks)
    }

    fn cancelled_notice(&self, info: &Value, has_produced: bool, resumes_by_itself: bool) -> Option<String> {
        let info: cancelled_notice::TurnEndInfo = serde_json::from_value(info.clone()).ok()?;
        let settings = self.db("time zone", |db| Ok(get_app_settings(db))).unwrap_or_default();
        cancelled_notice::avviso_per_turno(&info, has_produced, resumes_by_itself, &device_time_zone(&settings, &process_env()))
    }

    fn outage_cut_picked_up(&self, session_key: &str, row_id: &str, topic_id: Option<&str>) -> bool {
        let Some(resume) = self.app.services.find::<Resume>() else {
            skipped("wire::chat::Resume");
            return false;
        };
        self.db("who picks the cut up", |db| resume.outage_cut_picked_up(db, session_key, row_id, topic_id)).unwrap_or(false)
    }

    fn outage_cut_not_resent(&self, cause: Option<&str>, blocks: &[Value], direct_answer: &dyn Fn() -> bool) -> bool {
        cancelled_notice::outage_cut_not_resent(&cause.map_or(Value::Null, Value::from), Some(blocks), direct_answer)
    }

    fn resumes_by_itself(&self, cause: Option<&str>, blocks: &[Value], direct_answer: &dyn Fn() -> bool) -> bool {
        cancelled_notice::resumes_by_itself(&cause.map_or(Value::Null, Value::from), Some(blocks), direct_answer)
    }

    fn abort_log_title(&self, info: &Value) -> String {
        let title = if info["cause"] == "user" { cancelled_notice::USER_ABORT_LOG_TITLE } else { cancelled_notice::STOP_PRESSED_LOG_TITLE };
        title.to_string()
    }

    fn readable_error(&self, error: &str) -> String {
        topics_server_shared::shared::error_text::readable_error_text(error)
    }

    fn row_carries_work(&self, row: &Value) -> bool {
        crashed_turn_notice::row_carries_work(Some(&crashed_row(row)))
    }

    fn send_failure_notice(&self, row: Option<&Value>, error: &str) -> Option<String> {
        crashed_turn_notice::send_failure_notice(row.map(crashed_row).as_ref(), error)
    }

    fn short_error_detail(&self, error: &str) -> String {
        crashed_turn_notice::short_error_detail(error)
    }

    fn find_plan_awaiting_approval(&self, blocks: &[Value]) -> Option<Value> {
        plan_approval::find_plan_awaiting_approval(blocks).map(|(id, text)| json!({ "toolCallId": id, "text": text }))
    }

    fn permission_mode(&self, autonomy: Option<&str>) -> Value {
        topics_server_shared::server::autonomy_mode::permission_mode_for_autonomy(autonomy).into()
    }

    fn should_ask_plan_approval(&self, reason: &str, permission_mode: &Value, plan: Option<&Value>) -> bool {
        plan_approval::should_ask_plan_approval(reason, permission_mode.as_str().unwrap_or_default(), plan.is_some())
    }

    fn plan_approval_schema(&self) -> Value {
        Ports::plan_approval_schema(self)
    }

    fn tool_outcome_at_turn_end(&self, reason: &str, turn_end: Option<&Value>, error: Option<&str>) -> Value {
        Ports::tool_outcome_at_turn_end(self, reason, turn_end, error)
    }

    fn merge_reattached_row(&self, snapshot: &Value, current: Value) -> Value {
        merged(snapshot, &current, MergePhase::Final)
    }

    fn open_replay(&self, session_key: &str, row_id: &str, snapshot: &Value, blocks: &[Value]) {
        Ports::open_replay(self, session_key, row_id, snapshot, blocks);
    }

    fn replayed_view(&self, snapshot: Option<&Value>, blocks: &[Value]) -> Value {
        Value::Array(reattach_merge::replayed_view(snapshot.map(snapshot_of).as_ref(), blocks))
    }

    fn derive_tool_detail(&self, name: &str, args: Option<&Value>, result: Option<&str>, failed: Option<bool>) -> Value {
        topics_server_shared::shared::tool_detail::derive_tool_detail(&Details, name, args, result, failed.unwrap_or(false)).unwrap_or(Value::Null)
    }

    fn failed_tool_text(&self, result: &str, name: Option<&str>) -> String {
        tool_finalize_status::failed_tool_text(result, name)
    }

    fn tools_suspend_soft_timer(&self, announced: usize, executing: usize, signals_exec_start: bool) -> bool {
        soft_timer_suspension::tools_suspend_soft_timer(announced as i64, executing as i64, signals_exec_start)
    }

    fn is_awaiting_human(&self, status: Option<&str>) -> bool {
        matches!(status, Some("waiting_for_input" | "waiting_for_approval"))
    }

    fn woken_banner(&self, source: &Value) -> Vec<Value> {
        topics_server_claude_code::turn::woken::woken_banner(true, source)
    }

    fn command_wake_banner(&self, process_exit: &Value) -> Vec<Value> {
        topics_server_claude_code::turn::woken::command_wake_banner(process_exit)
    }

    fn tool_times_of_row(&self, blocks_json: &Value, tool_calls_json: &Value) -> Value {
        let times = tool_call_times::tool_times_of_row(blocks_json.as_str(), tool_calls_json.as_str());
        Value::Object(times.into_iter().map(|(id, t)| (id, times_value(&t))).collect())
    }

    fn first_times(&self, on_timeline: Option<&Value>, adopted: Option<&Value>) -> Value {
        let of = |v: Option<&Value>| v.map(|v| tool_call_times::ToolTimes { started_at: v["startedAt"].as_f64(), ended_at: v["endedAt"].as_f64() });
        times_value(&tool_call_times::first_times(&[of(on_timeline), of(adopted)]))
    }

    fn is_automatic_wake(&self, body: &Value) -> bool {
        chat_turn_origin::is_automatic_wake(body)
    }

    fn is_nudge(&self, body: &Value) -> bool {
        chat_turn_origin::is_nudge(body)
    }

    fn answers_wake_row(&self, session_key: &str, resend_of: Option<&str>) -> bool {
        self.db("wake row", |db| Ok(user_row_marks::answers_wake_row(db, &Columns, session_key, resend_of))).unwrap_or(false)
    }

    fn extract_final_text(&self, message: &Value) -> Option<String> {
        topics_server_metering::money::turn_capture::extract_final_text(message)
    }

    fn native_result_text(&self, provider: &str, message: &Value) -> Option<String> {
        final_text_tail::native_result_text(Some(provider), Some(message))
    }

    fn missing_final_text(&self, content: &str, blocks: &[Value], final_text: Option<&str>) -> String {
        final_text_tail::missing_final_text(content, blocks, final_text)
    }

    fn capture_provider_usage(&self, message: &Value) -> Value {
        Ports::capture_provider_usage(self, message)
    }

    fn undo_inline_mark(&self) {
        if let Some(rollback) = lock(&self.live).inline_mark.take() {
            self.prompt.inline_sent.rollback(rollback);
        }
    }

    fn human_wait_open(&self, tool_call_id: &str, at: i64) {
        lock(&self.live).wait.open(tool_call_id, at);
    }

    fn human_wait_close(&self, tool_call_id: &str, at: i64) {
        lock(&self.live).wait.close(tool_call_id, at);
    }

    fn human_wait_close_all(&self, at: i64) {
        lock(&self.live).wait.close_all(at);
    }

    fn human_wait_total_ms(&self) -> i64 {
        lock(&self.live).wait.total_ms()
    }

    fn empty_turn_usage(&self) -> Value {
        serde_json::to_value(TurnUsage::default()).unwrap_or(Value::Null)
    }

    fn accumulate_turn_usage(&self, live: &Value, call: &Value) -> Value {
        let previous = serde_json::from_str(&live.to_string()).unwrap_or_default();
        let call = serde_json::from_str(&call.to_string()).unwrap_or_default();
        serde_json::to_value(pricing::accumulate_turn_usage(previous, &call)).unwrap_or(Value::Null)
    }

    fn turn_usage_wire(&self, live: &Value) -> Value {
        let usage = serde_json::from_str(&live.to_string()).unwrap_or_default();
        serde_json::to_value(pricing::turn_usage_wire(&usage)).unwrap_or(Value::Null)
    }

    fn calls_cost_usd(&self, calls: &[Value], model: &str) -> Option<f64> {
        Ports::calls_cost_usd(self, calls, model)
    }

    fn build_context_update(&self, tokens: f64, model: Option<&str>, fallback: Option<&str>, window: Option<f64>) -> Value {
        let declared = self.provider().map(|p| p.model_context_windows()).unwrap_or_default();
        context_update(declared, tokens, model, fallback, window)
    }

    fn background_of_turn(&self, session_key: &str, own_wake: Option<&str>) -> Value {
        Ports::background_of_turn(self, session_key, own_wake)
    }

    fn on_chat_turn_end(&self, topic_id: &str, clean: bool) {
        match self.app.services.find::<crate::wire::review::ChatWiring>() {
            Some(previews) => previews.on_chat_turn_end(topic_id, clean),
            None => skipped("server-review::ChatPreviewWiring"),
        }
    }

    fn hook_chain(&self, session_key: &str) -> Value {
        around::hook_chain(self, session_key)
    }

    fn goal_on_turn_end(&self, turn: Value) {
        Ports::goal_on_turn_end(self, turn);
    }

    fn reconcile_declared_wait(&self, session_key: &str, request: Value) -> bool {
        Ports::reconcile_declared_wait(self, session_key, request)
    }

    fn run_turn_end_hook(&self, event: Value) {
        Ports::run_turn_end_hook(self, event);
    }

    fn continue_after_turn_end_hook(&self, request: Value) {
        Ports::continue_after_turn_end_hook(self, request);
    }

    fn checkpoints_enabled(&self) -> bool {
        around::checkpoints_enabled(self)
    }

    fn capture_turn_checkpoint(&self, project_path: &str, session_key: &str, label: &str) {
        Ports::capture_turn_checkpoint(self, project_path, session_key, label);
    }
}

fn marker_value(m: &topics_server_db::compaction_markers::Marker) -> Value {
    json!({
        "id": m.id, "topicId": m.topic_id, "sessionKey": m.session_key, "afterMessageId": m.after_message_id,
        "trigger": m.trigger, "preTokens": m.pre_tokens, "postTokens": m.post_tokens, "createdAt": m.created_at,
    })
}

fn crashed_row(row: &Value) -> crashed_turn_notice::CrashedTurnRow {
    let text = |names: [&str; 2]| names.iter().find_map(|n| row[n].as_str().map(str::to_string));
    crashed_turn_notice::CrashedTurnRow {
        content: row["content"].as_str().unwrap_or_default().to_string(),
        tool_calls_json: text(["toolCallsJson", "tool_calls"]),
        blocks_json: text(["blocksJson", "blocks"]),
    }
}

fn times_value(times: &tool_call_times::ToolTimes) -> Value {
    let mut out = json!({});
    if let Some(at) = times.started_at {
        out["startedAt"] = at.into();
    }
    if let Some(at) = times.ended_at {
        out["endedAt"] = at.into();
    }
    out
}
