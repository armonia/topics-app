//! Everything this crate needs from the rest of the server: the wiring implements
//! these traits, the tests implement fakes.

use std::future::Future;
use std::pin::Pin;
use topics_server_core::rusqlite::types::Value as Sql;
use crate::goal_continuation::{LoopAction, LoopCounters, Resend, TurnEnd};
use topics_server_core::rusqlite::{self, types::Value as SqlValue, Connection};
use serde_json::{Map, Value};
use crate::browser_bridge::Announce;
use crate::outbound::CardComment;

// --- context ---

// --- `utils.rs` --------------------------------------------------------------

/// What reading a topic needs from the chat entry.
pub trait TopicPorts {
    /// `listGlobalOrchestratorTopicIds`.
    fn global_orchestrator_topic_ids(&self, db: &topics_server_core::rusqlite::Connection) -> topics_server_core::rusqlite::Result<Vec<String>>;
    /// `limitedChatKeys`: session keys of the chats born with a list of tools.
    fn limited_chat_keys(&self, db: &topics_server_core::rusqlite::Connection) -> topics_server_core::rusqlite::Result<Vec<String>>;
    /// `readChatTools`.
    fn chat_tools(&self, db: &topics_server_core::rusqlite::Connection, session_key: &str) -> topics_server_core::rusqlite::Result<Option<Vec<String>>>;
}

/// The boundary of project paths, owned by the system and worktree entries.
pub trait ProjectDirPorts {
    /// `knownProjectDirs`: the real folders allowed, and the raw paths the sources gave.
    fn known_project_dirs(&self) -> (Vec<std::path::PathBuf>, Vec<String>);
    /// The folder of a worktree whose status is `ready`.
    fn ready_worktree_path(&self, worktree_id: &str) -> Option<String>;
}

/// What the choice of who receives a frame asks to others (sockets, grants,
/// project visibility, attention). A client is the data of one socket.
pub trait FanoutPorts {
    /// `isGuestSocketData`, after `refreshSocketPrincipal`.
    fn is_guest(&self, client: &crate::utils::fanout::Client) -> bool;
    fn may_receive_frame(&self, client: &crate::utils::fanout::Client, message: &serde_json::Value) -> bool;
    fn may_read_topic(&self, client: &crate::utils::fanout::Client, topic_id: &str) -> bool;
    /// `clientReceivesTopicDelta`.
    fn receives_topic_delta(&self, client: &crate::utils::fanout::Client, topic_id: &str) -> bool;
    /// Is this frame type of class `topic` in `OUTBOUND_FRAME_CLASSES`?
    fn is_topic_frame(&self, frame_type: &str) -> bool;
    /// `getTopicBySessionKey(..)?.id` (`utils::topics::topic_by_session_key`).
    fn topic_id_of_session(&self, session_key: &str) -> Option<String>;
    /// `presentGlobalOrchestratorTopic`: the changed topic, `None` when it stays as it is.
    fn present_topic(&self, topic: &serde_json::Value) -> Option<serde_json::Value>;
    /// `withMediaSizes` (module `media_size` of this crate).
    fn with_media_sizes(&self, message: serde_json::Value) -> serde_json::Value;
    /// `observeCardFrame`.
    fn observe_card_frame(&self, card: &serde_json::Value);
    /// `noteExternalWaitFrame`.
    fn note_external_wait_frame(&self, message: &serde_json::Value);
    /// `streamActionFeed.observe`.
    fn observe_stream_action(&self, observation: serde_json::Value);
    /// `osservatoreDaDispositivo`: who a device is, opaque to this crate.
    fn observer_of_device(&self, device_id: Option<&str>) -> serde_json::Value;
    /// `envelopeProgettoPer`: the project frame, or the retraction.
    fn project_envelope(&self, observer: &serde_json::Value, frame_type: &str, project: &serde_json::Value) -> serde_json::Value;
    /// `vedeProgetto`.
    fn sees_project(&self, observer: &serde_json::Value, project: &serde_json::Value) -> bool;
}

/// What the transcript search and the attention lookups ask to others.
pub trait TranscriptPorts {
    /// `readTranscriptJsonl`: the text of a transcript, compressed or not.
    fn read_transcript_jsonl(&self, path: &std::path::Path) -> Option<String>;
}

/// `isTopicSilenced(topic, readMutedProjects(db))`.
pub trait SilencePorts {
    fn is_topic_silenced(&self, db: &topics_server_core::rusqlite::Connection, topic: Option<&serde_json::Value>) -> bool;
}

/// The completion line of a request and the register of card actions.
pub trait RequestLogPorts {
    fn http_log_line(&self, at_ms: i64, method: &str, path: &str, status: u16, took_ms: i64) -> Option<String>;
    fn record_card_request(&self, method: &str, path: &str, status: u16, at_ms: i64);
}

// --- goals ---

/// A future of a port, so the traits stay usable as `dyn`.
pub type PortFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// `shared/message-blob.ts` and `shared/prompt-number.ts`.
pub trait RowCodec: Send + Sync {
    /// A compressed `messages` column back to text (zstd).
    fn decompress(&self, blob: &[u8]) -> Result<String, String>;
    /// `MACHINE_ROW_KINDS`.
    fn machine_row_kinds(&self) -> Vec<String>;
}

/// `decodeCol`.
pub fn decode_column(codec: &dyn RowCodec, column: &Sql) -> Result<Option<String>, String> {
    Ok(match column {
        Sql::Null => None,
        Sql::Text(s) => Some(s.clone()),
        Sql::Integer(n) => Some(n.to_string()),
        Sql::Real(n) => Some(topics_server_core::js::number(*n)),
        Sql::Blob(b) => Some(codec.decompress(b)?),
    })
}

