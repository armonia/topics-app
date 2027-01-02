//! The streaming half of a chat turn: `server/routes/chat-stream-setup.ts`,
//! `chat-timers.ts`, `chat-handler.ts`, `chat-finalize.ts`, `chat-failure.ts`.
//!
//! Bun's closures over one `turn` object are one [`ChatStream`]: an
//! event-driven state machine. Provider events are its `on_*` methods, timers
//! are deadlines fired by [`ChatStream::advance`], and everything outside goes
//! through [`StreamPorts`].

mod drive;
mod failure;
mod finalize;
mod handler;
mod js;
mod late;
mod timers;

use std::sync::Arc;

use serde_json::{json, Value};

use crate::ports::{StreamPorts, TurnBody};
use js::{object, spread};

pub use drive::{drive_turn, next_of, sse_body, TurnMessage};
pub use handler::{ProviderEvent, ToolDone};

/// What the first half of the engine resolved before the stream starts.
#[derive(Debug, Clone, Default)]
pub struct TurnInput {
    pub session_key: String,
    pub topic: Option<Value>,
    /// The request body (`wokenSource`, `wokenLabel`, `processExit`, `resendOf`, `subagentResults`).
    pub body: Value,
    pub provider_name: String,
    pub override_model: Option<String>,
    pub spawned_model: Option<String>,
    pub explicit_provider: Option<String>,
    pub forced_global_provider: bool,
    pub global_orchestrator: bool,
    pub is_woken: bool,
    pub is_reattach: bool,
    pub resume_attempt: u32,
    pub dispatched: bool,
    pub board_agent_turn: bool,
    pub sent_by_person: bool,
    /// `isInternalRequest(req)`.
    pub internal_request: bool,
    pub idempotency_key: Value,
    /// Set by a provider that keeps the conversation itself.
    pub sent_epoch: Option<f64>,
    pub has_browser_service: bool,
    pub has_hooks: bool,
    pub native_child_chat: bool,
    /// `{projectPath, label}` when the turn took a "before" snapshot.
    pub checkpoint_mark: Option<Value>,
    pub workspace_dir: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum State {
    Streaming,
    SoftTimedOut,
    Finalized,
}

#[derive(Debug, Clone, Copy)]
pub struct Windows {
    pub soft_ms: i64,
    pub grace_ms: i64,
    pub hard_ms: i64,
}

impl Default for Windows {
    fn default() -> Self {
        Self { soft_ms: 60_000, grace_ms: 60_000, hard_ms: 30 * 60_000 }
    }
}

impl Windows {
    /// `TOPICS_STREAM_SOFT_MS` / `TOPICS_STREAM_GRACE_MS`, as Bun reads them.
    pub fn from_env() -> Self {
        let read = |name: &str, fallback: i64| {
            std::env::var(name).ok().and_then(|v| v.trim().parse::<f64>().ok()).filter(|v| *v != 0.0 && v.is_finite()).map_or(fallback, |v| v as i64)
        };
        let base = Self::default();
        Self { soft_ms: read("TOPICS_STREAM_SOFT_MS", base.soft_ms), grace_ms: read("TOPICS_STREAM_GRACE_MS", base.grace_ms), ..base }
    }
}

/// The `setTimeout`s left behind by the end of a turn.
pub(crate) enum Deferred {
    AfterTurn { goal_turn: Value, turn_error: bool },
    AttachMedia(Value),
    AutoBind(Value),
}

pub struct ChatStream {
    pub(crate) ports: Arc<dyn StreamPorts>,
    pub(crate) input: TurnInput,
    pub(crate) windows: Windows,
    pub(crate) topic: Option<Value>,
    pub(crate) state: State,

