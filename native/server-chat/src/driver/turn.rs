//! Parity operations of the `turn` modules. Each takes a whole scenario and
//! answers its trace; the ports are the smallest fakes the scenario needs.

use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use base64::Engine;
use serde_json::{json, Value};
use topics_server_core::rusqlite::types::ValueRef;
use topics_server_core::rusqlite::Connection;

use crate::ports::*;
use crate::turn::headless_turns::*;
use crate::turn::turn_body_persist::{LiveBody, TurnBodyPersist};
use crate::turn::turn_ledger::{TurnEnd, TurnLedger, TurnSource};
use crate::turn::*;

fn s<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or("")
}

fn o<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v[key].as_str()
}

fn n(v: &Value, key: &str) -> i64 {
    v[key].as_i64().unwrap_or(0)
}

fn b(v: &Value, key: &str) -> bool {
    v[key].as_bool().unwrap_or(false)
}

fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v[key].as_array().map_or(&[], Vec::as_slice)
}

fn strings(v: &Value, key: &str) -> Vec<String> {
    list(v, key).iter().filter_map(|x| x.as_str().map(str::to_string)).collect()
}

fn open(args: &Value) -> Result<Connection, String> {
    Connection::open(s(args, "db")).map_err(|e| e.to_string())
}

fn source(name: &str) -> TurnSource {
    match name {
        "cli" => TurnSource::Cli,
        "boot" => TurnSource::Boot,
        _ => TurnSource::Route,
    }
}

fn ledger(args: &Value) -> Value {
    let mut ledger = TurnLedger::new(s(args, "boot"));
    let out: Vec<Value> = list(args, "ops")
        .iter()
        .map(|op| {
            let key = s(op, "key");
            match s(op, "do") {
                "set" => ledger.set(key, source(s(op, "source")), b(op, "on")).map(|t| t.to_json()).unwrap_or(Value::Null),
                "end" => {
                    ledger.note_end(key, TurnEnd { stopped: b(op, "stopped"), awaits_human: b(op, "awaitsHuman") });
                    Value::Null
                }
                "open" => {
                    let ignore: Vec<TurnSource> = strings(op, "ignore").iter().map(|x| source(x)).collect();
                    json!(ledger.is_open(key, &ignore))
                }
                "state" => ledger.state_of(key).to_json(),
                _ => ledger.snapshot().to_json(),
            }
        })
        .collect();
    Value::Array(out)
}

struct LogSink(Mutex<Vec<Value>>);

impl turn_steer::SteerSink for Arc<LogSink> {
    fn taken(&self, key: &str, item: &turn_steer::SteerItem) -> Result<(), String> {
        turn::lock(&self.0).push(json!(["taken", key, item.text]));
        Ok(())
    }
    fn returned(&self, key: &str, item: &turn_steer::SteerItem) -> Result<(), String> {
        turn::lock(&self.0).push(json!(["returned", key, item.text]));
        Ok(())
    }
}

use crate::turn;

fn steer(args: &Value) -> Value {
    let next = Mutex::new(0);
    let queue = turn_steer::TurnSteer::new(
        Arc::new(|| 1_000),
        Arc::new(move || {
            let mut n = turn::lock(&next);
            *n += 1;
            format!("steer-{n}")
        }),
    );
    let log = Arc::new(LogSink(Mutex::new(Vec::new())));
    queue.set_sink(Some(Arc::new(log.clone())));
    let mut targets = Vec::new();
    let item = |v: &Value| turn_steer::SteerItem { id: s(v, "id").to_string(), text: s(v, "text").to_string(), meta: v["meta"].clone() };
    for op in list(args, "ops") {
        let key = s(op, "key");
        let target = || targets.get(n(op, "target") as usize).cloned();
        let out = match s(op, "do") {
            "open" => {
                targets.push(queue.open(key));
                Value::Null
            }
            "offer" => queue.offer(key, s(op, "text"), json!({})).map(|i| json!(i.text)).unwrap_or(Value::Null),
            "forward" => {
                let log = log.clone();
                if let Some(t) = target() {
                    queue.forward_to(&t, Arc::new(move |i| {
                        let log = log.clone();
                        Box::new(move || turn::lock(&log.0).push(json!(["forward", i.text])))
                    }));
                }
                Value::Null
            }
            "take" => json!(target().map(|t| queue.take(&t))),
            "close" => {
                if let Some(t) = target() {
                    queue.close(&t, b(op, "stoppedByPerson"), b(op, "journalLost"));
                }
                Value::Null
            }
            "taken" => {
                queue.taken(key, &list(op, "items").iter().map(item).collect::<Vec<_>>());
                Value::Null
            }
            "left" => {
                queue.left_by_host(key, &list(op, "items").iter().map(item).collect::<Vec<_>>(), b(op, "stoppedByPerson"));
                Value::Null
            }
            "message" => {
                queue.note_message(key, s(op, "id"), s(op, "messageId"));
                Value::Null
            }
            "failed" => {
                queue.note_failed(key, s(op, "id"));
                Value::Null
            }
            _ => queue.state(key, s(op, "id")).map(|s| s.to_json()).unwrap_or(Value::Null),
        };
        turn::lock(&log.0).push(json!(["=", out]));
    }
    let out = turn::lock(&log.0).clone();
    Value::Array(out)
}