/// `server/lib/question-outlives-asker.ts`.
pub trait QuestionText: Send + Sync {
    /// `answerAsNextMessage(questionTexts(call), answersOf(call.userResponse))`;
    /// `None` when the stored response is not an answer to questions.
    fn answer_message(&self, call: &Value) -> Option<String>;
}

/// What the chat route answered. `code` is the `code` field of its JSON body.
#[derive(Debug, Clone)]
pub struct RouteReply {
    pub status: u16,
    pub code: Option<String>,
}

/// The answer relay's view of the server.
pub trait RelayHost: Send + Sync {
    fn is_busy(&self, session_key: &str) -> bool;
    /// `POST /api/chat`; a 2xx means the route runs the turn and drains its stream.
    fn post_chat(&self, body: Value) -> PortFuture<'_, Result<Option<RouteReply>, String>>;
    /// The model has the answer: the row stops owing it.
    fn settle(&self, owed: &crate::answer_relay::OwedAnswer);
    fn now_ms(&self) -> i64;
    /// Calls `AnswerRelay::on_timer(session_key)` after `ms`.
    fn set_timer(&self, session_key: &str, ms: i64) -> u64;
    fn clear_timer(&self, timer: u64);
    fn log(&self, line: &str);
}

/// The door back into the chat route for a `turn-end` hook
/// (`GoalContinuation::resend` is one implementation).
pub trait HookResend: Send + Sync {
    fn resend<'a>(&'a self, session_key: &'a str, text: &'a str, attempt: usize, mark: &'a str, asked_by: Option<Value>) -> PortFuture<'a, Result<(), String>>;
    fn log(&self, line: &str);
}

/// The pure rules of the goal loop (`server/services/goal-loop.ts`).
pub trait GoalRules: Send + Sync {
    fn turn_can_continue(&self, turn: &TurnEnd, goal: Option<&Value>) -> bool;
    /// `resume`, `stop` or `none`.
    fn tool_budget_resume_step(&self, turn: &TurnEnd, resumed_already: bool) -> String;
    fn goal_loop_step(&self, verdict: Option<&str>, counters: &LoopCounters, used_tools: bool) -> (LoopAction, LoopCounters);
    fn parse_verdict(&self, answer: &str) -> Option<String>;
    fn judge_prompt(&self, goal: &str, steps: &[Value], last_assistant_text: &str) -> String;
    fn nudge_text(&self, goal: &str, background_still_running: bool) -> String;
    fn stop_notice(&self, action: &LoopAction, goal: &str) -> Option<String>;
    fn tool_budget_resume_text(&self) -> String;
    /// `toolBudgetStopNotice(MAX_ITERATIONS)`.
    fn tool_budget_stop_notice(&self) -> String;
}

/// The goal loop's view of the server.
pub trait GoalHost: Send + Sync {
    /// A one-shot completion on the cheapest model of the topic's provider.
    fn judge<'a>(&'a self, prompt: &'a str, turn: &'a TurnEnd) -> PortFuture<'a, Result<String, String>>;
    /// Posts `continuation_body` to the chat route and resolves when that turn
    /// is over, with `continuation_outcome` of its answer. `Ok` with no route yet.
    fn resend(&self, resend: Resend) -> PortFuture<'_, Result<(), String>>;
    fn broadcast(&self, frame: Value);
    /// Writes an assistant row under the session's last one; its id. Writer of `messages`.
    fn append_assistant_notice<'a>(&'a self, session_key: &'a str, content: &'a str, blocks_json: &'a str) -> PortFuture<'a, Result<String, String>>;
    /// `insertRestartNotification` and its frame.
    fn write_restart_notice<'a>(&'a self, topic_id: &'a str, session_key: &'a str, text: &'a str) -> PortFuture<'a, Result<(), String>>;
    fn is_busy(&self, session_key: &str) -> bool;
    /// Provider, commands, sub-agents or a card still working for the session.
    fn background_work(&self, session_key: &str) -> bool;
    /// A task just reported and a wake is about to start.
    fn wake_queued(&self, session_key: &str) -> bool;
    /// A `wait_for_pr` or `wait_for_local` of the session is open and not expired.
    fn declared_wait(&self, session_key: &str) -> bool;
    /// `turnGateForTopic` for a `goal-nudge`.
    fn gate_allows(&self, topic_id: &str) -> bool;
    fn project_of_topic(&self, topic_id: &str) -> Option<String>;
    /// Calls `GoalContinuation::resume_held(key)` on "Continua".
    fn hold_until_resumed(&self, project_id: &str, key: &str);
    /// `stoppedSubagentChat`.
    fn stopped_subagent_chat(&self, topic_id: &str) -> bool;
    /// `(topic id, archived)`.
    fn topic_of_session(&self, session_key: &str) -> Option<(String, bool)>;
    /// The content of the last assistant row without a machine mark (`rowsBack`).
    fn last_assistant_words(&self, session_key: &str) -> Result<Option<String>, String>;
    fn has_open_question(&self, session_key: &str) -> bool;
    fn now_ms(&self) -> i64;
    /// Calls `GoalContinuation::check_in(session_key)` after `ms`.
    fn set_timer(&self, session_key: &str, ms: i64) -> u64;
    fn clear_timer(&self, timer: u64);
    fn log(&self, line: &str);
}

/// The panel of a held message, as the row carries it.
#[derive(Debug, Clone, PartialEq)]
pub struct PanelRef {
    pub tool_call_id: String,
    pub row_id: Option<String>,
    pub question: Option<String>,
}

