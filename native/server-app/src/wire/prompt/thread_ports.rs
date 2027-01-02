//! `ThreadPorts`: the row codecs of `server-shared`, the split tool output of
//! `server-chat-around` and the turn signals of `server-chat`.

use std::any::Any;
use std::sync::{Arc, Mutex, PoisonError, Weak};

use serde_json::{json, Value};
use topics_server_chat::api::{TurnEnd, TurnEnded, TurnLedger, TurnSource};
use topics_server_chat::external::thread_skeleton;
use topics_server_chat::ports::AskImages;
use topics_server_chat::resume::open_questions;
use topics_server_chat::turn::{empty_turn_headstone, shared_empty_turn, shared_message_blob};
use topics_server_chat_around::ports::{BlockRules, ColumnCodec, DetailSchema, Warnings};
use topics_server_chat_around::{tool_call_times, tool_output_store};
use topics_server_core::rusqlite::types::{Value as SqlValue, ValueRef};
use topics_server_core::rusqlite::{self, Connection};
use topics_server_prompt::ports::{BlocksColumn, ThreadPorts};
use topics_server_prompt::thread::{SkeletonEntry, SkeletonRow, ThreadError};
use topics_server_shared::server::ask_user_bridge::AskUserBridge;
use topics_server_shared::shared::{ask_images, lean_tool_call, prompt_number, tool_call_detail};
use topics_server_shared::server::secret_redaction;

use crate::App;

pub(super) struct Threads {
    app: Weak<App>,
}

impl Threads {
    pub(super) fn new(app: Weak<App>) -> Self {
        Self { app }
    }

    fn app(&self) -> Option<Arc<App>> {
        super::upgrade(&self.app)
    }

    fn ledger(&self, what: &str) -> Option<Arc<Mutex<TurnLedger>>> {
        let found = self.app()?.services.find::<Mutex<TurnLedger>>();
        if found.is_none() {
            eprintln!("[Turn] {what}: not wired: server-chat::TurnLedger");
        }
        found
    }
}

struct Codec;

impl ColumnCodec for Codec {
    fn encode(&self, text: &str) -> SqlValue {
        shared_message_blob::encode_col(Some(text))
    }
    fn decode(&self, value: &SqlValue) -> Result<Option<String>, String> {
        shared_message_blob::decode_col(ValueRef::from(value))
    }
    fn encodes_as_blob(&self, text: &str) -> bool {
        shared_message_blob::encodes_as_blob(text)
    }
    fn machine_marks(&self) -> Vec<String> {
        prompt_number::MACHINE_ROW_KINDS.iter().map(|k| format!("\"kind\":\"{k}\"")).collect()
    }
}

struct Schema;

impl DetailSchema for Schema {
    fn parse(&self, detail: &Value) -> Option<Value> {
        tool_call_detail::parse_tool_call_detail(detail).ok()
    }
}

struct Rules;

impl BlockRules for Rules {
    fn lean_blocks(&self, blocks: &[Value]) -> Vec<Value> {
        lean_tool_call::lean_blocks(blocks).into_owned()
    }
    fn redact_deep(&self, blocks: Vec<Value>) -> Vec<Value> {
        blocks.iter().map(|b| secret_redaction::redact_deep(b).into_owned()).collect()
    }
    fn contains_same_string(&self, value: &Value, needle: &str) -> bool {
        fn walk(value: &Value, needle: &str, depth: usize) -> bool {
            match value {
                Value::String(s) => s == needle,
                Value::Object(o) if depth < 2 => o.values().any(|v| walk(v, needle, depth + 1)),
                Value::Array(a) if depth < 2 => a.iter().any(|v| walk(v, needle, depth + 1)),
                _ => false,
            }
        }
        walk(value, needle, 0)
    }
}

struct Warn;

impl Warnings for Warn {
    fn warn_throttled(&self, _key: &str, message: &str) {
        eprintln!("{message}");
    }
}

const OUTPUT: tool_output_store::OutputPorts<'static> = tool_output_store::OutputPorts { codec: &Codec, schema: &Schema, rules: &Rules, warnings: &Warn };

struct Images;

impl AskImages for Images {
    fn clean_image_ref(&self, value: Option<&Value>) -> Option<String> {
        ask_images::clean_image_ref(value?)
    }
    fn clean_image_refs(&self, value: Option<&Value>) -> Vec<String> {
        value.map(ask_images::clean_image_refs).unwrap_or_default()
    }
    fn question_image_count(&self, images: &[String], options: &Value) -> usize {
        ask_images::question_image_refs(&[json!({ "images": images, "options": options })]).len()
    }
}