/// The rule of `block-persist-throttle.ts` with no timer: what a synchronous
/// run of Bun's does.
struct Doubling {
    last: Option<u64>,
    pending: Option<u64>,
}

impl PersistThrottle for Doubling {
    fn persist(&mut self, size: u64, force: bool) -> bool {
        let write = force || self.last.is_none_or(|last| size >= last * 2);
        self.pending = (!write).then_some(size);
        write
    }
    fn written(&mut self, size: u64) {
        self.last = Some(size);
    }
    fn failed(&mut self, size: u64) {
        self.pending = Some(size);
    }
    fn has_pending(&self) -> bool {
        self.pending.is_some()
    }
    fn deferred_due(&mut self) -> Option<u64> {
        self.pending.take()
    }
    fn dispose(&mut self) {
        self.pending = None;
    }
}

struct LogWriter {
    log: Vec<Value>,
    fail: bool,
}

impl RowWriter for LogWriter {
    fn update_last_message(&mut self, key: &str, updates: Value, row: &str) -> Result<(), String> {
        if self.fail {
            return Err("busy".into());
        }
        self.log.push(json!([key, updates, row]));
        Ok(())
    }
}

struct NoMerge;

impl ReattachMerge for NoMerge {
    fn merge_progress(&self, _: &Value, produced: &Value) -> Value {
        produced.clone()
    }
}

fn persist(args: &Value) -> Value {
    let mut persist = TurnBodyPersist::new("s", "row", Doubling { last: None, pending: None });
    let mut body = LiveBody::default();
    let mut writer = LogWriter { log: Vec::new(), fail: false };
    for op in list(args, "ops") {
        body.content.push_str(s(op, "text"));
        body.thinking.push_str(s(op, "thinking"));
        if let Some(block) = op.get("block") {
            body.blocks.push(block.clone());
        }
        writer.fail = b(op, "fail");
        let result = match s(op, "do") {
            "request" => persist.request(&body, b(op, "withText"), n(op, "size") as u64, b(op, "force"), &mut writer, &NoMerge),
            "flush" => persist.flush(&body, &mut writer, &NoMerge),
            "stop" => persist.stop(&body, &mut writer, &NoMerge),
            "dispose" => {
                persist.dispose();
                Ok(())
            }
            _ => Ok(()),
        };
        if let Err(error) = result {
            writer.log.push(json!(["threw", error]));
        }
    }
    Value::Array(writer.log)
}

struct FlushLog {
    name: String,
    row: Option<String>,
    fail: bool,
    log: Arc<Mutex<Vec<String>>>,
}

impl turn_body_flush::TurnWriter for FlushLog {
    fn flush(&self) -> Result<(), String> {
        turn::lock(&self.log).push(format!("flush {}", self.name));
        if self.fail { Err("busy".into()) } else { Ok(()) }
    }
    fn row_id(&self) -> Option<String> {
        self.row.clone()
    }
    fn stop(&self) -> Result<(), String> {
        turn::lock(&self.log).push(format!("stop {}", self.name));
        Ok(())
    }
    fn patch_tool(&self, id: &str, _: &Value) -> Result<(), String> {
        turn::lock(&self.log).push(format!("patch {} {id}", self.name));
        Ok(())
    }
}