/// The saving hold's view of the server.
pub trait SavingHoldHost: Send + Sync {
    fn now_ms(&self) -> i64;
    /// The chat's folder.
    fn folder_of(&self, session_key: &str) -> Result<Option<String>, String>;
    /// `savingVerdict` of `server/lib/saving-phase.ts`: `(until, label)` while the chat is held.
    fn saving_verdict(&self, folder: Option<&str>, now_ms: i64) -> Result<Option<(i64, String)>, String>;
    /// `isConfirmWord`.
    fn is_confirm_word(&self, text: Option<&str>) -> bool;
    /// Writes the person's row under its send key; its id.
    fn store_user_row(&self, session_key: &str, text: &str, client_message_id: Option<&str>, author: Option<&Value>) -> Result<Option<String>, String>;
    /// Writes the assistant row that carries the panel; its id.
    fn paint_panel(&self, session_key: &str, call: &Value) -> Result<Option<String>, String>;
    fn settle_panel(&self, session_key: &str, panel: &PanelRef, answer: &str) -> Result<(), String>;
    /// Sends a held body through the chat route; resolves when its turn is over.
    fn resend<'a>(&'a self, session_key: &'a str, body_json: &'a str) -> PortFuture<'a, Result<(), String>>;
    /// `writeFileAtomic`, folders included.
    fn write_state_file(&self, path: &std::path::Path, content: &str) -> Result<(), String>;
    /// Calls `SavingHold::on_timer(session_key)` after `ms`.
    fn set_timer(&self, session_key: &str, ms: i64) -> u64;
    fn clear_timer(&self, timer: u64);
    fn log(&self, line: &str);
}

/// What the chat route answered to a wake; `stream` is the handle of its body.
#[derive(Debug, Clone)]
pub struct WakeReply {
    pub status: u16,
    pub code: Option<String>,
    pub stream: Option<u64>,
}

/// The sub-agent wake's view of the server.
pub trait WakeHost: Send + Sync {
    fn post_chat(&self, body: Value) -> PortFuture<'_, Result<Option<WakeReply>, String>>;
    /// Reads the stream for up to `poll_ms`; `true` when it has ended.
    fn wait_stream(&self, stream: u64, poll_ms: i64) -> PortFuture<'_, bool>;
    fn cancel_stream(&self, stream: u64);
    fn is_busy(&self, session_key: &str) -> bool;
    /// `wake`, `wait` (provider held) or `row` (never wake this one).
    fn can_wake(&self, session_key: &str, subagent_id: &str) -> String;
    /// Does this child still wait for something of its own, or is its next turn open?
    fn child_at_work(&self, subagent_id: &str) -> bool;
    /// The project of the chat when its quota brake is on.
    fn paused_project(&self, session_key: &str) -> Option<String>;
    /// The machine ceiling on turns: takes a place for the wake of this chat, or
    /// spends the credit of a child that already waited its turn.
    fn take_place(&self, _session_key: &str) -> bool {
        true
    }
    /// Resolves when the chat's wake may start.
    fn wait_place<'a>(&'a self, _session_key: &'a str) -> PortFuture<'a, ()> {
        Box::pin(async {})
    }
    /// Calls `SubagentWake::resume_parked` on "Continua".
    fn hold_until_resumed(&self, project_id: &str, key: &str);
    /// The fallback: the result as a plain row in the parent chat.
    fn write_row(&self, request: u64) -> Result<(), String>;
    /// The result reached the chat: its durable copy can go.
    fn settle(&self, request: u64) -> Result<(), String>;
    /// Persists `rowWritten` on the durable copy.
    fn note_row_written(&self, request: u64) -> Result<(), String>;
    /// `formatSubAgentExitBody({outcome, childId}, "en")`.
    fn exit_body(&self, result: &Value) -> String;
    /// `resultKey`.
    fn result_key(&self, result: &Value) -> String;
    /// `textNamesNotedCard`.
    fn names_noted_card(&self, session_key: &str, text: &str, max_pending_ms: i64, delivered_grace_ms: i64, now_ms: i64) -> bool;
    /// `wakeDeadline` over `(queued at, urgent)`.
    fn wake_deadline(&self, entries: &[(i64, bool)], urgent_ms: i64, quiet_ms: i64, max_ms: i64) -> Option<i64>;
    fn calm_wake_quiet_ms(&self) -> i64;
    fn calm_wake_max_ms(&self) -> i64;
    fn now_ms(&self) -> i64;
    fn sleep(&self, ms: i64) -> PortFuture<'_, ()>;
    fn log(&self, line: &str);
}

// --- results ---

/// `shared/message-blob.ts`: how the heavy columns of `messages` are stored.
pub trait ColumnCodec {
    /// `encodeCol`: the column value of this JSON text (plain, or a zstd blob).
    fn encode(&self, text: &str) -> SqlValue;
    /// `decodeCol`: the text of a column; `None` for NULL, `Err` for a corrupt blob.
    fn decode(&self, value: &SqlValue) -> Result<Option<String>, String>;
    /// `encodesAsBlob`.
    fn encodes_as_blob(&self, text: &str) -> bool;
    /// `MACHINE_MARKS`: the texts of the rows that are never rewritten.
    fn machine_marks(&self) -> Vec<String>;
}

/// `shared/tool-call-detail.ts`.
pub trait DetailSchema {
    /// `parseToolCallDetail`: the accepted detail, unknown keys dropped; `None` when rejected.
    fn parse(&self, detail: &Value) -> Option<Value>;
}

/// The wire and storage rules of `shared/lean-tool-call.ts` and `server/lib/secret-redaction.ts`.
pub trait BlockRules {
    /// `leanBlocks`.
    fn lean_blocks(&self, blocks: &[Value]) -> Vec<Value>;
    /// `redactDeep`.
    fn redact_deep(&self, blocks: Vec<Value>) -> Vec<Value>;
    /// `containsSameString`.
    fn contains_same_string(&self, value: &Value, needle: &str) -> bool;
}

