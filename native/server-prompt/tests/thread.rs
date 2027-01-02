//! The thread with fake ports: who owns which column, branches and streams.
//! (`server/utils-message-persistence.test.ts` is where these rules come from.)

use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Barrier, Mutex};

use serde_json::{json, Value};
use topics_server_core::rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use topics_server_core::rusqlite::{types::Value as SqlValue, Connection};
use topics_server_prompt::ports::{BlocksColumn, ThreadPorts};
use topics_server_prompt::{Author, EndStreamOpts, LoadOpts, SkeletonEntry, SkeletonRow, StreamRegistry, Thread, ThreadError};

#[derive(Default)]
struct Fake {
    ids: Cell<u32>,
    /// Run once, between the reading of a row and its writing back.
    between: RefCell<Option<Box<dyn FnOnce()>>>,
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
        if let Some(between) = self.between.take() {
            between();
        }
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

const SCHEMA: &str = "CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, role TEXT, content TEXT, thinking TEXT, tool_calls TEXT,
           blocks TEXT, media TEXT, partial INTEGER, streamed_at TEXT, plan_status TEXT, timestamp TEXT, sort_order INTEGER,
           parent_id TEXT, branch_index INTEGER, latency_ms INTEGER, usage_prompt_tokens INTEGER, usage_completion_tokens INTEGER,
           cost_cents INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER, cache_creation_1h_tokens INTEGER,
           model TEXT, author_person_id TEXT, author_device_id TEXT, end_reason TEXT, client_message_id TEXT);
         CREATE TABLE active_branches (parent_id TEXT, session_key TEXT, active_branch_index INTEGER, PRIMARY KEY (parent_id, session_key));
         CREATE TABLE topic_pinned_messages (topic_id TEXT, message_id TEXT);
         CREATE TABLE mentions (message_id TEXT);
         CREATE TABLE compaction_markers (after_message_id TEXT);";

fn database() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(SCHEMA).unwrap();
    db
}

/// The strip of a running child asks this every few seconds, and the chat may be long.
/// Counted in steps of the database, not in time.
/// @covers PERF-IDLE-READS-01
#[test]
fn the_last_answer_of_a_long_chat_is_found_without_reading_it() {
    let mut db = database();
    db.execute_batch("CREATE INDEX messages_order ON messages(session_key, sort_order);
         WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
         INSERT INTO messages (id, session_key, role, content, partial, timestamp, sort_order, parent_id, branch_index)
         SELECT 'm' || i, 's', iif(i % 2, 'user', 'assistant'), 'said ' || i, 0, 't', i, iif(i = 1, NULL, 'm' || (i - 1)), 0 FROM n;
         INSERT INTO messages (id, session_key, role, content, partial, timestamp, sort_order, parent_id, branch_index) VALUES ('q', 's', 'user', 'and now?', 0, 't', 3001, 'm3000', 0);").unwrap();
    let steps = Arc::new(Mutex::new(0));
    let counted = steps.clone();
    let _ = db.progress_handler(10, Some(move || {
        *counted.lock().unwrap() += 10;
        false
    }));
    let ports = Fake::default();
    let thread = Thread::new(&db, &ports);
    let last = thread.last_answer("s").unwrap();
    assert_eq!((last.len(), &last[0]["id"], &last[0]["content"]), (1, &json!("m3000"), &json!("said 3000")));
    assert!(*steps.lock().unwrap() < 1_000, "{} steps to find the last of 3001 messages", steps.lock().unwrap());
    assert!(thread.last_answer("nobody").unwrap().is_empty());
}

const WRITERS: usize = 20;
/// Chats written one after the other: one alone can pass by luck.
const ROUNDS: usize = 5;

fn shared_file(name: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!("thread-{name}-{}.db", std::process::id()));
    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
    }
    let db = Connection::open(&path).unwrap();
    db.execute_batch("PRAGMA journal_mode = WAL").unwrap();
    db.execute_batch(SCHEMA).unwrap();
    path
}

