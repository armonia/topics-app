//! The pass over the silent streams (`server/boot/stale-streams.ts`).

use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::runtime::Handle;
use topics_server_chat::api::{run_stale_pass, PermissionBridge, SweepState, TurnEnded, TurnLedger, TurnSource};
use topics_server_chat::ports::{InterruptedTool, StaleHost, StaleInputs, StreamInfo};
use topics_server_attention::api::{topic_subject, AttentionStore, TurnEnd as AttentionEnd};
use topics_server_chat::resume::stale_stream_sweep::{activity_ms, rescue_by_owner, stale_tick_ms, RescueOwner};
use topics_server_chat::resume::stale_streams::{STALE_CHECK_MS, STALE_TIMEOUT_MS};
use topics_server_chat::turn::interrupted_turn_block::timeline_with_interrupted_verdict;
use topics_server_chat::turn::shared_message_blob::{decode_col, encode_col, encodes_as_blob};
use topics_server_chat::turn::turno_troncato::explain_truncated_turn;
use topics_server_chat_around::closed_outside::{self, finalize_stale_row, Interruption};
use topics_server_chat_around::ports::{ClosedOutsidePorts, ColumnCodec};
use topics_server_claude_code::engine::ClaudeCodeProvider;
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::types::{Value as SqlValue, ValueRef};
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_native_agent::session::NativeProvider;
use topics_server_prompt::service::PromptService;
use topics_server_prompt::EndStreamOpts;
use topics_server_providers::api::Provider;
use topics_server_providers::registry::Registry;
use topics_server_providers::AbortReason;
use topics_server_review::checks::stale_stream::{stale_stream_verdict, StaleStream};
use topics_server_shared::server::ask_user_bridge::{pending_ask_verdict, AskUserBridge};
use topics_server_shared::server::swap_freeze_hold::SwapFreezeHold;
use topics_server_shared::shared::prompt_number::MACHINE_ROW_KINDS;

use super::resume::open_connection;
use super::state::{lock, set_turn, TurnEnds};
use crate::wire::claude_code::ClaudeCodeEngine;
use crate::App;

struct Host {
    app: Arc<App>,
    handle: Handle,
    prompt: Arc<PromptService>,
    db: Connection,
}

struct Columns;

impl ColumnCodec for Columns {
    fn encode(&self, text: &str) -> SqlValue {
        encode_col(Some(text))
    }
    fn decode(&self, value: &SqlValue) -> Result<Option<String>, String> {
        decode_col(ValueRef::from(value))
    }
    fn encodes_as_blob(&self, text: &str) -> bool {
        encodes_as_blob(text)
    }
    fn machine_marks(&self) -> Vec<String> {
        MACHINE_ROW_KINDS.iter().map(|k| format!("\"kind\":\"{k}\"")).collect()
    }
}

impl ClosedOutsidePorts for Host {
    fn timeline_with_interrupted_verdict(&self, blocks: Option<&Value>, interruption: &Value) -> Option<Vec<Value>> {
        let field = |name: &str| interruption[name].as_str().unwrap_or("");
        timeline_with_interrupted_verdict(blocks.and_then(Value::as_array).map(Vec::as_slice), field("text"), field("cause"), field("at"))
    }
    fn explain_cut_turn(&self, db: &Connection, session_key: &str) {
        explain_truncated_turn(db, session_key);
    }
    fn topic_id_of_session(&self, session_key: &str) -> Option<String> {
        self.db.query_row("SELECT id FROM topics WHERE session_key = ?", [session_key], |r| r.get(0)).optional().ok().flatten()
    }
    fn thread_changed_frame(&self, topic_id: &str, session_key: &str) -> Value {
        topics_server_chat::resume::boot_partial_sweep::thread_changed_frame(&json!({ "id": topic_id }), session_key)
    }
    fn broadcast_to_all(&self, frame: Value) {
        self.app.ctx.events.publish(frame);
    }
}

impl StaleHost for Host {
    fn now_ms(&self) -> f64 {
        now_ms() as f64
    }

    fn timeout_ms(&self) -> f64 {
        STALE_TIMEOUT_MS as f64
    }

    fn sessions(&self) -> Vec<String> {
        // The registry of the streams does not list itself: the ledger names
        // every session with a turn open.
        let Some(ledger) = self.app.services.find::<Mutex<TurnLedger>>() else { return Vec::new() };
        let open = lock(&ledger).snapshot().open;
        let streams = self.prompt.streams();
        open.into_iter().map(|s| s.session_key).filter(|k| streams.is_streaming(k).is_some()).collect()
    }