/// `server/lib/warn-throttled.ts`.
pub trait Warnings {
    fn warn_throttled(&self, key: &str, message: &str);
}

/// `server/services/image-shape.ts`.
pub trait ImageShapes {
    fn shape(&self, file: &str) -> Option<ImageShape>;
}

/// The part of `ImageShape` that is read here.
#[derive(Debug, Clone, PartialEq)]
pub struct ImageShape {
    pub width: f64,
    pub height: f64,
    pub vector: bool,
    /// `png`, `jpeg`, `gif` or `webp`.
    pub format: Option<String>,
}

/// The `/api/media` allowlist (`isPathAllowed` of `server/utils.ts`).
pub trait MediaPaths {
    fn is_path_allowed(&self, file: &str) -> bool;
}

/// What closing a row from outside needs from the chat and shared entries.
pub trait ClosedOutsidePorts {
    /// `timelineWithInterruptedVerdict` (`lib/interrupted-turn-block.ts`);
    /// `interruption` is `{text, cause, at}`.
    fn timeline_with_interrupted_verdict(&self, blocks: Option<&Value>, interruption: &Value) -> Option<Vec<Value>>;
    /// `spiegaTurnoTroncato` (`lib/turno-troncato.ts`).
    fn explain_cut_turn(&self, db: &Connection, session_key: &str);
    /// The id of the topic of a session (`getTopicBySessionKey`).
    fn topic_id_of_session(&self, session_key: &str) -> Option<String>;
    /// `threadChangedFrame` (`lib/boot-partial-sweep.ts`).
    fn thread_changed_frame(&self, topic_id: &str, session_key: &str) -> Value;
    /// `broadcastToAll`.
    fn broadcast_to_all(&self, frame: Value);
}

/// A write that can be run again.
pub type Write = Box<dyn FnMut(&Connection) -> rusqlite::Result<()> + Send>;

/// `writeWhenFree` (`server/lib/sqlite-busy.ts`): runs `write` now and, on a busy database, again later.
pub trait BusyWrites {
    fn write_when_free(&self, label: &str, write: Write);
}

/// `server/lib/abort-cause.ts`.
pub trait AbortCauses {
    /// `isMachineStop(cause) ? machineStopToolError(cause) : null`.
    fn machine_stop_tool_error(&self, cause: &str) -> Option<String>;
}

/// The topic reads of `server/utils.ts` behind the project listing rule.
pub trait ProjectTopics {
    fn topic_ids_in_project(&self, project_path: &str) -> Vec<String>;
    fn topic_by_id(&self, id: &str) -> Option<Value>;
}

/// The unread counter and its announcement.
pub trait Unread {
    fn is_archived(&self, topic_id: &str) -> Result<bool, String>;
    fn bump_unread(&self, topic_id: &str) -> Result<(), String>;
    fn announce(&self, topic_id: &str) -> Result<(), String>;
}

/// `projectPanesKey` (`shared/project-keys.ts`).
pub trait ProjectKeys {
    fn project_panes_key(&self, project_dir: &str) -> String;
}

// --- routes ---

// --- routes and commands (fork "routes") -------------------------------------




