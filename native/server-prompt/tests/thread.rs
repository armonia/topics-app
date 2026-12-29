//! The thread with fake ports: who owns which column, branches and streams.
//! (`server/utils-message-persistence.test.ts` is where these rules come from.)

use std::cell::Cell;

use serde_json::{json, Value};
use topics_server_core::rusqlite::{types::Value as SqlValue, Connection};
use topics_server_prompt::ports::{BlocksColumn, ThreadPorts};
use topics_server_prompt::{Author, EndStreamOpts, LoadOpts, SkeletonEntry, SkeletonRow, StreamRegistry, Thread, ThreadError};

#[derive(Default)]
struct Fake {
    ids: Cell<u32>,
}

fn text(value: Option<&Value>) -> Option<String> {
    value.filter(|v| !v.is_null()).map(Value::to_string)
}

impl ThreadPorts for Fake {
    fn new_id(&self) -> String {
        self.ids.set(self.ids.get() + 1);
        format!("id-{}", self.ids.get())
    }
    fn now_ms(&self) -> i64 {
        1_000
    }
    fn decode_col(&self, column: &SqlValue) -> Option<String> {
        match column {
            SqlValue::Text(t) => Some(t.clone()),
            _ => None,
        }
    }
    fn encode_col(&self, text: &str) -> SqlValue {
        SqlValue::Text(text.into())
    }
    fn parse_tool_call_detail(&self, detail: &Value) -> Result<Value, String> {
        if detail["type"] == "shell" {
            Ok(detail.clone())
        } else {
            Err("unknown".into())
        }
    }
    fn known_detail_type(&self, kind: &str) -> bool {
        kind == "shell"
    }
    fn redact_deep(&self, value: Value) -> Value {
        value
    }
    fn tool_calls_for_disk(&self, calls: Option<&Value>) -> Option<String> {
        text(calls)
    }
    fn tool_calls_column_for_row(&self, calls: Option<&Value>, _blocks: Option<&Value>) -> Option<String> {
        text(calls)
    }
    fn blocks_for_disk(&self, blocks: &Value) -> Option<String> {
        text(Some(blocks))
    }
    fn blocks_column(&self, blocks: Option<&Value>, _is_final: bool) -> BlocksColumn {
        BlocksColumn { value: text(blocks).map(SqlValue::Text).unwrap_or(SqlValue::Null), split: None }
    }
    fn write_split_row(
        &self,
        _db: &Connection,
        _message_id: &str,
        column: &BlocksColumn,
        write: &mut dyn FnMut(&SqlValue) -> Result<(), ThreadError>,
    ) -> Result<(), ThreadError> {
        write(&column.value)
    }
    fn restore_from_store(&self, _db: &Connection, _message_id: &str, _blocks: &mut Value) {}
    fn walk_active_thread(&self, _rows: &[SkeletonRow], _active: &dyn Fn(&str) -> Option<i64>) -> Vec<SkeletonEntry> {
        Vec::new()
    }
    fn keep_first_times(&self, _existing: &Value, incoming: Value) -> Value {
        incoming
    }
    fn has_machine_mark(&self, _blocks: Option<&Value>) -> bool {
        false
    }
    fn is_reusable_headstone(&self, _row: Option<&Value>, _now_ms: i64) -> bool {
        false
    }
    fn is_empty_assistant_turn(&self, message: &Value) -> bool {
        message["content"].as_str().is_none_or(str::is_empty)
    }
    fn close_questions_answered_by(&self, _db: &Connection, _session_key: &str, _content: &str) -> Option<String> {
        None
    }
    fn on_questions_answered(&self, _topic_id: &str) {}
    fn release_human_hold(&self, _session_key: &str, _reason: &str) {}
    fn close_watches_of_session(&self, _session_key: &str) {}
    fn announce_turn_ended(&self, _session_key: &str) {}
    fn set_route_turn(&self, _session_key: &str, _on: bool) {}
    fn note_turn_awaits_human(&self, _session_key: &str) {}
}

fn database() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, role TEXT, content TEXT, thinking TEXT, tool_calls TEXT,
           blocks TEXT, media TEXT, partial INTEGER, streamed_at TEXT, plan_status TEXT, timestamp TEXT, sort_order INTEGER,
           parent_id TEXT, branch_index INTEGER, latency_ms INTEGER, usage_prompt_tokens INTEGER, usage_completion_tokens INTEGER,
           cost_cents INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER, cache_creation_1h_tokens INTEGER,
           model TEXT, author_person_id TEXT, author_device_id TEXT, end_reason TEXT, client_message_id TEXT);
         CREATE TABLE active_branches (parent_id TEXT, session_key TEXT, active_branch_index INTEGER, PRIMARY KEY (parent_id, session_key));
         CREATE TABLE topic_pinned_messages (topic_id TEXT, message_id TEXT);
         CREATE TABLE mentions (message_id TEXT);
         CREATE TABLE compaction_markers (after_message_id TEXT);",
    )
    .unwrap();
    db
}