fn flushers(args: &Value) -> Value {
    let registry = turn_body_flush::TurnBodyFlushers::default();
    let log = Arc::new(Mutex::new(Vec::new()));
    let mut handles = Vec::new();
    for op in list(args, "ops") {
        let key = s(op, "key");
        match s(op, "do") {
            "register" => handles.push(registry.register(key, Arc::new(FlushLog { name: s(op, "name").into(), row: o(op, "row").map(Into::into), fail: b(op, "fail"), log: log.clone() }))),
            "unregister" => {
                if let Some(h) = handles.get(n(op, "handle") as usize) {
                    registry.unregister(h);
                }
            }
            "flush" => {
                let done = registry.flush(key);
                turn::lock(&log).push(format!("= {done}"));
            }
            "stopRow" => registry.stop_turn_body_of(o(op, "row")),
            _ => registry.patch_live_tool(key, s(op, "tool"), &json!({})),
        }
    }
    let out = turn::lock(&log).clone();
    json!(out)
}

fn deadline(args: &Value) -> Value {
    let mut now = 0;
    let provider = b(args, "provider");
    let (mut deadline, mut sleep) = match provider {
        true => turn_deadline::TurnDeadline::arm_provider(args["ms"].as_i64(), now),
        false => turn_deadline::TurnDeadline::arm(n(args, "ms"), args["rearmMs"].as_i64(), now),
    };
    let mut out = vec![json!(sleep)];
    for op in list(args, "ops") {
        // Activity at an offset inside the current sleep, then the timer fires.
        if let Some(at) = op["activityAt"].as_i64() {
            deadline.note_activity(now + at);
        }
        now += sleep;
        match deadline.tick(now, b(op, "waiting")) {
            turn_deadline::Tick::Sleep(ms) => {
                sleep = ms;
                out.push(json!(ms));
            }
            _ => {
                out.push(json!("expired"));
                break;
            }
        }
    }
    Value::Array(out)
}

struct Actions;

impl AgentActions for Actions {
    fn stream_frame_action(&self, frame: &Value, last_tool: Option<&str>) -> Option<String> {
        if b(frame, "late") {
            return None;
        }
        let action = match s(frame, "type") {
            "stream:content_chunk" => "write",
            "stream:thinking_chunk" | "stream:tool_result" => "think",
            "stream:tool_call" => match frame["toolCall"]["name"].as_str().unwrap_or("") {
                "Bash" => "run",
                "Read" => "read",
                _ => "tool",
            },
            "stream:tool_permission_required" => "wait",
            "stream:tool_permission_resolved" => return Some(last_tool.unwrap_or("think").to_string()),
            "stream:error" => "error",
            "stream:end" => "clear",
            _ => return None,
        };
        Some(action.to_string())
    }
    fn is_tool_wait_name(&self, name: &str) -> bool {
        name == "wait_for_agent"
    }
}

fn feed(args: &Value) -> Value {
    let mut feed = stream_action_feed::StreamActionFeed::default();
    let out: Vec<Value> = list(args, "frames").iter().filter_map(|f| feed.observe(f, &Actions)).collect();
    json!({ "emitted": out, "current": feed.current(), "size": feed.size() })
}

/// The inputs of the parity run have nothing to strip.
struct NoStrip;

impl LeanToolCall for NoStrip {
    fn strip(&self, _: &Value) -> Option<Value> {
        None
    }
}

fn catchup(args: &Value) -> Value {
    let st = &args["stream"];
    let stream = stream_catchup_frame::CatchupStream {
        content: s(st, "content").into(),
        thinking: s(st, "thinking").into(),
        is_thinking: b(st, "isThinking"),
        message_id: s(st, "messageId").into(),
        retry: st.get("retry").cloned(),
        slow: b(st, "slow"),
        live_tool_tails: st["tails"].as_object().map(|m| m.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect::<HashMap<_, _>>()).unwrap_or_default(),
        replayed_blocks: st["replayed"].as_array().cloned().map(std::sync::Arc::new),
        replayed_tail: Vec::new(),
    };
    json!({
        "frame": stream_catchup_frame::build_stream_catchup_frame(s(args, "sessionKey"), o(args, "topicId"), &stream, &args["partial"], &NoStrip),
        "replayed": stream_catchup_frame::as_replayed(&args["partial"], Some(&stream)),
        "tails": stream_catchup_frame::with_live_tool_tails(&args["partial"], &stream.live_tool_tails),
    })
}