/// `write` on every chat from [`WRITERS`] connections, released together. No write may fail.
fn all_at_once(path: &Path, write: impl Fn(&Thread, &str, usize) -> Result<(), ThreadError> + Sync) {
    let start = Barrier::new(WRITERS);
    // Told at the end: a writer that stops early would leave the others at the barrier.
    let failed = Mutex::new(Vec::new());
    std::thread::scope(|scope| {
        for writer in 0..WRITERS {
            let (start, write, failed) = (&start, &write, &failed);
            scope.spawn(move || {
                let db = Connection::open(path).unwrap();
                db.busy_timeout(std::time::Duration::from_secs(10)).unwrap();
                let ports = Fake { ids: Cell::new(1_000 * (writer as u32 + 1)), ..Fake::default() };
                for round in 0..ROUNDS {
                    start.wait();
                    if let Err(error) = write(&Thread::new(&db, &ports), &format!("s{round}"), writer) {
                        failed.lock().unwrap().push(error.to_string());
                    }
                }
            });
        }
    });
    let failed = failed.into_inner().unwrap();
    assert!(failed.is_empty(), "{} writes failed: {failed:?}", failed.len());
}

/// `(id, parent, order, branch)` of a chat, by order.
fn rows_of(db: &Connection, session: &str) -> Vec<(String, Option<String>, i64, i64)> {
    db.prepare("SELECT id, parent_id, sort_order, branch_index FROM messages WHERE session_key = ? ORDER BY sort_order, rowid")
        .unwrap()
        .query_map([session], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

/// @covers CHAT-PERSIST-04
#[test]
fn messages_arriving_together_make_one_chain() {
    let path = shared_file("chain");
    all_at_once(&path, |thread, session, writer| {
        if writer % 2 == 0 {
            thread.append_local_message(session, "user", &format!("m{writer}"), &Author::default(), None, None).map(drop)
        } else {
            thread.create_partial_message(session, "assistant").map(drop)
        }
    });
    let (db, ports) = (Connection::open(&path).unwrap(), Fake::default());
    for round in 0..ROUNDS {
        let session = format!("s{round}");
        let rows = rows_of(&db, &session);
        let orders: Vec<i64> = rows.iter().map(|r| r.2).collect();
        assert_eq!(orders, (0..WRITERS as i64).collect::<Vec<_>>());
        for (i, row) in rows.iter().enumerate() {
            assert_eq!(row.1.as_ref(), i.checked_sub(1).map(|before| &rows[before].0), "row {i} hangs from the one before it");
        }
        assert_eq!(Thread::new(&db, &ports).load_active_thread(&session, LoadOpts::LEAN).unwrap().len(), WRITERS);
    }
}

/// @covers CHAT-PERSIST-04
#[test]
fn a_turn_taken_back_twice_together_keeps_one_row() {
    let path = shared_file("reattach");
    all_at_once(&path, |thread, session, _| thread.reuse_or_create_partial_for_reattach(session).map(drop));
    let db = Connection::open(&path).unwrap();
    for round in 0..ROUNDS {
        assert_eq!(rows_of(&db, &format!("s{round}")).len(), 1);
    }
}

/// @covers CHAT-PERSIST-04
#[test]
fn versions_made_together_stay_versions() {
    let path = shared_file("versions");
    let (db, ports) = (Connection::open(&path).unwrap(), Fake::default());
    let thread = Thread::new(&db, &ports);
    let parents: Vec<String> = (0..ROUNDS)
        .map(|round| thread.append_local_message(&format!("s{round}"), "user", "q", &Author::default(), None, None).unwrap()["id"].as_str().unwrap().into())
        .collect();
    all_at_once(&path, |thread, session, writer| {
        let parent = &parents[session[1..].parse::<usize>().unwrap()];
        if writer % 2 == 0 {
            thread.create_branch_message(session, parent, "assistant", "again", &Author::default()).map(drop)
        } else {
            thread.create_branch_partial_message(session, parent).map(drop)
        }
    });
    for (round, parent) in parents.iter().enumerate() {
        let rows = rows_of(&db, &format!("s{round}"));
        let versions: HashSet<i64> = rows[1..].iter().map(|r| r.3).collect();
        assert_eq!(versions, (0..WRITERS as i64).collect(), "every version has its own number");
        assert!(rows[1..].iter().all(|r| r.1.as_ref() == Some(parent)));
        assert_eq!(rows.iter().map(|r| r.2).collect::<HashSet<_>>().len(), WRITERS + 1);
        assert_eq!(thread.load_active_thread(&format!("s{round}"), LoadOpts::LEAN).unwrap()[1]["siblingCount"], WRITERS);
    }
}

/// Under the lock every other writer waits, and the first read of a long chat takes seconds.
///
/// @covers CHAT-PERSIST-04
#[test]
fn a_chat_is_read_before_the_write_lock_is_taken() {
    type Write = fn(&Thread) -> Result<(), ThreadError>;
    let writers: [(&str, Write); 4] = [
        ("append", |t| t.append_local_message("s", "user", "hi", &Author::default(), None, None).map(drop)),
        ("answer", |t| t.create_partial_message("s", "assistant").map(drop)),
        ("reattach", |t| t.reuse_or_create_partial_for_reattach("s").map(drop)),
        ("headstone", |t| t.reuse_headstone_or_create("s").map(drop)),
    ];
    for (name, write) in writers {
        let (mut db, ports) = (database(), Fake::default());
        let steps = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&steps);
        db.authorizer(Some(move |context: AuthContext<'_>| {
            match context.action {
                AuthAction::Transaction { .. } => seen.lock().unwrap().push("lock"),
                AuthAction::Read { table_name: "messages", column_name: "parent_id" } => seen.lock().unwrap().push("chat"),
                _ => {}
            }
            Authorization::Allow
        }))
        .unwrap();
        write(&Thread::new(&db, &ports)).unwrap();
        let steps = steps.lock().unwrap();
        assert!(steps.contains(&"lock"), "{name}: {steps:?}");
        assert_eq!(steps.first(), Some(&"chat"), "{name} takes the lock and then reads the chat: {steps:?}");
    }
}