    fn stream(&self, session_key: &str) -> Option<StreamInfo> {
        let streams = self.prompt.streams();
        let stream = streams.is_streaming(session_key)?;
        Some(StreamInfo { session_key: session_key.to_string(), last_activity_ms: activity_ms(&stream.last_activity), message_id: stream.message_id.clone() })
    }

    fn drop_stream(&mut self, session_key: &str) {
        self.end_stream(session_key);
    }

    fn message_by_id(&self, id: &str) -> Option<Value> {
        self.prompt.thread(&self.db).get_message_by_id(id).ok().flatten().map(Value::Object)
    }

    fn human_hold_age_ms(&self, session_key: &str) -> Option<f64> {
        let asked = self.app.services.find::<AskUserBridge>().and_then(|a| a.pending_ask_age_ms(session_key, None));
        let permission = self
            .app
            .services
            .find::<PermissionBridge>()
            .and_then(|p| p.pending_age_ms(session_key, now_ms()))
            .filter(|age| *age < topics_server_chat::resume::permission_bridge::PERMISSION_TTL_MS);
        asked.into_iter().chain(permission).max().map(|age| age as f64)
    }

    fn child_alive(&self, session_key: &str) -> Option<bool> {
        self.app.services.find::<Registry>().and_then(|r| r.child_alive_for_sweep(session_key))
    }

    fn waiting_on_our_checks(&self, session_key: &str) -> bool {
        super::stall::is_checks_hold(&self.app, session_key)
    }

    fn frozen_ms_since(&self, session_key: &str, since_ms: f64) -> f64 {
        self.app.services.find::<SwapFreezeHold>().map_or(0.0, |h| h.swap_frozen_ms_since(session_key, since_ms))
    }

    /// Fired and not waited for, to the owner of the session.
    fn resync_stream(&mut self, session_key: &str) {
        let owner = self.app.services.find::<Registry>().and_then(|r| r.session_owner(session_key));
        let rescue = owner.map(|owner| Rescue {
            name: owner.name().to_string(),
            owner: owner.clone(),
            engine: self.app.services.find::<ClaudeCodeEngine>().and_then(|e| e.get()),
            handle: self.handle.clone(),
        });
        let session = session_key.to_string();
        self.handle.spawn_blocking(move || {
            rescue_by_owner(&session, rescue.as_ref().map(|r| r as &dyn RescueOwner), |line| eprintln!("{line}"));
        });
    }

    fn cancel_ask(&mut self, session_key: &str, reason: &str) {
        if let Some(asks) = self.app.services.find::<AskUserBridge>() {
            asks.cancel_ask(session_key, Some(reason));
        }
    }

    fn update_stream_activity(&mut self, session_key: &str) {
        self.prompt.streams().update_stream_activity(now_ms(), session_key, None);
    }

    fn topic_id(&self, session_key: &str) -> Option<String> {
        self.topic_id_of_session(session_key)
    }

    fn abort_provider(&mut self, session_key: &str) -> Result<(), String> {
        let Some(owner) = self.app.services.find::<Registry>().and_then(|r| r.session_owner(session_key)) else { return Ok(()) };
        let session = session_key.to_string();
        let aborted = owner.clone();
        self.handle.spawn(async move {
            if let Err(error) = aborted.abort(&session, None, AbortReason::Watchdog).await {
                eprintln!("[StaleStream] provider abort failed for {session}: {error}");
            }
        });
        owner.unregister_stream_handler(session_key, None);
        Ok(())
    }

    fn end_stream(&mut self, session_key: &str) -> Vec<InterruptedTool> {
        let thread = self.prompt.thread(&self.db);
        let ended = self.prompt.end_stream(&thread, session_key, &EndStreamOpts::default());
        ended
            .into_iter()
            .map(|tool| InterruptedTool {
                id: tool["id"].as_str().unwrap_or_default().to_string(),
                error: tool["error"].as_str().map(str::to_string),
                ended_at: tool.get("endedAt").cloned(),
            })
            .collect()
    }

    fn broadcast(&mut self, frame: Value) {
        self.app.ctx.events.publish(frame);
    }

    fn finalize_message(&mut self, message_id: &str, marker: Option<&str>, interruption: Value) {
        let field = |name: &str| interruption[name].as_str().unwrap_or_default().to_string();
        let said = Interruption { text: field("text"), cause: field("cause"), at: field("at") };
        if let Err(error) = finalize_stale_row(&self.db, self, &Columns, message_id, marker, &said) {
            eprintln!("[StaleStream] close of {message_id} failed: {error}");
        }
    }