    pub(crate) request_start_ms: i64,
    pub(crate) turn_start_ms: i64,
    pub(crate) content: String,
    pub(crate) thinking: String,
    pub(crate) blocks: Vec<Value>,
    pub(crate) blocks_bytes: usize,
    pub(crate) localhost_carry: String,
    pub(crate) last_broadcast: String,
    pub(crate) chunk_count: u64,
    pub(crate) last_save_chunk: u64,
    pub(crate) tracked: Vec<String>,
    pub(crate) executing: Vec<String>,
    /// Browser tools the route runs for a provider that cannot, not answered yet.
    pub(crate) route_tools: Vec<String>,
    pub(crate) tools_started: u64,
    pub(crate) signals_exec_start: bool,
    pub(crate) retry_announced: bool,
    pub(crate) compacted_this_turn: bool,
    pub(crate) answered_as_command: bool,
    pub(crate) inherits_open_compaction: bool,
    pub(crate) post_compaction_filled: bool,
    pub(crate) last_context_used: f64,
    pub(crate) soft_timed_out_at: Option<i64>,
    pub(crate) inline_mark_open: bool,

    pub(crate) row_id: String,
    /// When the row was born, epoch milliseconds: what its usage is priced at.
    pub(crate) row_born_ms: i64,
    pub(crate) row_parent: Option<String>,
    pub(crate) reused_row: bool,
    pub(crate) snapshot: Option<Value>,
    pub(crate) adopted_times: Option<Value>,
    pub(crate) turn_id: Option<String>,

    pub(crate) live: Value,
    pub(crate) live_calls: Vec<Value>,
    pub(crate) live_model: Option<String>,
    /// `usagePromptTokens`, `usageCompletionTokens`, `costCents`, `usageModel`, cache shares.
    pub(crate) usage: Value,
    pub(crate) checkpoint_mark: Option<Value>,

    pub(crate) soft_timer: Option<i64>,
    pub(crate) grace_timer: Option<i64>,
    pub(crate) hard_timer: Option<i64>,
    /// Arming order, to fire timers due at the same instant as Bun does.
    pub(crate) timer_order: [u64; 3],
    pub(crate) deferred: Vec<(i64, u64, Deferred)>,
    pub(crate) sequence: u64,
    pub(crate) client_closed: bool,
    pub(crate) pending_hook: Option<PendingHook>,
    pub(crate) late: late::LateAnswer,
}

pub(crate) struct PendingHook {
    pub(crate) chain_length: Value,
    pub(crate) turn_last_row_id: Value,
    pub(crate) goal_turn: Value,
    pub(crate) turn_error: bool,
    /// The report waits and nothing is pinned: the continuation asks for it.
    pub(crate) ask_to_pin: bool,
}

/// `SAVE_INTERVAL` of the setup.
pub(crate) const SAVE_INTERVAL: u64 = 10;

impl ChatStream {
    /// `setupTurnStream`, then `createStreamHandler` and `armTurnTimers`.
    pub fn start(ports: Arc<dyn StreamPorts>, input: TurnInput, windows: Windows) -> Self {
        let now = ports.now_ms();
        let topic = input.topic.clone();
        let mut turn = ChatStream {
            signals_exec_start: ports.provider_has_capability("tool-phases"),
            ports,
            windows,
            topic,
            state: State::Streaming,
            request_start_ms: now,
            turn_start_ms: now,
            content: String::new(),
            thinking: String::new(),
            blocks: Vec::new(),
            blocks_bytes: 0,
            localhost_carry: String::new(),
            last_broadcast: String::new(),
            chunk_count: 0,
            last_save_chunk: 0,
            tracked: Vec::new(),
            executing: Vec::new(),
            route_tools: Vec::new(),
            tools_started: 0,
            retry_announced: false,
            compacted_this_turn: false,
            answered_as_command: false,
            inherits_open_compaction: false,
            post_compaction_filled: false,
            last_context_used: -1.0,
            soft_timed_out_at: None,
            inline_mark_open: true,
            row_id: String::new(),
            row_born_ms: now,
            row_parent: None,
            reused_row: false,
            snapshot: None,
            adopted_times: None,
            turn_id: None,
            live: Value::Null,
            live_calls: Vec::new(),
            live_model: None,
            usage: json!({}),
            checkpoint_mark: input.checkpoint_mark.clone(),
            soft_timer: None,
            grace_timer: None,
            hard_timer: None,
            timer_order: [0; 3],
            deferred: Vec::new(),
            sequence: 0,
            client_closed: false,
            pending_hook: None,
            late: late::LateAnswer::default(),
            input,
        };
        turn.setup();
        turn.arm_initial_timers();
        turn
    }

