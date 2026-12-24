//! `ports::EngineHost` and the other things the loop asks for: the delegation
//! tracker, the user's hooks and the stored thread.

use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{self, types::Value as Sql, Connection};
use topics_server_core::Db;
use topics_server_prompt::ports::thread::{BlocksColumn, ThreadPorts};
use topics_server_prompt::thread::{LoadOpts, SkeletonEntry, SkeletonRow, Thread, ThreadError};

use super::access::Holds;
use super::redaction;
use crate::ports::{DelegationTracker, EngineHost, HookOutcome, HookRunner, ThinkingConfig, ThreadStore};

pub struct Host {
    pub holds: Arc<Holds>,
}

struct Ids;

impl topics_server_providers::openai::ports::ApproveTaskIds for Ids {
    fn clean(&self, raw: &Value) -> Vec<String> {
        // `cleanApproveTaskIds` (`lib/chat-card-approval.ts`).
        let mut out: Vec<String> = Vec::new();
        for id in raw.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::trim) {
            if !id.is_empty() && !out.iter().any(|o| o == id) {
                out.push(id.to_string());
            }
        }
        out.truncate(20);
        out
    }
}

/// `modelMaxOutputTokens`.
fn max_output(model: &str) -> u64 {
    static SMALLER: std::sync::LazyLock<[(regex::Regex, u64); 3]> = std::sync::LazyLock::new(|| {
        [
            (r"(?:opus|sonnet|haiku)-4-5(?:[^0-9]|$)|sonnet-4(?:-0)?(?:-[0-9]{8})?$|3-7-sonnet", 64_000),
            (r"opus-4(?:-[01])?(?:-[0-9]{8})?$", 32_000),
            (r"3-5-haiku", 8_192),
        ]
        .map(|(re, max)| (regex::Regex::new(re).expect("a literal pattern"), max))
    });
    let lower = model.trim().to_lowercase();
    let bare = lower.split('[').next().unwrap_or("");
    SMALLER.iter().find(|(re, _)| re.is_match(bare)).map_or(128_000, |(_, max)| *max)
}

impl EngineHost for Host {
    fn thinking_config(&self, model: &str, effort: Option<&str>) -> ThinkingConfig {
        let bare = model.strip_suffix("[1m]").unwrap_or(model);
        let found = crate::thinking::config_for(bare, effort);
        ThinkingConfig { thinking: found.thinking, output_config: found.output_config, min_max_tokens: u64::from(found.min_max_tokens) }
    }
    fn model_max_output_tokens(&self, model: &str) -> u64 {
        max_output(model)
    }
    fn apply_prompt_cache(&self, body: &mut Value, one_shot: bool) {
        use topics_server_providers::openai::prompt_cache::{apply_prompt_cache, PromptCacheMode};
        apply_prompt_cache(body, if one_shot { PromptCacheMode::OneShot } else { PromptCacheMode::Conversation });
    }
    fn context_window_for(&self, model: &str) -> Option<u64> {
        let window = topics_server_prompt::agents::context_window(Some(model), None);
        window.known.then_some(window.tokens)
    }
    fn image_size(&self, head: &[u8]) -> Option<(u64, u64)> {
        crate::tools::shape::shape_from_bytes(head).map(|s| (s.width as u64, s.height as u64))
    }
    fn redact_secrets(&self, text: &str) -> String {
        redaction::redact_secrets(text)
    }
    fn redact_deep(&self, value: Value) -> Value {
        redaction::redact_deep(value)
    }
    fn tool_call_result_text(&self, call: &Value) -> Option<String> {
        // `toolCallResultText` (`shared/lean-tool-call.ts`).
        let filled = |v: &Value| v.as_str().filter(|s| !s.is_empty()).map(str::to_string);
        filled(&call["result"]).or_else(|| {
            ["result", "content", "output", "raw", "summary"].iter().find_map(|field| filled(&call["detail"][*field]))
        })
    }
    fn is_credit_exhausted(&self, status: u16, body: &str) -> bool {
        topics_server_chat::turn::shared_credit_exhausted::is_credit_exhausted(i64::from(status), body)
    }
    fn detect_user_input_request(&self, name: &str, input: &Value) -> Option<Value> {
        let schema = topics_server_providers::openai::ask_user::detect_user_input_request(name, input, &Ids)?;
        serde_json::to_value(schema).ok()
    }
    fn extract_primary_tool_arg(&self, buffer: &str) -> Option<(String, String)> {
        topics_server_providers::openai::partial_tool_input::extract_primary_tool_arg(buffer, true).map(|(k, v)| (k.to_string(), v))
    }
    fn provider_held(&self) -> bool {
        self.holds.current(topics_server_core::js::now_ms()).is_some()
    }
    fn lift_api_down_hold(&self) {
        self.holds.lift_api_down(topics_server_core::js::now_ms());
    }
}