    fn record_turn_end(&mut self, session_key: &str) {
        if let Some(ends) = self.app.services.find::<TurnEnds>() {
            ends.record(session_key, json!({ "end": "cancelled", "cause": "watchdog", "detail": "stale stream sweep" }));
        }
    }

    fn abort_stream(&mut self, session_key: &str) -> Result<(), String> {
        let abort = self.prompt.streams().is_streaming(session_key).and_then(|s| s.abort.clone());
        if let Some(abort) = abort {
            abort();
        }
        Ok(())
    }

    fn warn(&mut self, message: String) {
        eprintln!("{message}");
    }

    fn info(&mut self, message: String) {
        eprintln!("{message}");
    }

    fn pending_ask_defers(&self, ask_age_ms: f64, child_alive: Option<bool>) -> bool {
        pending_ask_verdict(Some(ask_age_ms as i64), child_alive) == "defer"
    }

    fn stale_verdict(&self, inputs: &StaleInputs) -> String {
        stale_stream_verdict(&StaleStream {
            silent_ms: inputs.silent_ms as i64,
            timeout_ms: inputs.timeout_ms as i64,
            child_alive: inputs.child_alive,
            already_resynced: inputs.already_resynced,
            tool_running: inputs.tool_running,
            true_silence_ms: Some(inputs.true_silence_ms as i64),
            frozen_ms: None,
            tool_running_ms: inputs.tool_running_ms.map(|ms| ms as i64),
            tool_stuck_ms: None,
            waiting_on_our_checks: inputs.waiting_on_our_checks,
        })
        .as_str()
        .to_string()
    }

    fn announce_turn_ended(&mut self, session_key: &str) {
        if let Some(ended) = self.app.services.find::<TurnEnded>() {
            ended.announce(session_key);
        }
    }

    fn attention_turn_ended(&mut self, topic_id: &str) {
        if let Some(store) = self.app.services.find::<Mutex<AttentionStore>>() {
            lock(&store).turn_ended(&topic_subject(topic_id), AttentionEnd::default());
        }
    }
}

/// The owner of a session as the rescue reaches it: claude-code and the native
/// engine have a stream to re-attach.
struct Rescue {
    name: String,
    engine: Option<ClaudeCodeProvider>,
    owner: Arc<dyn Provider>,
    handle: Handle,
}

impl RescueOwner for Rescue {
    fn name(&self) -> String {
        self.name.clone()
    }
    fn resync_stream(&self, session_key: &str) -> Option<Result<bool, String>> {
        if self.name == NativeProvider::NAME {
            return Some(Ok(self.handle.block_on(self.owner.resync_stream(session_key))));
        }
        let engine = self.engine.as_ref().filter(|_| self.name == "claude-code")?;
        Some(Ok(self.handle.block_on(engine.resync_stream(session_key, None))))
    }
}

/// The end of a reattach leg of a command line (`endReattachLeg`).
pub(super) fn end_reattach_leg(app: &Arc<App>, handle: &Handle, session_key: &str, broker_says: Option<&str>) {
    let Some(prompt) = app.services.find::<PromptService>() else { return };
    let db = match open_connection(app) {
        Ok(db) => db,
        Err(error) => return eprintln!("[chat-reattach] {session_key}: the leg's row is left as it is: {error}"),
    };
    let host = Host { app: app.clone(), handle: handle.clone(), prompt, db };
    closed_outside::end_reattach_leg(&host.db, &host, session_key, broker_says);
}

/// Arms the timer on a thread of its own: a pass reads and writes the database.
pub(super) fn start(app: Arc<App>, handle: Handle) {
    std::thread::Builder::new().name("stale-streams".into()).spawn(move || {
        let mut state = SweepState::default();
        loop {
            std::thread::sleep(std::time::Duration::from_millis(stale_tick_ms(STALE_CHECK_MS).max(1) as u64));
            if let Err(error) = pass(&app, &handle, &mut state) {
                eprintln!("[StaleStream] silent streams are not swept: {error}");
            }
        }
    }).expect("a thread starts");
}

pub(super) fn pass(app: &Arc<App>, handle: &Handle, state: &mut SweepState) -> Result<(), String> {
    let prompt = app.services.find::<PromptService>().ok_or("not wired: server-prompt::PromptService")?;
    let db = open_connection(app)?;
    let mut host = Host { app: app.clone(), handle: handle.clone(), prompt, db };
    run_stale_pass(&mut host, state, |session, streaming| set_turn(app, session, TurnSource::Route, streaming), || {});
    Ok(())
}