    fn setup(&mut self) {
        let ports = self.ports.clone();
        let session_key = self.input.session_key.clone();
        // A `run_command` wake names its command (BGVIS-07).
        self.blocks = if self.input.is_woken {
            let body = &self.input.body;
            let source = if body["wokenSource"].is_null() { &body["wokenLabel"] } else { &body["wokenSource"] };
            ports.woken_banner(source)
        } else {
            ports.command_wake_banner(&self.input.body["processExit"])
        };
        if self.input.resume_attempt > 0 {
            self.blocks.push(json!({ "kind": "ripreso", "attempt": self.input.resume_attempt }));
        }
        self.live = ports.empty_turn_usage();
        self.inherits_open_compaction = ports.open_compaction(&session_key);
        ports.register_body_flush(&session_key);
        // A row the boot sweep kept open belongs to nobody once a new turn is accepted.
        if !self.input.is_reattach && !ports.is_streaming(&session_key) {
            ports.close_kept_partials(&session_key);
        }
        let kind = if self.input.is_reattach { "reattach" } else if self.input.is_woken { "woken" } else { "new" };
        let row = ports.open_partial_row(&session_key, kind);
        self.row_id = row["id"].as_str().unwrap_or_default().to_string();
        if let Some(born) = row["timestamp"].as_i64().filter(|born| *born > 0) {
            self.row_born_ms = born;
        }
        self.row_parent = row["parentId"].as_str().map(str::to_string);
        self.reused_row = self.input.is_reattach && js::truthy(&row["reusedBody"]);
        self.snapshot = if self.reused_row { ports.read_row_body(&self.row_id) } else { None };
        // On a reattach the turn did not start now: the row carries its birth.
        if self.input.is_reattach {
            if let Some(born) = row["timestamp"].as_i64().filter(|born| *born > 0 && *born <= ports.now_ms()) {
                self.turn_start_ms = born;
            }
        }
        let survives = ports.turn_survives_restart(ports.provider_survives_restart(), self.input.dispatched);
        ports.start_stream(&session_key, &self.row_id, survives, ports.provider_survives_restart());
        if let Some(snapshot) = &self.snapshot {
            ports.open_replay(&session_key, &self.row_id, snapshot, &self.blocks);
        }
        self.turn_id = self.row_parent.clone();
        if let Some(turn_id) = self.turn_id.as_deref().filter(|id| !id.is_empty()) {
            let by_person = self.input.sent_by_person && !self.input.internal_request;
            ports.record_turn_start(&session_key, turn_id, by_person, &self.input.idempotency_key);
        }
        ports.start_turn_attention(self.topic.as_ref(), self.input.board_agent_turn);
        let banners = (self.input.is_woken || js::truthy(&self.input.body["processExit"]))
            .then(|| Value::Array(self.blocks.iter().filter(|b| b["kind"] == "woken").cloned().collect()));
        ports.broadcast_all(object([
            ("type", json!("stream:start")),
            ("sessionKey", json!(session_key)),
            ("topicId", self.topic_id_value()),
            ("messageId", json!(self.row_id)),
            ("reattached", if self.reused_row { json!(true) } else { Value::Null }),
            ("resumedBy", if self.input.resume_attempt > 0 { json!("server") } else { Value::Null }),
            ("banners", banners.unwrap_or(Value::Null)),
        ]));
        // A turn the machine woke has nobody in front of it (SUBAGENT-33).
        let resend_of = self.input.body["resendOf"].as_str().map(str::to_string);
        let from_wake = ports.is_automatic_wake(&self.input.body)
            || ((self.input.resume_attempt > 0 || resend_of.is_some() || self.input.is_reattach || ports.is_nudge(&self.input.body))
                && ports.answers_wake_row(&session_key, resend_of.as_deref()));
        if from_wake && !self.input.board_agent_turn && !ports.board_owns_session(&session_key) {
            ports.set_stream_unattended(&session_key);
        }
        self.sse(json!({ "turn": { "messageId": self.row_id } }).to_string());
    }

