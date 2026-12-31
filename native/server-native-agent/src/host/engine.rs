//! `ports::EngineHost` and the stored thread.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{self, types::Value as Sql, Connection};
use topics_server_core::Db;
use topics_server_prompt::ports::thread::{BlocksColumn, ThreadPorts};
use topics_server_prompt::thread::{LoadOpts, SkeletonEntry, SkeletonRow, Thread, ThreadError};
use topics_server_providers::openai::ports::{Compacted, HandoffSource};

use super::access::Holds;
use super::redaction;
use crate::api::AgentMessage;
use crate::engine::deps::ImageNotes;
use crate::engine::history_rehydrate::rehydrate_history;
use crate::engine::{history_source, PersonWord};
use crate::engine::{compact_to_budget, estimate_tokens, wire, DROPPED};
use crate::ports::{EngineHost, ThinkingConfig, ThreadStore};

pub struct Host {
    pub holds: Arc<Holds>,
}

pub(crate) struct Ids;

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
    fn extract_partial_tool_args(&self, name: &str, buffer: &str) -> Option<serde_json::Map<String, Value>> {
        topics_server_providers::openai::partial_tool_input::extract_partial_tool_args(name, buffer)
    }
    fn provider_held(&self) -> bool {
        self.holds.current(topics_server_core::js::now_ms()).is_some()
    }
    fn lift_api_down_hold(&self) {
        self.holds.lift_api_down(topics_server_core::js::now_ms());
    }
}

impl ImageNotes for Host {
    fn image_size(&self, head: &[u8]) -> Option<(u64, u64)> {
        EngineHost::image_size(self, head)
    }
    fn image_caption_path(&self, text: &str) -> Option<String> {
        crate::tools::image_normalize::path_from_image_caption(text).map(str::to_owned)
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

/// Drops the rows of messages that still wait in line: held, or carried by the
/// turn that is opening, which brings its own words. The model would read them
/// twice. The newest row stays: it is the message being sent, and the history
/// cuts it by itself.
fn without_waiting(db: &rusqlite::Connection, session_key: &str, mut rows: Vec<Map<String, Value>>) -> Vec<Map<String, Value>> {
    let read = db
        .prepare("SELECT row_id FROM waiting_messages WHERE session_key = ?1 AND row_id IS NOT NULL")
        .and_then(|mut q| q.query_map([session_key], |r| r.get::<_, String>(0))?.collect::<Result<HashSet<_>, _>>());
    let Ok(waiting) = read else { return rows };
    let newest = rows.last().and_then(|row| row.get("id").cloned());
    rows.retain(|row| row.get("id") == newest.as_ref() || !row.get("id").and_then(Value::as_str).is_some_and(|id| waiting.contains(id)));
    rows
}

/// `loadActiveThread(sessionKey, { withBlocks: true })` straight from the database.
pub struct Threads(pub Db);

impl ThreadStore for Threads {
    fn leaves_out_waiting(&self) -> bool {
        true
    }

    fn load_active_thread(&self, session_key: &str) -> Result<Vec<Value>, String> {
        let key = session_key.to_string();
        let loaded: Mutex<Option<Result<Vec<Map<String, Value>>, String>>> = Mutex::new(None);
        self.0
            .read_blocking(|db| {
                let rows = Thread::new(db, &ReadOnly).load_active_thread(&key, LoadOpts::default());
                *crate::lock(&loaded) = Some(rows.map(|rows| without_waiting(db, &key, rows)).map_err(|e| format!("{e:?}")));
                Ok(())
            })
            .map_err(|e| e.to_string())?;
        let rows = crate::lock(&loaded).take().unwrap_or_else(|| Err("the thread was not read".into()))?;
        Ok(rows.into_iter().map(|m| json!(m)).collect())
    }

    /// `nativePersonRows`: the lean thread and the marks of its `user` rows. A
    /// mark is stored as text at any size, so a blob carries none.
    fn person_words(&self, session_key: &str) -> Option<Vec<PersonWord>> {
        let key = session_key.to_string();
        let loaded: Mutex<Vec<Value>> = Mutex::new(Vec::new());
        self.0
            .read_blocking(|db| {
                let mut marks = db.prepare("SELECT id, blocks FROM messages WHERE session_key = ?1 AND role = 'user' AND typeof(blocks) = 'text'")?;
                let marks = marks
                    .query_map([&key], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                    .collect::<Result<HashMap<_, _>, _>>()?;
                let Ok(rows) = Thread::new(db, &ReadOnly).load_active_thread(&key, LoadOpts::LEAN) else { return Ok(()) };
                *crate::lock(&loaded) = without_waiting(db, &key, rows)
                    .into_iter()
                    .map(|m| {
                        let mut row = json!(m);
                        if let Some(blocks) = row["id"].as_str().and_then(|id| marks.get(id)) {
                            row["blocks"] = serde_json::from_str(blocks).unwrap_or(Value::Null);
                        }
                        row
                    })
                    .collect();
                Ok(())
            })
            .ok()?;
        let rows = crate::lock(&loaded);
        (!rows.is_empty()).then(|| history_source::person_words(&rows))
    }
}

/// `HandoffSource` of the command-line providers over the engine's own rules.
pub struct Handoff {
    pub db: Db,
    pub host: Host,
}

fn agent_messages(messages: &[Value]) -> Vec<AgentMessage> {
    messages.iter().filter_map(|m| serde_json::from_value(m.clone()).ok()).collect()
}

impl HandoffSource for Handoff {
    fn rehydrate(&self, session_key: &str, message_rows: u64) -> Vec<Value> {
        let threads = Threads(self.db.clone());
        let rows = usize::try_from(message_rows).unwrap_or(usize::MAX);
        let history = rehydrate_history(Some(&threads), session_key, rows, None, &self.host, &self.host);
        history.iter().map(wire::message).collect()
    }

    fn compact_to_budget(&self, session_key: &str, messages: &[Value], budget_tokens: f64) -> Compacted {
        let words = Threads(self.db.clone()).person_words(session_key);
        let done = compact_to_budget(&agent_messages(messages), budget_tokens.max(0.0) as u64, words.as_deref(), &self.host);
        Compacted { messages: done.messages.iter().map(wire::message).collect(), dropped_messages: done.dropped_messages as u64 }
    }

    fn estimate_tokens(&self, messages: &[Value]) -> f64 {
        estimate_tokens(&agent_messages(messages), None, &self.host) as f64
    }

    fn dropped_marker(&self) -> String {
        DROPPED.into()
    }
}