/// A write that reads first used to be refused at once when another one landed in between.
#[test]
fn a_message_removed_while_others_write_is_never_refused() {
    let path = shared_file("removed");
    all_at_once(&path, |thread, session, writer| {
        let row = thread.append_local_message(session, "assistant", &format!("m{writer}"), &Author::default(), None, None)?;
        thread.delete_message_subtree(session, row["id"].as_str().unwrap()).map(drop)
    });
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

/// The answer to a question is written on its row while the turn it freed runs to its end. Until 01/01 the
/// answer, read before the end and written after it, opened the row again and put the old blocks back: a chat
/// that had ended well said "turn cut halfway", and its last words were gone at the next reading.
///
/// @covers CHAT-CLOSE-05
#[test]
fn a_turn_that_ends_while_its_row_is_patched_stays_ended() {
    for patch_fields in [true, false] {
        let path = shared_file(if patch_fields { "ends-meanwhile-tool" } else { "ends-meanwhile-body" });
        let connect = |path: &Path| {
            let db = Connection::open(path).unwrap();
            db.busy_timeout(std::time::Duration::from_secs(10)).unwrap();
            db
        };
        let (db, ports) = (connect(&path), Fake::default());
        let thread = Thread::new(&db, &ports);
        let id = thread.create_partial_message("s", "assistant").unwrap()["id"].as_str().unwrap().to_string();
        let map = |v: Value| v.as_object().unwrap().clone();
        let asked = json!([{ "kind": "tool", "toolCall": { "id": "ask", "status": "waiting_for_input" } }]);
        thread.update_last_message("s", &map(json!({ "blocks": asked })), Some(&id)).unwrap();

        let ending = Arc::new(Mutex::new(None));
        let (ended, row, file) = (ending.clone(), id.clone(), path.clone());
        *ports.between.borrow_mut() = Some(Box::new(move || {
            *ended.lock().unwrap() = Some(std::thread::spawn(move || {
                let (db, ports) = (connect(&file), Fake::default());
                let last = json!([{ "kind": "tool", "toolCall": { "id": "ask", "status": "success" } }, { "kind": "text", "text": "the last words" }]);
                let end = json!({ "content": "the last words", "blocks": last, "partial": false, "streamedAt": null, "endReason": "done" });
                Thread::new(&db, &ports).update_last_message("s", end.as_object().unwrap(), Some(&row)).unwrap();
            }));
            // Long enough for the end to be written, where nothing holds it back.
            std::thread::sleep(std::time::Duration::from_millis(300));
        }));
        if patch_fields {
            thread.update_tool_call_fields("s", "ask", &map(json!({ "status": "success", "userResponse": "Two" })), Some(&id)).unwrap();
        } else {
            thread.update_last_message("s", &map(json!({ "blocks": asked })), Some(&id)).unwrap();
        }
        ending.lock().unwrap().take().expect("the turn ended meanwhile").join().unwrap();

        let (partial, end_reason, blocks): (i64, Option<String>, String) =
            db.query_row("SELECT partial, end_reason, blocks FROM messages WHERE id = ?", [&id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
        assert_eq!((partial, end_reason.as_deref()), (0, Some("done")), "tool fields: {patch_fields}");
        assert!(blocks.contains("the last words"), "{blocks}");
    }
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