    /// The row of the turn.
    pub fn row_id(&self) -> &str {
        &self.row_id
    }

    pub fn finalized(&self) -> bool {
        self.state == State::Finalized
    }

    /// The timeline, for a route that reads or writes a tool of the live turn.
    pub fn blocks(&self) -> &[Value] {
        &self.blocks
    }

    /// What `replayedBlocks` of the live stream gives on a re-adoption.
    pub fn replayed_blocks(&self) -> Option<Value> {
        self.reused_row.then(|| self.ports.replayed_view(self.snapshot.as_ref(), &self.blocks))
    }

    pub(crate) fn topic_id(&self) -> Option<&str> {
        self.topic.as_ref().and_then(|t| t["id"].as_str())
    }

    pub(crate) fn topic_id_value(&self) -> Value {
        self.topic.as_ref().map_or(Value::Null, |t| t["id"].clone())
    }

    pub(crate) fn frame<const N: usize>(&self, kind: &str, rest: [(&str, Value); N]) -> Value {
        let mut frame = object([("type", json!(kind)), ("sessionKey", json!(self.input.session_key)), ("topicId", self.topic_id_value())]);
        spread(&mut frame, &object(rest));
        frame
    }

    /// `quotaPct` of a frame's figures, `Null` when it cannot be told.
    pub(crate) fn quota_of(&self, figures: &Value) -> Value {
        let provider = self.topic.as_ref().and_then(|t| t["provider"].as_str());
        self.ports.quota_pct(figures, provider).map_or(Value::Null, |pct| json!(pct))
    }

    /// `broadcastStreamToTopic`.
    pub(crate) fn to_topic(&self, frame: Value) {
        match self.topic_id().filter(|id| !id.is_empty()) {
            Some(id) => self.ports.broadcast_topic(id, frame),
            None => self.ports.broadcast_all(frame),
        }
    }

    pub(crate) fn row_of_frame(&self) -> Value {
        object([("messageId", json!(self.row_id)), ("late", if self.finalized() { json!(true) } else { Value::Null })])
    }

    /// Once the turn is closed every frame names its row.
    pub(crate) fn turn_frame(&self, mut frame: Value) {
        if self.finalized() {
            spread(&mut frame, &self.row_of_frame());
        }
        self.to_topic(frame);
    }

    pub(crate) fn sse(&mut self, data: String) {
        if !self.client_closed {
            self.ports.sse(&data);
        }
    }

    pub(crate) fn close_client(&mut self) {
        self.ports.stop_ping();
        if !self.client_closed {
            self.client_closed = true;
            self.ports.close_client();
        }
    }

    /// The window that sent the message went away: nothing more is written to it.
    pub fn client_disconnected(&mut self) {
        self.client_closed = true;
    }

    pub(crate) fn write_turn_end(&mut self, info: Option<&Value>) {
        let Some(info) = info else { return };
        if info["end"] == "end_turn" {
            return;
        }
        let cause = if js::truthy(&info["cause"]) { info["cause"].clone() } else { Value::Null };
        self.sse(json!({ "turn": object([("end", info["end"].clone()), ("cause", cause)]) }).to_string());
    }

    pub(crate) fn tool_result_sse(&mut self, result: Value) {
        self.sse(json!({ "choices": [{ "index": 0, "delta": { "tool_result": result } }] }).to_string());
    }