/// One session's delegation counter.
pub struct Delegation(pub topics_server_agents_around::agents::delegation_policy::DelegationTracker);

impl Delegation {
    pub fn new() -> Self {
        use topics_server_agents_around::agents::delegation_policy as policy;
        Self(policy::DelegationTracker::new(policy::DELEGATION_NUDGE, None))
    }
}

impl Default for Delegation {
    fn default() -> Self {
        Self::new()
    }
}

impl DelegationTracker for Delegation {
    fn observe(&mut self, tool_names: &[String], context_tokens: u64) -> Option<String> {
        let names: Vec<&str> = tool_names.iter().map(String::as_str).collect();
        self.0.observe(&names, context_tokens)
    }
}

/// The user's `hooks.json`, run by the turn host's runner.
pub struct Hooks;

#[async_trait::async_trait]
impl HookRunner for Hooks {
    fn declares_session_start(&self) -> bool {
        crate::hooks::declares(&crate::hooks::Event::SessionStart)
    }
    async fn run(&self, event: &str, payload: Value) -> HookOutcome {
        use crate::hooks::Event;
        let proceed = HookOutcome { ok: true, ..HookOutcome::default() };
        let event = match event {
            "pre-tool" => Event::PreTool,
            "post-tool" => Event::PostTool,
            "session-start" => Event::SessionStart,
            _ => return proceed,
        };
        let text = |k: &str| payload[k].as_str().unwrap_or("").to_string();
        let (session, cwd) = (text("session_id"), text("cwd"));
        let tool = payload["tool_name"].as_str().map(|name| (name, &payload["tool_input"]));
        let out = crate::hooks::run(event, &session, &cwd, tool).await;
        HookOutcome {
            ok: out.veto.is_none(),
            reason: out.veto.unwrap_or_default(),
            additional_context: out.additional_context,
            updated_input: out.updated_input.and_then(|v| v.as_object().cloned()),
        }
    }
}

/// The read side of `ThreadPorts`: what `loadActiveThread` needs. Nothing here
/// writes a row; the write side refuses.
struct ReadOnly;

fn read_only() -> ThreadError {
    ThreadError::Sqlite(rusqlite::Error::InvalidQuery)
}

struct Codec;

impl topics_server_chat_around::ports::ColumnCodec for Codec {
    fn encode(&self, text: &str) -> Sql {
        topics_server_chat::turn::shared_message_blob::encode_col(Some(text))
    }
    fn decode(&self, value: &Sql) -> Result<Option<String>, String> {
        topics_server_chat::turn::shared_message_blob::decode_col(value.into())
    }
    fn encodes_as_blob(&self, text: &str) -> bool {
        topics_server_chat::turn::shared_message_blob::encodes_as_blob(text)
    }
    fn machine_marks(&self) -> Vec<String> {
        Vec::new()
    }
}

