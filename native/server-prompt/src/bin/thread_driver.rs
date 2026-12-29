//! Parity driver of the thread area. Like `driver`, one JSON request per line,
//! but the ports call back into the test, which answers with Bun's own
//! functions: `{"call":name,"args":[..]}` out, one line with the value in.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::io::{BufRead, Write};

use serde_json::{json, Value};
use topics_server_core::rusqlite::{types::Value as SqlValue, Connection, OptionalExtension};
use topics_server_prompt::ports::{BlocksColumn, ThreadPorts};
use topics_server_prompt::{jsx, Author, EndStreamOpts, LoadOpts, Message, SkeletonEntry, SkeletonRow, StreamRegistry, Thread, ThreadError};

fn read_line() -> Option<Value> {
    let mut line = String::new();
    if std::io::stdin().lock().read_line(&mut line).ok()? == 0 {
        return None;
    }
    serde_json::from_str(&line).ok()
}

fn write_line(value: &Value) {
    let mut out = std::io::stdout();
    let _ = writeln!(out, "{}", jsx::stringify(value)).and_then(|_| out.flush());
}

fn call(name: &str, args: Value) -> Value {
    write_line(&json!({ "call": name, "args": args }));
    read_line().unwrap_or(Value::Null)
}

fn wire(value: &SqlValue) -> Value {
    match value {
        SqlValue::Null => Value::Null,
        SqlValue::Integer(i) => json!(i),
        SqlValue::Real(f) => json!(f),
        SqlValue::Text(t) => json!(t),
        SqlValue::Blob(b) => json!({ "blob": b }),
    }
}

fn unwire(value: &Value) -> SqlValue {
    match value {
        Value::Null => SqlValue::Null,
        Value::String(s) => SqlValue::Text(s.clone()),
        Value::Object(o) => SqlValue::Blob(o["blob"].as_array().into_iter().flatten().filter_map(Value::as_u64).map(|b| b as u8).collect()),
        other => SqlValue::Integer(other.as_i64().unwrap_or(0)),
    }
}

#[derive(Default)]
struct Bridge {
    ids: Cell<u64>,
    now: Cell<i64>,
    log: RefCell<Vec<String>>,
}

impl Bridge {
    fn note(&self, line: String) {
        self.log.borrow_mut().push(line);
    }
}