    /// The SSE twin of a `stream:tool_call` frame (CHAT-TOOL-10).
    pub(crate) fn tool_call_sse(&mut self, call: &Value) {
        let args = if call["args"].is_null() { json!({}) } else { call["args"].clone() };
        let mut wire = object([
            ("id", call["id"].clone()),
            ("function", object([("name", call["name"].clone()), ("arguments", json!(topics_server_core::js::stringify(&args)))])),
            ("contentOffset", call["contentOffset"].clone()),
        ]);
        spread(
            &mut wire,
            &object([
                ("status", keep_truthy(&call["status"])),
                ("startedAt", if call["startedAt"].is_number() { call["startedAt"].clone() } else { Value::Null }),
                ("detail", keep_truthy(&call["detail"])),
                ("inputStreaming", if call["inputStreaming"].is_boolean() { call["inputStreaming"].clone() } else { Value::Null }),
                ("userInputSchema", if call["status"] == "waiting_for_input" { keep_truthy(&call["userInputSchema"]) } else { Value::Null }),
            ]),
        );
        self.sse(json!({ "choices": [{ "index": 0, "delta": { "tool_calls": [wire] } }] }).to_string());
    }

    pub(crate) fn append_text(&mut self, kind: &str, delta: &str) {
        if delta.is_empty() {
            return;
        }
        self.blocks_bytes += js::len(delta);
        if let Some(last) = self.blocks.last_mut().filter(|b| b["kind"] == kind) {
            if let Some(Value::String(text)) = last.get_mut("text") {
                text.push_str(delta);
                return;
            }
        }
        self.blocks.push(json!({ "kind": kind, "text": delta }));
    }

    pub(crate) fn persist(&mut self, with_text: bool, force: bool) {
        self.ports.persist_body(
            TurnBody {
                session_key: &self.input.session_key,
                row_id: &self.row_id,
                blocks: &self.blocks,
                content: &self.content,
                thinking: &self.thinking,
                tracked_tools: self.tracked.len(),
                reattach_snapshot: self.snapshot.as_ref(),
            },
            with_text,
            self.blocks_bytes,
            force,
        );
    }

    /// A finalized turn has no write budget left: what still arrives is written now.
    pub(crate) fn persist_blocks(&mut self, force: bool) {
        let force = force || (self.finalized() && !self.late.open);
        self.persist(false, force);
    }

    pub(crate) fn append_tool_block(&mut self, call: Value) {
        self.blocks_bytes += js::len(&topics_server_core::js::stringify(&call));
        self.blocks.push(json!({ "kind": "tool", "toolCall": call }));
        self.persist_blocks(false);
    }

    /// `updateBlockTool`: a `Null` in the patch removes the key.
    pub fn update_block_tool(&mut self, id: &str, patch: Value) {
        let Some(block) = self.blocks.iter_mut().find(|b| b["kind"] == "tool" && b["toolCall"]["id"] == id) else { return };
        spread(&mut block["toolCall"], &patch);
        let written = object_of(&patch);
        self.blocks_bytes += js::len(&topics_server_core::js::stringify(&written));
        // A tool that stops to ask is written now.
        let asking = self.ports.is_awaiting_human(patch["status"].as_str());
        self.persist_blocks(asking);
    }

    pub(crate) fn find_tool_call(&self, id: &str) -> Option<&Value> {
        self.blocks.iter().rev().find(|b| b["kind"] == "tool" && b["toolCall"]["id"] == id).map(|b| &b["toolCall"])
    }

    /// The times a tool was first given win (CHAT-TOOL-12).
    pub(crate) fn prior_tool_times(&mut self, id: &str) -> Value {
        let on_timeline = self.find_tool_call(id).cloned();
        if self.adopted_times.is_none() {
            self.adopted_times = Some(match &self.snapshot {
                Some(row) => self.ports.tool_times_of_row(&row["blocksJson"], &row["toolCallsJson"]),
                None => json!({}),
            });
        }
        let adopted = self.adopted_times.as_ref().and_then(|times| times.get(id));
        self.ports.first_times(on_timeline.as_ref(), adopted)
    }
}

fn keep_truthy(value: &Value) -> Value {
    if js::truthy(value) {
        value.clone()
    } else {
        Value::Null
    }
}

/// A patch as `JSON.stringify` sees it: no `undefined` keys.
fn object_of(patch: &Value) -> Value {
    let mut out = json!({});
    spread(&mut out, patch);
    out
}