#[test]
fn every_writer_owns_its_columns() {
    let (db, ports) = (database(), Fake::default());
    let thread = Thread::new(&db, &ports);
    thread.append_local_message("s", "user", "hi", &Author::default(), None, None).unwrap();
    thread.create_partial_message("s", "assistant").unwrap();
    thread.append_to_last_message("s", "body", Some("think")).unwrap();
    let call = json!({ "id": "t", "status": "running" });
    thread.add_tool_call_to_last_message("s", &call, false, None).unwrap();
    thread.update_tool_call_result("s", "t", "out", None, None, false, None).unwrap();
    let done = thread.finalize_last_message("s").unwrap().unwrap();
    assert!(!done.contains_key("partial"));
    let last = thread.load_active_thread("s", LoadOpts::default()).unwrap().pop().unwrap();
    assert_eq!(last["content"], "body");
    assert_eq!(last["thinking"], "think");
    assert_eq!(last["toolCalls"][0]["result"], "out");
    assert_eq!(last["toolCalls"][0]["status"], "success");
}

#[test]
fn deleting_a_branch_keeps_the_siblings_dense() {
    let (db, ports) = (database(), Fake::default());
    let thread = Thread::new(&db, &ports);
    let root = thread.append_local_message("s", "user", "q", &Author::default(), None, None).unwrap();
    let parent = root["id"].as_str().unwrap();
    let ids: Vec<String> = (0..3)
        .map(|i| {
            let m = thread.create_branch_message("s", parent, "assistant", &format!("v{i}"), &Author::default()).unwrap();
            m["id"].as_str().unwrap().to_string()
        })
        .collect();
    assert!(thread.delete_message_subtree("s", &ids[1]).unwrap());
    let left = thread.get_sibling_messages(parent).unwrap();
    let index: Vec<i64> = left.iter().map(|m| m["branchIndex"].as_i64().unwrap()).collect();
    assert_eq!(index, [0, 1]);
    assert_eq!(thread.load_active_thread("s", LoadOpts::LEAN).unwrap()[1]["content"], "v2");
    assert!(!thread.delete_message_subtree("s", "gone").unwrap());
}

#[test]
fn ending_a_turn_leaves_the_question_open_and_brings_back_the_shadowed_one() {
    let (db, ports) = (database(), Fake::default());
    let thread = Thread::new(&db, &ports);
    let row = thread.create_partial_message("s", "assistant").unwrap();
    let id = row["id"].as_str().unwrap();
    for call in [json!({ "id": "run", "status": "running" }), json!({ "id": "ask", "status": "waiting_for_input" })] {
        thread.add_tool_call_to_last_message("s", &call, false, None).unwrap();
    }
    let mut streams = StreamRegistry::default();
    streams.start_stream(&thread, "s", "earlier", None, false, false);
    streams.start_stream(&thread, "s", id, None, false, false);
    let ended = streams.end_stream(&thread, "s", &EndStreamOpts::default()).announce(&ports, "s");
    assert_eq!(ended.len(), 1);
    assert_eq!(ended[0]["id"], "run");
    assert_eq!(streams.is_streaming("s").map(|s| s.message_id.as_str()), Some("earlier"));
    let saved = thread.get_message_by_id(id).unwrap().unwrap();
    assert_eq!(saved["toolCalls"][1]["status"], "waiting_for_input");
    assert_eq!(saved["toolCalls"][1]["askerGone"], true);
}

/// @covers OUTBOUND-06
#[test]
fn ending_a_turn_expires_its_google_confirmation() {
    let (db, ports) = (database(), Fake::default());
    let thread = Thread::new(&db, &ports);
    let row = thread.create_partial_message("s", "assistant").unwrap();
    let id = row["id"].as_str().unwrap();
    let call = json!({ "id": "g1", "name": "mcp__topics__google_call", "status": "waiting_for_input" });
    thread.add_tool_call_to_last_message("s", &call, false, None).unwrap();
    let mut streams = StreamRegistry::default();
    streams.start_stream(&thread, "s", id, None, false, false);
    assert_eq!(streams.end_stream(&thread, "s", &EndStreamOpts::default()).announce(&ports, "s").len(), 1);
    let saved = thread.get_message_by_id(id).unwrap().unwrap();
    assert_eq!(saved["toolCalls"][0]["status"], "error");
}