fn pure(args: &Value) -> Value {
    let empty: Vec<Value> = list(args, "messages").iter().map(|m| json!(shared_empty_turn::is_empty_assistant_turn(m))).collect();
    let sentinel: Vec<bool> = list(args, "texts").iter().map(|t| shared_empty_turn::is_no_content_sentinel(t.as_str())).collect();
    let wipe: Vec<Value> = list(args, "threads")
        .iter()
        .map(|t| shared_clear_messages_policy::should_honor_clear_messages(list(t, "messages"), t["rows"].as_u64().map(|r| r as usize)).to_json())
        .collect();
    let headstone: Vec<bool> = list(args, "rows")
        .iter()
        .map(|r| {
            let row = r.is_object().then(|| empty_turn_headstone::RowToReuse {
                role: s(r, "role").into(),
                content: s(r, "content").into(),
                tool_calls_json: o(r, "toolCallsJson").map(Into::into),
                blocks_json: o(r, "blocksJson").map(Into::into),
                timestamp: s(r, "timestamp").into(),
                partial: b(r, "partial"),
            });
            empty_turn_headstone::is_reusable_headstone(row.as_ref(), n(args, "now"), empty_turn_headstone::HEADSTONE_WINDOW_MS)
        })
        .collect();
    let blocks: Vec<Value> = list(args, "timelines")
        .iter()
        .map(|t| {
            let blocks = t.as_array().map(Vec::as_slice);
            let (text, cause, at) = ("\u{26a0}\u{fe0f}  cut  ", "stall", "2026-01-01T00:00:00.000Z");
            let mut own = blocks.map(<[Value]>::to_vec).unwrap_or_default();
            let kept = interrupted_turn_block::append_interrupted_verdict(&mut own, text, cause, at);
            json!({
                "block": interrupted_turn_block::interrupted_turn_block(blocks, text, cause, at),
                "appended": kept.then_some(own),
                "timeline": interrupted_turn_block::timeline_with_interrupted_verdict(blocks, text, cause, at),
                "verdict": verdetto_turno_interrotto::verdict_to_append(blocks, "why"),
                "truncated": turno_troncato::is_truncated("assistant", blocks),
            })
        })
        .collect();
    let billing: Vec<Value> = list(args, "errors")
        .iter()
        .map(|e| {
            let text = e.as_str().unwrap_or("");
            json!([shared_credit_exhausted::is_credit_exhausted(400, text), shared_credit_exhausted::matches_billing_failed(text)])
        })
        .collect();
    let history: Vec<Value> = list(args, "histories").iter().map(|h| json!(stray_turn_answer::final_text_of_history(h))).collect();
    let open: Vec<bool> = list(args, "patches").iter().map(|p| turn_body_flush::is_open_tool(list(p, "blocks"), s(p, "id"))).collect();
    let dates: Vec<Value> = list(args, "dates").iter().map(|d| json!(js_values::date_parse(d.as_str().unwrap_or("")))).collect();
    json!({
        "empty": empty, "sentinel": sentinel, "wipe": wipe, "headstone": headstone, "blocks": blocks,
        "billing": billing, "history": history, "open": open, "dates": dates,
        "paging": [shared_history_paging::HISTORY_FIRST_PAGE, shared_history_paging::HISTORY_PAGE_MAX_BYTES, shared_history_paging::HISTORY_FETCH_ALL, shared_history_paging::OLDER_STAGE_SCREENS as usize, shared_history_paging::OLDER_MERGE_SCREENS as usize],
    })
}