fn array(value: Option<&Value>) -> Option<&[Value]> {
    value.and_then(Value::as_array).map(Vec::as_slice)
}

impl ThreadPorts for Threads {
    fn new_id(&self) -> String {
        topics_server_providers::core::procs::random_uuid()
    }
    fn now_ms(&self) -> i64 {
        topics_server_core::js::now_ms()
    }
    fn decode_col(&self, column: &SqlValue) -> Option<String> {
        shared_message_blob::decode_col(ValueRef::from(column)).unwrap_or_else(|error| {
            eprintln!("[messages] a stored column cannot be read: {error}");
            None
        })
    }
    fn encode_col(&self, text: &str) -> SqlValue {
        shared_message_blob::encode_col(Some(text))
    }
    fn parse_tool_call_detail(&self, detail: &Value) -> Result<Value, String> {
        tool_call_detail::parse_tool_call_detail(detail)
    }
    fn known_detail_type(&self, kind: &str) -> bool {
        tool_call_detail::known_detail_types().contains(&kind)
    }
    fn redact_deep(&self, value: Value) -> Value {
        secret_redaction::redact_deep(&value).into_owned()
    }
    fn tool_calls_for_disk(&self, calls: Option<&Value>) -> Option<String> {
        lean_tool_call::tool_calls_for_disk(array(calls))
    }
    fn tool_calls_column_for_row(&self, calls: Option<&Value>, blocks: Option<&Value>) -> Option<String> {
        lean_tool_call::tool_calls_column_for_row(array(calls), array(blocks))
    }
    fn blocks_for_disk(&self, blocks: &Value) -> Option<String> {
        lean_tool_call::blocks_for_disk(array(Some(blocks)))
    }
    fn blocks_column(&self, blocks: Option<&Value>, is_final: bool) -> BlocksColumn {
        let column = tool_output_store::blocks_column(OUTPUT, array(blocks), is_final);
        let value = column.value.clone();
        BlocksColumn { value, split: Some(Arc::new(Mutex::new(column))) }
    }
    fn write_split_row(&self, db: &Connection, message_id: &str, column: &BlocksColumn, write: &mut dyn FnMut(&SqlValue) -> Result<(), ThreadError>) -> Result<(), ThreadError> {
        let split: Option<&(dyn Any + Send + Sync)> = column.split.as_deref();
        let Some(split) = split.and_then(|s| s.downcast_ref::<Mutex<tool_output_store::BlocksColumn>>()) else {
            return write(&column.value);
        };
        let split = split.lock().unwrap_or_else(PoisonError::into_inner);
        // The writer's own error goes back as it is, not as the store's.
        let mut failed: Option<ThreadError> = None;
        let written = tool_output_store::write_split_row(db, OUTPUT, message_id, &split, &mut |value| {
            write(value).map_err(|error| match error {
                ThreadError::Sqlite(error) => error,
                other => {
                    failed = Some(other);
                    rusqlite::Error::QueryReturnedNoRows
                }
            })
        });
        match (written, failed) {
            (_, Some(error)) => Err(error),
            (Ok(()), None) => Ok(()),
            (Err(tool_output_store::StoreError::Sqlite(error)), None) => Err(ThreadError::Sqlite(error)),
            (Err(other), None) => Err(ThreadError::Type(format!("{other:?}"))),
        }
    }
    fn restore_from_store(&self, db: &Connection, message_id: &str, blocks: &mut Value) {
        let Some(list) = blocks.as_array_mut() else { return };
        if let Err(error) = tool_output_store::restore_from_store(db, OUTPUT, message_id, list) {
            eprintln!("[tool-outputs] message {message_id} not restored: {error:?}");
        }
    }
    fn restore_session_answers(&self, db: &Connection, message_id: &str, blocks: &mut Value) {
        let Some(list) = blocks.as_array_mut() else { return };
        if let Err(error) = tool_output_store::restore_session_answers(db, OUTPUT, message_id, list, &lean_tool_call::holds_session_answer) {
            eprintln!("[tool-outputs] message {message_id}: the answers of other sessions are not restored: {error:?}");
        }
    }
    fn walk_active_thread(&self, rows: &[SkeletonRow], active_branch_of: &dyn Fn(&str) -> Option<i64>) -> Vec<SkeletonEntry> {
        let walked: Vec<thread_skeleton::SkeletonRow> =
            rows.iter().map(|r| thread_skeleton::SkeletonRow { id: r.id.clone(), parent_id: r.parent_id.clone(), branch_index: r.branch_index }).collect();
        thread_skeleton::walk_active_thread(&walked, active_branch_of, &mut |warning| eprintln!("{warning}"))
            .into_iter()
            .filter_map(|n| Some(SkeletonEntry { row: rows.get(n.row)?.clone(), sibling_count: n.sibling_count, active_branch_index: n.active_branch_index }))
            .collect()
    }
    fn keep_first_times(&self, existing: &Value, incoming: Value) -> Value {
        tool_call_times::keep_first_times(Some(existing), incoming)
    }
    fn has_machine_mark(&self, blocks: Option<&Value>) -> bool {
        prompt_number::has_machine_mark(blocks)
    }
    fn is_reusable_headstone(&self, row: Option<&Value>, now_ms: i64) -> bool {
        let row = row.filter(|r| r.is_object()).map(|r| {
            let text = |k: &str| r[k].as_str().map(str::to_string);
            empty_turn_headstone::RowToReuse {
                role: text("role").unwrap_or_default(),
                content: text("content").unwrap_or_default(),
                tool_calls_json: text("toolCallsJson"),
                blocks_json: text("blocksJson"),
                timestamp: text("timestamp").unwrap_or_default(),
                partial: r["partial"].as_bool().unwrap_or_else(|| r["partial"].as_i64().unwrap_or(0) != 0),
            }
        });
        empty_turn_headstone::is_reusable_headstone(row.as_ref(), now_ms, empty_turn_headstone::HEADSTONE_WINDOW_MS)
    }
    fn is_empty_assistant_turn(&self, message: &Value) -> bool {
        shared_empty_turn::is_empty_assistant_turn(message)
    }
    fn close_questions_answered_by(&self, db: &Connection, session_key: &str, content: &str) -> Option<String> {
        open_questions::close_questions_answered_by(db, &Images, session_key, content).unwrap_or_else(|error| {
            eprintln!("[open-questions] closing on an answer failed: {error}");
            None
        })
    }
    fn on_questions_answered(&self, topic_id: &str) {
        let Some(app) = self.app() else { return };
        let (topic, db) = (topic_id.to_string(), app.ctx.db.clone());
        let events = app.ctx.events.clone();
        // The caller may hold the writer: the list is read behind it.
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        runtime.spawn(async move {
            let id = topic.clone();
            match db.read(move |db| open_questions::list_open_questions(db, &Images, &id)).await {
                Ok(questions) => events.publish(json!({ "type": "open-questions:updated", "topicId": topic, "questions": questions })),
                Err(error) => eprintln!("[open-questions] {error}"),
            }
            // The card of this chat says its answer has arrived.
            let id = topic.clone();
            if let Ok(Some(card)) = db.read(move |db| topics_server_core::card_questions::open_card_of_topic(db, &id)).await {
                let _ = tokio::task::spawn_blocking(move || crate::wire::chat_around::announce_card(&app, &card)).await;
            }
        });
    }
    fn release_human_hold(&self, session_key: &str, reason: &str) {
        match self.app().and_then(|a| a.services.find::<AskUserBridge>()) {
            Some(asks) => asks.cancel_ask(session_key, Some(reason)),
            None => eprintln!("[Turn] human hold of {session_key}: not wired: server-shared::AskUserBridge"),
        }
        match self.app().and_then(|a| a.services.find::<topics_server_chat::resume::permission_bridge::PermissionBridge>()) {
            Some(permissions) => permissions.cancel_session(session_key, reason),
            None => eprintln!("[Turn] human hold of {session_key}: not wired: server-chat::PermissionBridge"),
        }
    }
    fn close_watches_of_session(&self, session_key: &str) {
        topics_server_fleet::processes::wait::close_watches_of_session(session_key);
    }
    fn announce_turn_ended(&self, session_key: &str) {
        match self.app().and_then(|a| a.services.find::<TurnEnded>()) {
            Some(ended) => ended.announce(session_key),
            None => eprintln!("[Turn] {session_key} ended: not wired: server-chat::TurnEnded"),
        }
    }
    fn set_route_turn(&self, session_key: &str, on: bool) {
        let Some(ledger) = self.ledger("turn state") else { return };
        let state = ledger.lock().unwrap_or_else(PoisonError::into_inner).set(session_key, TurnSource::Route, on);
        if let (Some(state), Some(app)) = (state, self.app()) {
            let mut frame = state.to_json();
            if let Some(frame) = frame.as_object_mut() {
                frame.insert("type".into(), json!("turn:state"));
            }
            app.ctx.events.publish(frame);
        }
    }
    fn note_turn_awaits_human(&self, session_key: &str) {
        let Some(ledger) = self.ledger("awaiting a person") else { return };
        ledger.lock().unwrap_or_else(PoisonError::into_inner).note_end(session_key, TurnEnd { awaits_human: true, ..TurnEnd::default() });
    }
}