/// A request as a library handler takes it.
#[derive(Debug, Clone, Default)]
pub struct Request {
    pub method: String,
    /// `url.pathname`, still percent-encoded.
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

/// `ctx.json(body, status)`.
#[derive(Debug, Clone, PartialEq)]
pub struct RouteAnswer {
    pub status: u16,
    pub body: Value,
}

/// An error Bun's router does not catch: the server answers it, not the route.
#[derive(Debug, Clone, PartialEq)]
pub struct Thrown(pub String);

/// JavaScript truthiness of a JSON value.
pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `decodeURIComponent`, which throws on a broken escape.
pub fn decode_uri_component(text: &str) -> Result<String, Thrown> {
    let broken = || Thrown("URI error".into());
    let mut bytes = text.bytes();
    let mut out = Vec::with_capacity(text.len());
    while let Some(byte) = bytes.next() {
        if byte != b'%' {
            out.push(byte);
            continue;
        }
        let digit = |b: Option<u8>| b.and_then(|b| char::from(b).to_digit(16)).ok_or_else(broken);
        let (high, low) = (digit(bytes.next())?, digit(bytes.next())?);
        out.push((high * 16 + low) as u8);
    }
    String::from_utf8(out).map_err(|_| broken())
}

/// `ctx.matchRoute`: the decoded parameters in the order of the pattern.
pub fn match_route(path: &str, pattern: &str) -> Result<Option<Vec<String>>, Thrown> {
    let wanted: Vec<&str> = pattern.split('/').collect();
    let given: Vec<&str> = path.split('/').collect();
    if wanted.len() != given.len() {
        return Ok(None);
    }
    let mut params = Vec::new();
    for (want, got) in wanted.into_iter().zip(given) {
        if want.starts_with(':') {
            params.push(decode_uri_component(got)?);
        } else if want != got {
            return Ok(None);
        }
    }
    Ok(Some(params))
}

/// `claude-pane-args.ts`.
pub trait PaneHost {
    fn agent_system_prompt(&self) -> String;
    fn pane_settings(&self) -> Value;
    fn launch_args(&self, launch: &Value) -> Vec<String>;
}

/// The spec `createBinResolver` takes (`cli-bin.ts`).
#[derive(Debug, Clone, PartialEq)]
pub struct CliBinSpec {
    pub agent_id: &'static str,
    pub binary: &'static str,
    pub env_var: &'static str,
    pub windows_dirs: Vec<String>,
    pub posix_paths: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct CommandFile {
    pub name: String,
    pub file: String,
    pub kind: String,
}

/// `engineCommandsFor`: the commands an engine announced and where they were seen.
#[derive(Debug, Clone)]
pub struct EngineList {
    pub commands: Vec<Value>,
    pub from: String,
}

/// `slash-command-source.ts` and `native-parity.ts`.
pub trait SlashHost {
    fn command_files(&self, home: &str, cwd: &str) -> Vec<CommandFile>;
    fn disabled_skills(&self, home: &str, cwd: &str) -> std::collections::HashSet<String>;
    fn engine_commands(&self, session_key: Option<&str>, provider: &str, project_path: Option<&str>) -> Option<EngineList>;
    /// Name and description of each skill of Topics' native engine.
    fn native_skills(&self, home: &str, cwd: &str) -> Vec<(String, String)>;
}

/// Session control, project resolution and the tab resolver.
pub trait ControlHost {
    /// The id of the topic switched to.
    fn switch_topic(&self, from: &Value, target: &str) -> Result<String, crate::control_tools::ControlToolError>;
    /// The id of the topic created.
    fn create_topic(&self, from: &Value, title: &str) -> Result<String, crate::control_tools::ControlToolError>;
    /// Never trusts a raw path.
    fn resolve_project_ref(&self, reference: &str) -> Option<String>;
    /// With focus, as a gesture of the person.
    fn bind_topic_to_project(&self, topic_id: &str, dir: &str) -> Result<(), crate::control_tools::ControlToolError>;
    fn list_project_dirs(&self) -> Option<Vec<String>>;
    /// The folder of the new project and whether it was already there.
    fn scaffold_project(&self, name: &str, known: &[String]) -> Result<(String, bool), crate::control_tools::ControlToolError>;
    fn project_created(&self, topic: &Value, dir: &str) -> Result<(), crate::control_tools::ControlToolError>;
    /// `None`: not wired. `Some(None)`: not a tab link.
    fn resolve_tab(&self, reference: &str) -> Option<Option<Value>>;
}

pub trait AutoNameHost: Send + Sync {
    fn topic_by_id(&self, id: &str) -> Option<Value>;
    fn is_orchestrator_topic(&self, id: &str) -> bool;
    fn local_messages(&self, session_key: &str) -> Result<Vec<Value>, Thrown>;
    fn detect_project_path(&self, messages: &[Value]) -> Option<String>;
    /// The one binding gateway: nobody signs this bind, so it never loosens the chat.
    /// The default is the plain write, for a host with no gateway.
    fn bind_topic_to_project(&self, mut topic: Value, dir: &str) -> Result<(), Thrown> {
        topic["projectPath"] = dir.into();
        topic["updatedAt"] = topics_server_core::js::iso_time(self.now_ms()).into();
        self.save_topic(&topic)?;
        self.broadcast(serde_json::json!({ "type": "topic:updated", "topic": topic }));
        Ok(())
    }
    fn readable_answers(&self, content: &str) -> String;
    fn slugify(&self, name: &str) -> String;
    fn save_topic(&self, topic: &Value) -> Result<(), Thrown>;
    /// Reads the topic, applies `change` and writes what it returns; `None`
    /// writes nothing. A host with a shared database does it in one write, so no
    /// rename lands between the read and the save.
    fn rewrite_topic(&self, id: &str, change: impl FnOnce(Value) -> Option<Value> + Send + 'static) -> Result<Option<Value>, Thrown> {
        let Some(topic) = self.topic_by_id(id).and_then(change) else { return Ok(None) };
        self.save_topic(&topic)?;
        Ok(Some(topic))
    }
    /// The names being asked right now, one set for the whole server.
    fn naming_claims(&self) -> &crate::autoname::NamingClaims;
    fn broadcast(&self, frame: Value);
    fn now_ms(&self) -> i64;
    /// One completion by the topic's provider, purpose `chat-name`.
    fn complete(&self, topic_id: &str, prompt: &str) -> impl Future<Output = Result<String, String>> + Send;
}

/// The signer, the key file, the codes and the passkeys.
pub trait PersonKeyHost: Send + Sync {
    fn signer_is_human(&self, request: &Request) -> bool;
    fn is_paired_owner_device(&self, request: &Request) -> bool;
    fn has_root_anchor(&self) -> bool;
    fn approve_key(&self, fingerprint: &str);
    fn send_code(&self) -> impl Future<Output = Result<(), (String, u16)>> + Send;
    fn passkeys(&self) -> Vec<Value>;
    /// Reads a registration, writing nothing: the passkey and its fingerprint.
    fn parse_passkey(&self, body: Value) -> Result<(Value, String), (String, u16)>;
    /// Behind the administrator prompt; the fingerprint registered.
    fn install_passkey(&self, passkey: Value) -> impl Future<Output = Result<String, (String, u16)>> + Send;
    /// Spends the person's yes to `approval`, when there is one.
    fn consume_approval(&self, approval: &str) -> bool;
    /// Asks for the person's yes to a passkey; a burst is one notice.
    fn ask_passkey_approval(&self, fingerprint: &str);
    fn key_status(&self) -> impl Future<Output = Map<String, Value>> + Send;
    fn is_verified_person(&self, request: &Request) -> impl Future<Output = bool> + Send;
    /// Whether a key was replaced.
    fn enroll_key(&self, public_key: Option<&Value>, replace_signature: Option<&Value>, code: Option<&Value>) -> impl Future<Output = Result<bool, (String, u16)>> + Send;
    fn broadcast(&self, frame: Value);
    fn push_to_phone(&self, title: &str, body: &str, tag: &str);
}

/// Children, commands and the pure rows of the strip under a chat.
pub trait LiveWorkHost {
    fn live_cli_children(&self, parent_key: &str) -> Vec<Value>;
    /// All of them without a parent.
    fn running_subagents(&self, parent_key: Option<&str>) -> Vec<Value>;
    fn ended_subagents(&self, parent_key: &str) -> Vec<Value>;
    fn child_phase(&self, id: &str) -> Option<String>;
    fn has_unreported_turn(&self, id: &str) -> bool;
    fn subagent(&self, id: &str) -> Option<Value>;
    fn live_commands(&self, topic_id: &str) -> Value;
    /// The messages a preview is taken from, without blocks and tool calls: the last answer is enough.
    fn lean_messages(&self, session_key: &str) -> Result<Vec<Value>, Thrown>;
    fn hydrate_message(&self, message: &mut Value) -> Result<(), Thrown>;
    fn summarize_tool_input(&self, name: &str, input: &Value) -> String;
    /// `liveWorkRows(input, Date.now(), endedTtlMs())`.
    fn live_work_rows(&self, input: Value) -> Vec<Value>;
    fn native_child_weight(&self, child: &Value) -> Option<Value>;
    fn cli_child_weight(&self, child: &Value) -> Option<Value>;
    /// `{firstMs, reviseAtMs, revisedMs}`, written when the sub-agent was born.
    fn subagent_plan(&self, id: &str) -> Option<Value>;
    fn topic_by_session_key(&self, session_key: &str) -> Option<Value>;
}

#[derive(Debug, Clone)]
pub struct TerminalRef {
    pub id: String,
    pub name: String,
    pub cwd: String,
}

/// The arguments of the open-pane sequence; announce with `browser_bridge::announce`.
#[derive(Debug, Clone)]
pub struct OpenPaneRequest {
    pub context_id: String,
    pub url: String,
    pub title: Option<String>,
    pub project_path: Option<Value>,
    pub surface: Option<&'static str>,
    pub force_open: Option<bool>,
    pub navigation_fatal: Option<bool>,
    /// The chat a forced pane is shown in, when it is not the caller's.
    pub host_topic_id: Option<String>,
    /// A page already on this address is not navigated again.
    pub keep_page: bool,
    pub announce: Announce,
}

#[derive(Debug, Clone)]
pub struct OpenPaneOutcome {
    pub answer: RouteAnswer,
    /// What the navigation threw, when it did.
    pub thrown: Option<String>,
}

pub trait BrowserHost: Send + Sync {
    fn has_service(&self) -> bool;
    fn is_orchestrator_session(&self, session_key: &str) -> bool;
    fn is_orchestrator_topic(&self, topic_id: &str) -> bool;
    fn topic_by_id(&self, id: &str) -> Option<Value>;
    fn topic_by_session_key(&self, session_key: &str) -> Option<Value>;
    fn terminal_session(&self, id: &str) -> Option<TerminalRef>;
    fn context_id_for_topic(&self, topic: &Value) -> String;
    /// The id of the board task the topic is the dispatch of.
    fn task_for_topic(&self, topic_id: &str) -> Option<String>;
    fn task_tab_context_id(&self, task_id: &str, topic_id: &str, name: Option<&str>) -> String;
    fn slug_tab_name(&self, name: &str) -> String;
    fn is_agent_owned(&self, topic: &Value) -> bool;
    fn browser_host_topic_of(&self, topic: &Value) -> Option<String>;
    fn mark_navigated(&self, topic_id: &str);
    fn save_topic(&self, topic: &Value) -> Result<(), Thrown>;
    fn persist_task_tab(&self, task_id: &str, context_id: &str, url: &str, title: &str);
    fn attach_login_handle(&self, context_id: &str, handle: &str);
    fn broadcast(&self, frame: Value);
    fn now_ms(&self) -> i64;
    fn pane_attached(&self, context_id: &str) -> bool;
    /// A native pane serves it, or one that dropped is expected back.
    fn native_pane(&self, context_id: &str) -> bool;
    /// `resolveAgentNavUrl(url, "open_browser_pane", "relative")`.
    fn resolve_agent_url(&self, url: &str) -> Result<String, String>;
    fn open_pane(&self, request: OpenPaneRequest) -> impl Future<Output = Result<OpenPaneOutcome, Thrown>> + Send;
    fn focus_pane(&self, context_id: &str) -> impl Future<Output = Result<bool, Thrown>> + Send;
    fn destroy_context(&self, context_id: &str) -> impl Future<Output = Result<(), String>> + Send;
    /// The tool an endpoint of the bridge stands for.
    fn bridged_tool(&self, endpoint: &str) -> Option<String>;
    /// A thrown error comes back as its bridge text.
    fn dispatch_tool(&self, tool: &str, args: Value, context_id: &str) -> impl Future<Output = Result<Value, String>> + Send;
    /// `maybeOpenPaneForPageOp`; the new time of the attempt, when one was made.
    fn auto_open_for_page_op(&self, tool: &str, topic: &Value, context_id: &str, is_task_topic: bool, last_attempt: Option<i64>, announce: Announce) -> impl Future<Output = Result<Option<i64>, Thrown>> + Send;
    fn live_context_ids(&self) -> Vec<String>;
    fn list_tabs(&self, own: Option<&str>) -> impl Future<Output = Result<Value, String>> + Send;
    fn token_ok(&self, request: &Request) -> bool;
    fn announce_login_request(&self, context_id: &str, detached: bool, topic_id: Option<&str>, session_key: Option<&str>) -> Result<(), Thrown>;
    fn login_done(&self, request: &Request) -> impl Future<Output = Result<Option<RouteAnswer>, Thrown>> + Send;
    fn warn(&self, tool: &str, context_id: &str, status: u16, reason: &str);
}

/// A refusal of the configuration or of the staging, or an error nobody catches.
#[derive(Debug, Clone, PartialEq)]
pub enum ConfigError {
    Config { message: String, variable: Option<String> },
    Thrown(String),
}

#[derive(Debug, Clone)]
pub struct GoogleConfig {
    pub config_dir: String,
    pub client_secret_file: String,
    pub cli: Option<String>,
}

#[derive(Debug, Clone)]
pub struct GoogleClient {
    pub client_id: String,
    pub client_secret: String,
}

#[derive(Debug, Clone)]
pub struct CliRun {
    pub timed_out: bool,
    pub exit_code: Option<i64>,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Clone)]
pub struct ConfirmRequest {
    pub session_key: String,
    pub tool_name: &'static str,
    pub header: &'static str,
    pub summary: String,
    pub digest: String,
    pub leg_ms: Value,
    pub hold: Option<String>,
}

#[derive(Debug, Clone)]
pub enum ConfirmOutcome {
    Pending { hold: Option<String>, ask_id: Option<String>, tool_call_id: Option<String> },
    Refused { reason: String },
    Confirmed,
}

/// The outbound gate, the send register, the staging, the CLIs and the board.
pub trait OutboundHost: Send + Sync {
    fn is_orchestrator_session(&self, session_key: &str) -> bool;
    fn topic_by_session_key(&self, session_key: &str) -> Option<Value>;
    /// `ctx.isStreaming`.
    fn streaming(&self, session_key: &str) -> Option<Value>;
    fn broadcast(&self, frame: Value);
    fn update_tool_call(&self, session_key: &str, tool_call_id: &str, fields: Value, row_id: &str);
    fn flush_turn_body(&self, session_key: &str);
    /// `id`, `tool_calls` and `blocks` decoded, newest first.
    fn recent_message_rows(&self, session_key: &str, limit: usize) -> Result<Vec<Value>, Thrown>;
    fn is_waiting_tool_row(&self, row: &Value, tool_name: &str) -> bool;
    /// The task and project of the card the session works on.
    fn card_of_session(&self, session_key: &str) -> Option<(String, String)>;
    /// The id of the comment written. The task tables have their writer elsewhere.
    fn write_comment(&self, comment: &CardComment, message_id: Option<&str>) -> Result<Option<String>, Thrown>;
    fn task(&self, task_id: &str, project_id: &str) -> Result<Option<Value>, Thrown>;
    /// `confirmOutbound` with the gate built from `outbound::gate_*`.
    fn confirm(&self, request: ConfirmRequest) -> impl Future<Output = Result<ConfirmOutcome, String>> + Send;
    fn delivery_key(&self, raw: Option<&Value>) -> Option<String>;
    fn ledger_state(&self, key: &str) -> Option<String>;
    fn ledger_payload(&self, key: &str) -> Option<Value>;
    fn ledger_hold(&self, key: &str, payload: &Value) -> bool;
    fn ledger_update_payload(&self, key: &str, payload: &Value);
    fn ledger_drop(&self, key: &str, reason: &str) -> bool;
    fn ledger_start(&self, key: &str) -> bool;
    fn answer_known(&self, key: &str, hold: Option<&str>) -> RouteAnswer;
    fn send_confirmed(&self, payload: &Value, account: &Value, key: Option<&str>) -> impl Future<Output = RouteAnswer> + Send;
    fn mail_roster(&self) -> Result<Value, ConfigError>;
    fn pick_account(&self, roster: &Value, requested: Option<&str>) -> Result<Value, ConfigError>;
    /// `{dir, files: [{name, bytes, sha256, shortSha}]}`.
    fn freeze_attachments(&self, session_key: &str, files: &[(std::path::PathBuf, String)]) -> Result<Value, ConfigError>;
    fn discard_staging(&self, dir: &str);
    fn short_subject(&self, subject: &str) -> String;
    fn announced_cut(&self, text: &str, max_chars: usize) -> String;
    fn gmail_sends_mail(&self, service: &str, resource: &str, subresource: &str, method: &str) -> bool;
    /// `{to, subject}` of the message a call carries.
    fn decode_raw_mail(&self, body: Option<&Value>) -> Option<Value>;
    fn google_write_summary(&self, call: &str, params: Option<&str>, body: Option<&str>, body_value: Option<&Value>, max_chars: usize) -> String;
    fn google_config(&self) -> Result<GoogleConfig, ConfigError>;
    fn google_client(&self, client_secret_file: &str) -> Result<GoogleClient, ConfigError>;
    fn resolve_google_cli(&self, cli: Option<&str>) -> Result<String, ConfigError>;
    /// Spawns with `childEnv(extra)`.
    fn run_cli(&self, file: &str, argv: &[String], extra_env: Vec<(String, String)>, timeout_ms: u64) -> impl Future<Output = Result<CliRun, Thrown>> + Send;
}

// --- runtime ---

// --- runtime helpers ---------------------------------------------------------

/// The inactivity timer of a turn (`lib/turn-deadline.ts`, chat slice). On expiry
/// of `ms` of silence it asks `watch.is_waiting_for_human` (then `on_rearm`) before
/// `on_expired`, which it calls once.
pub trait TurnDeadlines: Send + Sync {
    fn arm(&self, ms: u64, watch: std::sync::Arc<dyn DeadlineWatch>) -> Box<dyn TurnDeadline>;
}

pub trait TurnDeadline: Send {
    fn clear(&self);
    fn note_activity(&self);
}

/// What the timer calls back.
pub trait DeadlineWatch: Send + Sync {
    fn is_waiting_for_human(&self) -> bool;
    fn on_rearm(&self);
    fn on_expired(&self);
}

/// What the stall detector asks about one session. Every hold defaults to "no".
pub trait StallWatch: Send + Sync {
    fn is_waiting_for_human(&self) -> bool;
    fn is_waiting_for_checks(&self) -> bool {
        false
    }
    fn is_frozen(&self) -> bool {
        false
    }
    fn is_waiting_for_background(&self) -> bool {
        false
    }
    fn is_waiting_for_subagent(&self) -> bool {
        false
    }
    fn is_tool_running(&self) -> bool {
        false
    }
    /// `None` when nothing is readable: never recycle on ignorance.
    fn get_tail(&self) -> Option<String>;
    /// `stall_judge::judge_stall` with the cheap completion behind it.
    fn judge(&self, tail: String) -> std::pin::Pin<Box<dyn std::future::Future<Output = crate::stall_judge::StallVerdict> + Send + '_>>;
    fn on_stuck(&self);
    fn on_rearm(&self, _reason: &str) {}
}

/// `warnThrottled` (`lib/warn-throttled.ts`, shared).
pub trait Warn {
    fn warn(&self, key: &str, message: &str);
}

/// `terminal_sessions`, written through its owner (slice S5).
pub trait TerminalSessionRows {
    /// `status = 'dormant'` with the exit code.
    fn park(&self, id: &str, exit_code: Option<i64>) -> Result<(), String>;
    fn delete(&self, id: &str) -> Result<(), String>;
}

/// A child that exited (`SubAgentExitInfo`, `routes/subagent-exit.ts`, agents slice).
#[derive(Clone)]
pub struct SubagentExit {
    pub parent_session_key: String,
    /// The whole info as JSON, callbacks left out.
    pub info: serde_json::Value,
    pub row_written: bool,
    /// Drops the durable copy once the result reached the chat.
    pub settle: Option<std::sync::Arc<dyn Fn() + Send + Sync>>,
    /// Records on the durable copy that the card is a row now.
    pub mark_row_written: Option<std::sync::Arc<dyn Fn() + Send + Sync>>,
}

/// `SubagentWakeRequest` as the watcher hands it over, callbacks included. The
/// wiring keeps them under an id and passes `subagent_wake::WakeRequest` on.
pub struct ExitWake {
    pub parent_session_key: String,
    pub result: serde_json::Value,
    pub write_row: std::sync::Arc<dyn Fn() -> Result<(), String> + Send + Sync>,
    pub settle: std::sync::Arc<dyn Fn() + Send + Sync>,
    pub row_written: bool,
    pub note_row_written: std::sync::Arc<dyn Fn() + Send + Sync>,
}

/// What the sub-agent watcher needs from the chat, the topic store, the exit
/// report (`routes/subagent-exit.ts`, `lib/subagent-result.ts`) and the wake.
pub trait SubagentHost: Send + Sync {
    fn topic_by_session_key(&self, session_key: &str) -> Option<serde_json::Value>;
    fn save_topic(&self, topic: &serde_json::Value) -> Result<(), String>;
    /// `appendLocalMessage` as an assistant row; the id of the stored message.
    fn append_assistant_message(&self, session_key: &str, content: &str, blocks: Option<&serde_json::Value>) -> Result<String, String>;
    fn broadcast_to_all(&self, frame: serde_json::Value);
    fn bump_unread(&self, topic_id: &str);
    /// `it` or `en`.
    fn report_language(&self) -> String {
        "it".into()
    }
    /// `subAgentResultOf`.
    fn exit_result(&self, info: &serde_json::Value) -> serde_json::Value;
    /// `resultKey`.
    fn result_key(&self, result: &serde_json::Value) -> String;
    /// `formatSubAgentExitBody`.
    fn exit_body(&self, info: &serde_json::Value, language: &str) -> String;
    /// `formatSubAgentExitMessage`.
    fn exit_message(&self, info: &serde_json::Value, language: &str) -> String;
    /// `subagentResultCard`.
    fn result_card(&self, result: &serde_json::Value) -> serde_json::Value;
    /// `false`: no wake is wired and the result is written as a row at once.
    fn can_wake(&self) -> bool {
        false
    }
    fn request_wake(&self, _request: ExitWake) {}
}

/// An `updateLastMessage` of the gateway stream.
#[derive(Debug, Clone, PartialEq)]
pub struct MessageUpdate {
    pub content: String,
    pub thinking: Option<String>,
    /// Set on the closing write, which also clears `partial` and `streamedAt`.
    pub end_reason: Option<&'static str>,
}

/// Everything the gateway SSE consumer drives in the chat.
pub trait GatewayHost: Send {
    fn forward_to_client(&mut self, chunk: &[u8]) -> impl std::future::Future<Output = Result<(), String>> + Send;
    fn close_client(&mut self) -> impl std::future::Future<Output = Result<(), String>> + Send;
    fn is_client_disconnected(&self) -> bool;
    /// An extra SSE frame for the HTTP client.
    fn write_extra(&mut self, payload: &str);
    fn broadcast_to_all(&mut self, frame: serde_json::Value);
    fn broadcast_to_topic_subscribers(&mut self, topic_id: &str, frame: serde_json::Value);
    fn update_stream_content(&mut self, session_key: &str, content: &str, thinking: &str);
    fn update_last_message(&mut self, session_key: &str, update: MessageUpdate, row_id: &str);
    fn end_stream(&mut self, session_key: &str);
    fn is_streaming(&self, session_key: &str) -> bool;
    fn add_tool_call(&mut self, session_key: &str, tool_call: &serde_json::Value, row_id: &str);
    /// `result` is what gets stored; `tool_call_id` as the gateway sent it.
    fn update_tool_call_result(&mut self, session_key: &str, tool_call_id: &serde_json::Value, result: &serde_json::Value, row_id: &str);
    /// `[DONE]` arrived and the row is closed.
    fn on_done(&mut self, partial_message_id: &str);
    /// The stream ended without `[DONE]` and the row is closed.
    fn on_stream_end(&mut self);
}

/// The body of the gateway answer. `Ok(None)` ends it.
pub trait ChunkSource: Send {
    fn next_chunk(&mut self) -> impl std::future::Future<Output = Result<Option<Vec<u8>>, String>> + Send;
}