fn blob(args: &Value) -> Result<Value, String> {
    use topics_server_core::rusqlite::types::Value as Sql;
    let base64 = base64::engine::general_purpose::STANDARD;
    let encoded: Vec<Value> = list(args, "texts")
        .iter()
        .map(|t| match shared_message_blob::encode_col(t.as_str()) {
            Sql::Blob(bytes) => json!({ "blob": base64.encode(bytes) }),
            Sql::Text(text) => json!({ "text": text }),
            _ => Value::Null,
        })
        .collect();
    let decoded = list(args, "blobs")
        .iter()
        .map(|b| {
            let bytes = base64.decode(b.as_str().unwrap_or("")).map_err(|e| e.to_string())?;
            shared_message_blob::decode_col(ValueRef::Blob(&bytes))
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(json!({ "encoded": encoded, "decoded": decoded }))
}

struct Brake(Value);

impl QuotaBrake for Brake {
    fn project_is_paused(&self, _: &Connection, id: &str, _: i64) -> bool {
        strings(&self.0, "paused").iter().any(|p| p == id)
    }
    fn budget_folder_for_launch(&self, _: &Connection, _: Option<&str>, folder: Option<&str>, _: Option<&str>) -> Option<String> {
        folder.map(Into::into)
    }
    fn weekly_budget_overrun(&self, _: &Connection, _: Option<&str>, _: i64) -> Option<(String, String)> {
        None
    }
    fn take_pass(&self, _: &Connection, _: &str, _: i64) -> bool {
        false
    }
    fn project_id_of_folder(&self, _: &Connection, folder: &str) -> Result<Option<String>, String> {
        Ok(self.0["folders"][folder].as_str().map(Into::into))
    }
}

struct People(Value);

impl ActingPerson for People {
    fn acting_person_id(&self, _: &Connection, device: Option<&str>) -> Option<String> {
        self.0[device.unwrap_or("")].as_str().map(Into::into)
    }
}

struct Scope(Value);

impl RepairScope for Scope {
    fn not_archived_sql(&self) -> String {
        s(&self.0, "notArchived").into()
    }
    fn machine_stop_causes(&self) -> Vec<String> {
        strings(&self.0, "causes")
    }
}

struct Rows<'a> {
    db: &'a Connection,
    args: &'a Value,
    log: RefCell<Vec<Value>>,
}

impl RowWriter for Rows<'_> {
    fn update_last_message(&mut self, key: &str, updates: Value, row: &str) -> Result<(), String> {
        self.log.borrow_mut().push(json!(["update", key, updates, row]));
        Ok(())
    }
}

impl StrayRows for Rows<'_> {
    fn message_by_id(&self, id: &str) -> Option<Value> {
        let found: Option<String> = self.db.query_row("SELECT content FROM messages WHERE id = ?1", [id], |r| r.get(0)).ok();
        found.map(|content| json!({ "content": content, "blocks": self.args["blocks"][id] }))
    }
    fn missing_final_text(&self, _: &str, _: &[Value], _: &str) -> String {
        s(self.args, "missing").into()
    }
    fn topic_id_of_session(&self, _: &str) -> Option<String> {
        None
    }
    fn announce_thread_changed(&self, _: &str, _: &str) {}
}

fn database(op: &str, args: &Value) -> Result<Value, String> {
    let db = open(args)?;
    Ok(match op {
        "turn.truncated" => json!(strings(args, "sessions").iter().map(|k| turno_troncato::explain_truncated_turn(&db, k)).collect::<Vec<_>>()),
        "turn.repair" => json!(verdetto_turno_interrotto::repair_mute_turns(&db, s(args, "text"), None, &Scope(args.clone()))?),
        "turn.key" => {
            let key = o(args, "key");
            json!({
                "stored": client_message_key::row_stored_under_key(Some(&db), s(args, "session"), key.unwrap_or(""))?,
                "taken": client_message_key::key_taken_by(s(args, "error"), Some(&db), s(args, "session"), key)?,
            })
        }
        "turn.author" => {
            let people = People(args["people"].clone());
            json!(list(args, "devices")
                .iter()
                .map(|d| {
                    let author = message_author::author_from_identity(&db, &people, d.as_str());
                    json!({
                        "author": { "authorPersonId": author.author_person_id, "authorDeviceId": author.author_device_id },
                        "label": message_author::author_label(&db, &people, d.as_str()),
                    })
                })
                .collect::<Vec<_>>())
        }
        "turn.gate" => {
            let brake = Brake(args["brake"].clone());
            json!(list(args, "asks")
                .iter()
                .map(|a| {
                    let origin = match o(a, "source") {
                        Some(source) => turn_gate::TurnOrigin::Automation(source.into()),
                        None => turn_gate::TurnOrigin::Person,
                    };
                    let topic = o(a, "topic");
                    let answer = turn_gate::turn_gate_for_topic(&db, &brake, &origin, topic, n(args, "now"));
                    json!({
                        "allowed": answer.allowed,
                        "reason": answer.reason,
                        "folder": turn_gate::project_folder_of_topic(&db, topic),
                        "project": turn_gate::project_id_of_topic(&db, &brake, topic),
                    })
                })
                .collect::<Vec<_>>())
        }
        _ => {
            let mut rows = Rows { db: &db, args, log: RefCell::default() };
            let answer = stray_turn_answer::StrayAnswer { session_key: s(args, "session").into(), text: s(args, "text").into(), started_at: args["startedAt"].as_i64() };
            let row = stray_turn_answer::write_stray_answer(&db, &mut rows, &answer)?;
            json!({ "row": row, "log": rows.log.into_inner() })
        }
    })
}