impl ThreadPorts for ReadOnly {
    fn new_id(&self) -> String {
        String::new()
    }
    fn now_ms(&self) -> i64 {
        topics_server_core::js::now_ms()
    }
    fn decode_col(&self, column: &Sql) -> Option<String> {
        topics_server_chat::turn::shared_message_blob::decode_col(column.into()).unwrap_or_else(|e| {
            eprintln!("[native] history: {e}");
            None
        })
    }
    fn encode_col(&self, text: &str) -> Sql {
        Sql::Text(text.to_string())
    }
    fn parse_tool_call_detail(&self, detail: &Value) -> Result<Value, String> {
        Ok(detail.clone())
    }
    fn known_detail_type(&self, _: &str) -> bool {
        true
    }
    fn redact_deep(&self, value: Value) -> Value {
        redaction::redact_deep(value)
    }
    fn tool_calls_for_disk(&self, _: Option<&Value>) -> Option<String> {
        None
    }
    fn tool_calls_column_for_row(&self, _: Option<&Value>, _: Option<&Value>) -> Option<String> {
        None
    }
    fn blocks_for_disk(&self, _: &Value) -> Option<String> {
        None
    }
    fn blocks_column(&self, _: Option<&Value>, _: bool) -> BlocksColumn {
        BlocksColumn { value: Sql::Null, split: None }
    }
    fn write_split_row(&self, _: &Connection, _: &str, _: &BlocksColumn, _: &mut dyn FnMut(&Sql) -> Result<(), ThreadError>) -> Result<(), ThreadError> {
        Err(read_only())
    }
    fn restore_from_store(&self, db: &Connection, message_id: &str, blocks: &mut Value) {
        use topics_server_chat_around::tool_output_store as store;
        let Some(list) = blocks.as_array_mut() else { return };
        if !store::has_moved_output(list) {
            return;
        }
        match store::read_tool_outputs(db, &Codec, message_id) {
            Ok(stored) => {
                store::restore_tool_outputs(list, &stored, None);
            }
            Err(_) => eprintln!("[tool-outputs] message {message_id}: the stored output cannot be read"),
        }
    }
    fn walk_active_thread(&self, _: &[SkeletonRow], _: &dyn Fn(&str) -> Option<i64>) -> Vec<SkeletonEntry> {
        // Only the skeleton read asks, and the history does not.
        Vec::new()
    }
    fn keep_first_times(&self, _: &Value, incoming: Value) -> Value {
        incoming
    }
    fn has_machine_mark(&self, _: Option<&Value>) -> bool {
        false
    }
    fn is_reusable_headstone(&self, _: Option<&Value>, _: i64) -> bool {
        false
    }
    fn is_empty_assistant_turn(&self, _: &Value) -> bool {
        false
    }
    fn close_questions_answered_by(&self, _: &Connection, _: &str, _: &str) -> Option<String> {
        None
    }
    fn on_questions_answered(&self, _: &str) {}
    fn release_human_hold(&self, _: &str, _: &str) {}
    fn close_watches_of_session(&self, _: &str) {}
    fn announce_turn_ended(&self, _: &str) {}
    fn set_route_turn(&self, _: &str, _: bool) {}
    fn note_turn_awaits_human(&self, _: &str) {}
}

/// `loadActiveThread(sessionKey, { withBlocks: true })` straight from the database.
pub struct Threads(pub Db);

impl ThreadStore for Threads {
    fn load_active_thread(&self, session_key: &str) -> Result<Vec<Value>, String> {
        let key = session_key.to_string();
        let loaded: Mutex<Option<Result<Vec<Map<String, Value>>, String>>> = Mutex::new(None);
        self.0
            .read_blocking(|db| {
                let rows = Thread::new(db, &ReadOnly).load_active_thread(&key, LoadOpts::default());
                *crate::lock(&loaded) = Some(rows.map_err(|e| format!("{e:?}")));
                Ok(())
            })
            .map_err(|e| e.to_string())?;
        let rows = crate::lock(&loaded).take().unwrap_or_else(|| Err("the thread was not read".into()))?;
        Ok(rows.into_iter().map(|m| json!(m)).collect())
    }
}