impl ThreadPorts for Bridge {
    fn new_id(&self) -> String {
        self.ids.set(self.ids.get() + 1);
        format!("id-{}", self.ids.get())
    }
    fn now_ms(&self) -> i64 {
        self.now.get()
    }
    fn decode_col(&self, column: &SqlValue) -> Option<String> {
        match column {
            SqlValue::Null => None,
            SqlValue::Text(t) => Some(t.clone()),
            other => call("decodeCol", json!([wire(other)])).as_str().map(str::to_string),
        }
    }
    fn encode_col(&self, text: &str) -> SqlValue {
        unwire(&call("encodeCol", json!([text])))
    }
    fn parse_tool_call_detail(&self, detail: &Value) -> Result<Value, String> {
        let mut answer = call("parseDetail", json!([detail]));
        match answer["ok"].as_bool() {
            Some(true) => Ok(answer["data"].take()),
            _ => Err(answer["error"].as_str().unwrap_or_default().to_string()),
        }
    }
    fn known_detail_type(&self, kind: &str) -> bool {
        call("knownType", json!([kind])) == true
    }
    fn redact_deep(&self, value: Value) -> Value {
        call("redactDeep", json!([value]))
    }
    fn tool_calls_for_disk(&self, calls: Option<&Value>) -> Option<String> {
        call("toolCallsForDisk", json!([calls])).as_str().map(str::to_string)
    }
    fn tool_calls_column_for_row(&self, calls: Option<&Value>, blocks: Option<&Value>) -> Option<String> {
        call("toolCallsColumnForRow", json!([calls, blocks])).as_str().map(str::to_string)
    }
    fn blocks_for_disk(&self, blocks: &Value) -> Option<String> {
        call("blocksForDisk", json!([blocks])).as_str().map(str::to_string)
    }
    fn blocks_column(&self, blocks: Option<&Value>, is_final: bool) -> BlocksColumn {
        let answer = call("blocksColumn", json!([blocks, is_final]));
        BlocksColumn { value: unwire(&answer["value"]), split: (!answer["split"].is_null()).then(|| std::sync::Arc::new(answer["split"].clone()) as _) }
    }
    fn write_split_row(
        &self,
        db: &Connection,
        message_id: &str,
        column: &BlocksColumn,
        write: &mut dyn FnMut(&SqlValue) -> Result<(), ThreadError>,
    ) -> Result<(), ThreadError> {
        if let Some(split) = column.split.as_ref().and_then(|s| s.downcast_ref::<Value>()) {
            db.execute(
                "INSERT OR REPLACE INTO message_tool_outputs (message_id, body) VALUES (?1, ?2)",
                (message_id, unwire(split)),
            )?;
        }
        write(&column.value)
    }
    fn restore_from_store(&self, db: &Connection, message_id: &str, blocks: &mut Value) {
        let body: Option<SqlValue> = db
            .query_row("SELECT body FROM message_tool_outputs WHERE message_id = ?1", [message_id], |r| r.get(0))
            .optional()
            .ok()
            .flatten();
        let restored = call("restore", json!([blocks, body.as_ref().map(wire)]));
        *blocks = restored;
    }
    fn walk_active_thread(&self, rows: &[SkeletonRow], active_branch_of: &dyn Fn(&str) -> Option<i64>) -> Vec<SkeletonEntry> {
        let wired: Vec<Value> = rows
            .iter()
            .map(|r| json!({ "id": r.id, "parent_id": r.parent_id, "branch_index": r.branch_index, "partial": r.partial }))
            .collect();
        let mut active = serde_json::Map::new();
        for key in std::iter::once("__root__").chain(rows.iter().map(|r| r.id.as_str())) {
            if let Some(index) = active_branch_of(key) {
                active.insert(key.to_string(), json!(index));
            }
        }
        let by_id: HashMap<&str, &SkeletonRow> = rows.iter().map(|r| (r.id.as_str(), r)).collect();
        call("walk", json!([wired, active]))
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|n| {
                Some(SkeletonEntry {
                    row: (*by_id.get(n["id"].as_str()?)?).clone(),
                    sibling_count: n["siblingCount"].as_u64()? as usize,
                    active_branch_index: n["activeBranchIndex"].as_i64()?,
                })
            })
            .collect()
    }
    fn keep_first_times(&self, existing: &Value, incoming: Value) -> Value {
        call("keepFirstTimes", json!([existing, incoming]))
    }
    fn has_machine_mark(&self, blocks: Option<&Value>) -> bool {
        call("hasMachineMark", json!([blocks])) == true
    }
    fn is_reusable_headstone(&self, row: Option<&Value>, now_ms: i64) -> bool {
        call("headstone", json!([row, now_ms])) == true
    }
    fn is_empty_assistant_turn(&self, message: &Value) -> bool {
        call("emptyTurn", json!([message])) == true
    }
    fn close_questions_answered_by(&self, _db: &Connection, session_key: &str, content: &str) -> Option<String> {
        call("closeQuestions", json!([session_key, content])).as_str().map(str::to_string)
    }
    fn on_questions_answered(&self, topic_id: &str) {
        self.note(format!("answered {topic_id}"));
    }
    fn release_human_hold(&self, session_key: &str, reason: &str) {
        self.note(format!("release {session_key} {reason}"));
    }
    fn close_watches_of_session(&self, session_key: &str) {
        self.note(format!("watches {session_key}"));
    }
    fn announce_turn_ended(&self, session_key: &str) {
        self.note(format!("ended {session_key}"));
    }
    fn set_route_turn(&self, session_key: &str, on: bool) {
        self.note(format!("route {session_key} {on}"));
    }
    fn note_turn_awaits_human(&self, session_key: &str) {
        self.note(format!("awaits {session_key}"));
    }
}