struct Chunks(VecDeque<String>);

impl HeadlessReader for Chunks {
    fn read(&mut self) -> Result<Option<Vec<u8>>, String> {
        Ok(self.0.pop_front().map(String::into_bytes))
    }
    fn cancel(&mut self) {}
}

struct Host<'a> {
    args: &'a Value,
    sent: RefCell<Vec<String>>,
    end: RefCell<Option<Value>>,
}

struct Calm;

impl StallWatch for Calm {
    fn note_activity(&mut self) {}
    fn stuck(&self) -> bool {
        false
    }
    fn clear(&mut self) {}
}

impl HeadlessHost for Host<'_> {
    fn post_chat(&self, body: &str) -> Result<Option<HeadlessResponse>, String> {
        self.sent.borrow_mut().push(body.to_string());
        // The route deposits the end while it answers.
        *self.end.borrow_mut() = self.args.get("deposit").cloned();
        Ok(self.args["status"].as_u64().map(|status| HeadlessResponse { status: status as u16, body: Box::new(Chunks(strings(self.args, "chunks").into())) }))
    }
    fn abort(&self, _: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn take_turn_end(&self, _: &str) -> Option<Value> {
        self.end.borrow_mut().take()
    }
    fn arm_stall(&self, _: &str, _: i64) -> Box<dyn StallWatch> {
        Box::new(Calm)
    }
    fn is_sse_comment_only(&self, chunk: &[u8]) -> bool {
        chunk.starts_with(b":")
    }
    fn live_claim(&self, _: &str, _: &str) -> Option<bool> {
        None
    }
    fn pick_turn_owner(&self, _: &[(&'static str, bool)]) -> Option<&'static str> {
        None
    }
}

fn headless(args: &Value) -> Result<Value, String> {
    let host = Host { args, sent: RefCell::default(), end: RefCell::default() };
    let options = HeadlessOptions { timeout_ms: 0, idle_ms: None };
    let key = s(args, "sessionKey");
    let end = match s(args, "leg") {
        "turn" => run_headless_turn(&host, key, s(args, "content"), options, o(args, "contextMode"), &strings(args, "dispatchedFor"))?,
        "reattach" => run_headless_reattach(&host, key, options, o(args, "provider"), b(args, "dispatched"))?,
        _ => run_headless_woken(&host, key, list(args, "wokenSource"))?,
    };
    Ok(json!({ "end": end, "sent": host.sent.into_inner() }))
}

fn guard(args: &Value) -> Value {
    let lane = strings(args, "lane");
    json!(strings(args, "names")
        .iter()
        .map(|name| {
            let route = finalized_turn_guard::route(name, b(args, "finalized"), lane.contains(name));
            format!("{route:?}")
        })
        .collect::<Vec<_>>())
}

/// `None`: not an operation of this group.
pub fn dispatch(op: &str, args: &Value) -> Option<Result<Value, String>> {
    Some(match op {
        "turn.ledger" => Ok(ledger(args)),
        "turn.steer" => Ok(steer(args)),
        "turn.persist" => Ok(persist(args)),
        "turn.flushers" => Ok(flushers(args)),
        "turn.deadline" => Ok(deadline(args)),
        "turn.feed" => Ok(feed(args)),
        "turn.catchup" => Ok(catchup(args)),
        "turn.pure" => Ok(pure(args)),
        "turn.blob" => blob(args),
        "turn.guard" => Ok(guard(args)),
        "turn.headless" => headless(args),
        "turn.truncated" | "turn.repair" | "turn.key" | "turn.author" | "turn.gate" | "turn.stray" => database(op, args),
        _ => return None,
    })
}