fn str_of(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn map_of(value: &Value) -> Message {
    value.as_object().cloned().unwrap_or_default()
}

fn list_of(value: &Value) -> Vec<Message> {
    value.as_array().into_iter().flatten().map(map_of).collect()
}

fn opts_of(value: &Value) -> LoadOpts {
    let flag = |key: &str| value[key].as_bool().unwrap_or(true);
    LoadOpts { with_blocks: flag("withBlocks"), with_tool_calls: flag("withToolCalls"), with_tool_outputs: flag("withToolOutputs") }
}

fn run(thread: &Thread<'_>, streams: &mut StreamRegistry, op: &str, a: &[Value]) -> Result<Value, ThreadError> {
    let arg = |i: usize| a.get(i).unwrap_or(&Value::Null);
    let s = |i: usize| str_of(arg(i));
    let opt = |i: usize| arg(i).as_str();
    let author = |v: &Value| Author {
        person_id: v["authorPersonId"].as_str().map(str::to_string),
        device_id: v["authorDeviceId"].as_str().map(str::to_string),
    };
    let some = |m: Option<Message>| m.map(Value::Object).unwrap_or(Value::Null);
    let list = |m: Vec<Message>| Value::Array(m.into_iter().map(Value::Object).collect());
    Ok(match op {
        "loadActiveThread" => list(thread.load_active_thread(s(0), opts_of(arg(1)))?),
        "loadHistory" => json!(topics_server_prompt::load_history(thread.db, s(0))?),
        "loadThreadSkeleton" => list(thread.load_thread_skeleton(s(0), arg(1) == &Value::Bool(true))?),
        "loadThreadWindow" => {
            let number = |i: usize| arg(i).as_f64().unwrap_or(f64::NAN);
            let window = thread.load_thread_window(s(0), number(1), number(2))?;
            json!({ "messages": window.messages, "total": window.total })
        }
        "hydrate" => {
            let mut messages = list_of(arg(0));
            thread.hydrate_message_bodies(&mut messages, arg(1) != &Value::Bool(false))?;
            list(messages)
        }
        "count" => json!(thread.count_messages_by_session(s(0))?),
        "messagesPath" => json!(topics_server_prompt::messages_path(s(0), s(1))),
        "save" => {
            thread.save_local_messages(s(0), &list_of(arg(1)))?;
            Value::Null
        }
        "append" => Value::Object(thread.append_local_message(
            s(0),
            s(1),
            s(2),
            &author(arg(3)),
            (!arg(4).is_null()).then(|| arg(4)),
            opt(5),
        )?),
        "appendImported" => {
            thread.append_imported_messages(s(0), &list_of(arg(1)))?;
            Value::Null
        }
        "createPartial" => Value::Object(thread.create_partial_message(s(0), s(1))?),
        "reattach" => Value::Object(thread.reuse_or_create_partial_for_reattach(s(0))?),
        "headstone" => Value::Object(thread.reuse_headstone_or_create(s(0))?),
        "updateLast" => some(thread.update_last_message(s(0), &map_of(arg(1)), arg(2)["rowId"].as_str())?),
        "appendToLast" => some(thread.append_to_last_message(s(0), s(1), opt(2))?),
        "finalizeLast" => some(thread.finalize_last_message(s(0))?),
        "addToolCall" => some(thread.add_tool_call_to_last_message(
            s(0),
            arg(1),
            arg(2)["mirroredInBlocks"] == true,
            arg(2)["rowId"].as_str(),
        )?),
        "toolResult" => some(thread.update_tool_call_result(
            s(0),
            s(1),
            s(2),
            opt(3),
            arg(4).as_object(),
            arg(5)["mirroredInBlocks"] == true,
            arg(5)["rowId"].as_str(),
        )?),
        "toolFields" => some(thread.update_tool_call_fields(s(0), s(1), &map_of(arg(2)), arg(3)["rowId"].as_str())?),
        "getById" => some(thread.get_message_by_id(s(0))?),
        "sessionKeyOf" => json!(thread.get_message_session_key(s(0))?),
        "branch" => Value::Object(thread.create_branch_message(s(0), s(1), s(2), s(3), &author(arg(4)))?),
        "branchPartial" => Value::Object(thread.create_branch_partial_message(s(0), s(1))?),
        "deleteSubtree" => json!(thread.delete_message_subtree(s(0), s(1))?),
        "discardEmpty" => json!(thread.discard_if_empty_turn(s(0), arg(1).as_object())?),
        "switchBranch" => {
            thread.switch_active_branch(s(0), s(1), arg(2).as_i64().unwrap_or(0))?;
            Value::Null
        }
        "siblings" => list(thread.get_sibling_messages(s(0))?),
        "startStream" => {
            streams.start_stream(thread, s(0), s(1), None, false, false);
            Value::Null
        }
        "streamContent" => {
            streams.update_stream_content(thread.ports.now_ms(), s(0), s(1), s(2));
            json!(streams.stream_content(s(0)).map(|(c, t, id)| json!({ "content": c, "thinking": t, "messageId": id })))
        }
        "isStreaming" => json!(streams.is_streaming(s(0)).map(|x| x.message_id.clone())),
        "endStream" => {
            let o = arg(1);
            let opts = EndStreamOpts {
                keep_awaiting: o["keepAwaiting"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect(),
                closed_because: o["closedBecause"].as_str().map(str::to_string),
                row_id: o["rowId"].as_str().map(str::to_string),
                cancel_questions: o["cancelQuestions"] == true,
            };
            Value::Array(streams.end_stream(thread, s(0), &opts).announce(thread.ports, s(0)))
        }
        "statements" => {
            let columns = |list: bool| {
                if list {
                    topics_server_prompt::thread::statements::topic_list_columns(thread.db)
                } else {
                    topics_server_prompt::thread::statements::topic_scan_columns(thread.db)
                }
            };
            json!({
                "all": topics_server_prompt::thread::statements::ALL,
                "scan": columns(false)?,
                "list": columns(true)?,
            })
        }
        other => return Err(ThreadError::Type(format!("unknown op {other}"))),
    })
}

fn main() {
    let bridge = Bridge::default();
    let mut connections: HashMap<String, Connection> = HashMap::new();
    let mut streams = StreamRegistry::default();
    while let Some(request) = read_line() {
        let path = str_of(&request["db"]).to_string();
        bridge.now.set(request["now"].as_i64().unwrap_or(0));
        bridge.ids.set(request["ids"].as_u64().unwrap_or(0));
        bridge.log.borrow_mut().clear();
        if !connections.contains_key(&path) {
            match Connection::open(&path).and_then(|db| db.pragma_update(None, "foreign_keys", true).map(|_| db)) {
                Ok(db) => connections.insert(path.clone(), db),
                Err(error) => {
                    write_line(&json!({ "error": error.to_string() }));
                    continue;
                }
            };
        }
        let Some(db) = connections.get(&path) else { continue };
        let thread = Thread::new(db, &bridge);
        let args = request["args"].as_array().cloned().unwrap_or_default();
        let mut answer = match run(&thread, &mut streams, str_of(&request["op"]), &args) {
            Ok(value) => json!({ "ok": value }),
            Err(error) => json!({ "error": error.to_string() }),
        };
        answer["log"] = json!(*bridge.log.borrow());
        answer["ids"] = json!(bridge.ids.get());
        write_line(&answer);
    }
}
