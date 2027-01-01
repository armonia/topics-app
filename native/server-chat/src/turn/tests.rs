//! The life of a turn over a real database. The first property of this file:
//! no piece of an answer is lost.

use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, Connection};

use super::headless_turns::*;
use super::shared_message_blob::{decode_col, encode_col};
use super::stray_turn_answer::{StrayAnswer, StrayAnswers};
use super::turn_body_flush::{TurnBodyFlushers, TurnWriter};
use super::turn_body_persist::{LiveBody, TurnBodyPersist};
use super::turn_ended::TurnEnded;
use super::turn_gate::HeldTurns;
use super::turn_ledger::{TurnEnd, TurnLedger, TurnSource};
use super::turn_steer::{SteerItem, SteerSink, SteerState, SteerOutcome, TurnSteer};
use crate::ports::*;

/// The rule of the Bun throttle, with the timer left to the test.
#[derive(Default)]
struct Throttle {
    last: Option<u64>,
    pending: Option<u64>,
}

impl PersistThrottle for Throttle {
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

struct Table {
    db: Connection,
    /// Writes left to refuse, as a database held by another writer would.
    busy: u32,
    writes: u32,
}

impl Table {
    fn new() -> Self {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE messages (id TEXT PRIMARY KEY, content TEXT DEFAULT '', thinking TEXT, blocks TEXT); INSERT INTO messages (id) VALUES ('row'), ('later');").unwrap();
        Self { db, busy: 0, writes: 0 }
    }

    fn row(&self, id: &str) -> (String, String, Vec<Value>) {
        self.db
            .query_row("SELECT content, thinking, blocks FROM messages WHERE id = ?1", [id], |r| {
                let blocks = decode_col(r.get_ref(2)?).unwrap().map(|t| serde_json::from_str(&t).unwrap()).unwrap_or_default();
                Ok((r.get(0)?, r.get::<_, Option<String>>(1)?.unwrap_or_default(), blocks))
            })
            .unwrap()
    }
}

impl RowWriter for Table {
    fn update_last_message(&mut self, _: &str, updates: Value, row: &str) -> Result<(), String> {
        if self.busy > 0 {
            self.busy -= 1;
            return Err("database is locked".into());
        }
        self.writes += 1;
        for key in ["content", "thinking"] {
            if let Some(text) = updates.get(key).and_then(Value::as_str) {
                self.db.execute(&format!("UPDATE messages SET {key} = ?1 WHERE id = ?2"), params![text, row]).map_err(|e| e.to_string())?;
            }
        }
        if let Some(blocks) = updates.get("blocks") {
            let text = topics_server_core::js::stringify(blocks);
            self.db.execute("UPDATE messages SET blocks = ?1 WHERE id = ?2", params![encode_col(Some(&text)), row]).map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

/// Keeps the longer text and the longer timeline: what matters here is that
/// the persister hands the snapshot and writes what comes back.
struct Keep;

impl ReattachMerge for Keep {
    fn merge_progress(&self, snapshot: &Value, produced: &Value) -> Value {
        let len = |v: &Value, k: &str| v[k].as_str().map_or(0, str::len);
        let content = if len(produced, "content") >= len(snapshot, "content") { produced } else { snapshot };
        let blocks = |v: &Value| v["blocks"].as_array().map_or(0, Vec::len);
        let timeline = if blocks(produced) >= blocks(snapshot) { produced } else { snapshot };
        json!({ "content": content["content"], "blocks": timeline["blocks"] })
    }
}

fn chunk(body: &mut LiveBody, text: &str) {
    body.content.push_str(text);
    match body.blocks.last_mut() {
        Some(last) if last["kind"] == "text" => {
            let whole = format!("{}{text}", last["text"].as_str().unwrap());
            last["text"] = json!(whole);
        }
        _ => body.blocks.push(json!({ "kind": "text", "text": text })),
    }
}

fn timeline_text(blocks: &[Value]) -> String {
    blocks.iter().filter_map(|b| (b["kind"] == "text").then(|| b["text"].as_str().unwrap())).collect()
}

/// @covers CHAT-PERSIST-01
#[test]
fn every_chunk_reaches_the_row_through_a_busy_database_and_a_close() {
    let mut table = Table::new();
    let mut persist = TurnBodyPersist::new("s", "row", Throttle::default());
    let mut body = LiveBody::default();
    let mut expected = String::new();
    for i in 0..500 {
        let text = format!("piece {i} é🙂 ");
        expected.push_str(&text);
        chunk(&mut body, &text);
        if i % 50 == 7 {
            table.busy = 2;
            body.blocks.push(json!({ "kind": "tool", "toolCall": { "id": format!("t{i}") } }));
        }
        let size = body.content.len() as u64;
        // A failed write is reported and stays owed.
        let _ = persist.request(&body, i % 10 == 0, size, false, &mut table, &Keep);
        if i % 37 == 0 {
            let _ = persist.fire_deferred(&body, &mut table, &Keep);
        }
    }
    assert!(table.writes < 100, "the throttle defers: {}", table.writes);
    table.busy = 0;
    persist.flush(&body, &mut table, &Keep).unwrap();
    let (content, _, blocks) = table.row("row");
    assert_eq!(content, expected);
    assert_eq!(timeline_text(&blocks), expected);
    assert_eq!(blocks, body.blocks);
    // Nothing is written twice once the row is up to date.
    let writes = table.writes;
    persist.flush(&body, &mut table, &Keep).unwrap();
    assert_eq!(table.writes, writes);
}

#[test]
fn a_close_on_failure_writes_the_work_owed_and_banners_alone_are_not_work() {
    let mut table = Table::new();
    let mut persist = TurnBodyPersist::new("s", "row", Throttle::default());
    let mut body = LiveBody { blocks: vec![json!({ "kind": "woken" })], ..Default::default() };
    persist.stop(&body, &mut table, &Keep).unwrap();
    assert_eq!(table.writes, 0);
    chunk(&mut body, "first");
    persist.request(&body, true, 100, false, &mut table, &Keep).unwrap();
    chunk(&mut body, " second");
    persist.request(&body, true, 101, false, &mut table, &Keep).unwrap();
    table.busy = 1;
    assert!(persist.stop(&body, &mut table, &Keep).is_err());
    persist.stop(&body, &mut table, &Keep).unwrap();
    assert_eq!(table.row("row").0, "first second");
    // Every write targets the turn's own row.
    assert_eq!(table.row("later").0, "");
}

#[test]
fn a_reattach_after_a_restart_never_shrinks_the_row() {
    let mut table = Table::new();
    let full: Vec<String> = (0..40).map(|i| format!("w{i} ")).collect();
    let mut body = LiveBody::default();
    let mut persist = TurnBodyPersist::new("s", "row", Throttle::default());
    for text in &full[..25] {
        chunk(&mut body, text);
        persist.request(&body, true, body.content.len() as u64, true, &mut table, &Keep).unwrap();
    }
    // The server dies. The next one replays the turn from its start.
    let (content, _, blocks) = table.row("row");
    let before = content.len();
    let snapshot = json!({ "content": content, "blocks": blocks });
    let mut body = LiveBody { reattach_snapshot: Some(snapshot), ..Default::default() };
    let mut persist = TurnBodyPersist::new("s", "row", Throttle::default());
    for text in &full {
        chunk(&mut body, text);
        persist.request(&body, true, body.content.len() as u64, true, &mut table, &Keep).unwrap();
        assert!(table.row("row").0.len() >= before);
    }
    assert_eq!(table.row("row").0, full.concat());
}

struct Writer {
    persist: Mutex<(TurnBodyPersist<Throttle>, LiveBody, Table)>,
}

impl TurnWriter for Writer {
    fn flush(&self) -> Result<(), String> {
        let (persist, body, table) = &mut *self.persist.lock().unwrap();
        persist.flush(body, table, &Keep)
    }
    fn row_id(&self) -> Option<String> {
        Some("row".into())
    }
    fn stop(&self) -> Result<(), String> {
        let (persist, body, table) = &mut *self.persist.lock().unwrap();
        persist.stop(body, table, &Keep)
    }
}

#[test]
fn a_reader_mid_turn_gets_the_row_as_it_is_now() {
    let writer = Arc::new(Writer { persist: Mutex::new((TurnBodyPersist::new("s", "row", Throttle::default()), LiveBody::default(), Table::new())) });
    let registry = TurnBodyFlushers::default();
    let registration = registry.register("s", writer.clone());
    {
        let (persist, body, table) = &mut *writer.persist.lock().unwrap();
        chunk(body, "a");
        persist.request(body, true, 10, false, table, &Keep).unwrap();
        chunk(body, "b");
        persist.request(body, true, 11, false, table, &Keep).unwrap();
        assert_eq!(table.row("row").0, "a");
    }
    assert!(registry.flush("s"));
    assert_eq!(writer.persist.lock().unwrap().2.row("row").0, "ab");
    registry.unregister(&registration);
    assert!(!registry.flush("s"));
}

#[derive(Default)]
struct Outbox(Mutex<Vec<(SteerOutcome, String)>>);

impl SteerSink for Outbox {
    fn taken(&self, _: &str, item: &SteerItem) -> Result<(), String> {
        self.0.lock().unwrap().push((SteerOutcome::Taken, item.text.clone()));
        Ok(())
    }
    fn returned(&self, _: &str, item: &SteerItem) -> Result<(), String> {
        self.0.lock().unwrap().push((SteerOutcome::Returned, item.text.clone()));
        Ok(())
    }
}

#[test]
fn every_queued_message_ends_somewhere_under_concurrency() {
    let steer = TurnSteer::default();
    let outbox = Arc::new(Outbox::default());
    steer.set_sink(Some(outbox.clone()));
    let target = steer.open("s");
    let offered: Vec<SteerItem> = std::thread::scope(|scope| {
        let senders: Vec<_> = (0..4)
            .map(|t| {
                let steer = steer.clone();
                scope.spawn(move || (0..100).filter_map(|i| steer.offer("s", &format!("{t}-{i}"), Value::Null)).collect::<Vec<_>>())
            })
            .collect();
        for _ in 0..50 {
            steer.take(&target);
        }
        senders.into_iter().flat_map(|s| s.join().unwrap()).collect()
    });
    steer.close(&target, false, false);
    assert_eq!(offered.len(), 400);
    assert_eq!(outbox.0.lock().unwrap().len(), 400);
    assert!(offered.iter().all(|i| matches!(steer.state("s", &i.id), Some(SteerState::Done { .. }))));
    assert!(steer.offer("s", "late", Value::Null).is_none());
}

#[test]
fn an_interrupted_turn_holds_what_was_queued_and_says_so_with_its_close() {
    let steer = TurnSteer::default();
    let outbox = Arc::new(Outbox::default());
    steer.set_sink(Some(outbox.clone()));
    let mut ledger = TurnLedger::new("boot");
    ledger.set("s", TurnSource::Route, true);
    let target = steer.open("s");
    let item = steer.offer("s", "next", Value::Null).unwrap();
    ledger.note_end("s", TurnEnd { stopped: true, awaits_human: false });
    steer.close(&target, true, false);
    let closed = ledger.set("s", TurnSource::Route, false).unwrap();
    assert!(closed.stopped && !closed.open);
    assert_eq!(steer.state("s", &item.id), Some(SteerState::Done { outcome: SteerOutcome::Held, message_id: None }));
    assert!(outbox.0.lock().unwrap().is_empty());
}

/// The end of a turn on another thread cannot fall between the queue saying a
/// message left and the channel listing it: it would be handed back and sent too.
#[test]
fn an_end_of_turn_waits_for_the_channel_to_list_what_it_was_given() {
    let steer = TurnSteer::default();
    let outbox = Arc::new(Outbox::default());
    steer.set_sink(Some(outbox.clone()));
    let target = steer.open("s");
    let (listing, listed) = std::sync::mpsc::channel();
    let order = Arc::new(Mutex::new(Vec::new()));
    let log = order.clone();
    steer.forward_to(&target, Arc::new(move |_| {
        listing.send(()).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(100));
        log.lock().unwrap().push("listed");
        Box::new(|| {})
    }));
    std::thread::scope(|scope| {
        scope.spawn(|| steer.offer("s", "next", Value::Null));
        listed.recv().unwrap();
        steer.close(&target, false, false);
        order.lock().unwrap().push("closed");
    });
    assert_eq!(*order.lock().unwrap(), ["listed", "closed"]);
}

#[test]
fn turn_end_listeners_and_held_turns() {
    let ended = TurnEnded::default();
    let heard = Arc::new(Mutex::new(Vec::new()));
    let log = heard.clone();
    ended.on_turn_ended(|_| panic!("a failing listener"));
    let id = ended.on_turn_ended(move |key| log.lock().unwrap().push(key.to_string()));
    ended.announce("s");
    ended.unsubscribe(id);
    ended.announce("t");
    assert_eq!(*heard.lock().unwrap(), ["s"]);
    assert_eq!(ended.listener_count(), 1);

    let held = HeldTurns::default();
    let ran = Arc::new(Mutex::new(Vec::new()));
    for (key, name) in [("a", 1), ("b", 2), ("a", 3)] {
        let ran = ran.clone();
        held.hold_until_resumed("p", key, move || {
            ran.lock().unwrap().push(name);
            Ok(())
        });
    }
    held.hold_until_resumed("p", "c", || Err("no".into()));
    assert_eq!(held.held_count("p"), 3);
    assert_eq!(held.release("p"), 2);
    assert_eq!(*ran.lock().unwrap(), [3, 2]);
    assert_eq!(held.held_count("p"), 0);
}

#[test]
fn a_stray_answer_reaches_the_sink_and_never_fails() {
    let answers = StrayAnswers::default();
    let seen = Arc::new(Mutex::new(0));
    let count = seen.clone();
    let answer = StrayAnswer { session_key: "s".into(), text: "x".into(), started_at: None };
    answers.deliver(&answer);
    answers.set_sink(Some(Arc::new(move |_| {
        *count.lock().unwrap() += 1;
        Err("no row".into())
    })));
    answers.deliver(&answer);
    answers.deliver(&StrayAnswer { text: "  ".into(), ..answer });
    assert_eq!(*seen.lock().unwrap(), 1);
}

struct Reader(Vec<Result<Vec<u8>, String>>);

impl HeadlessReader for Reader {
    fn read(&mut self) -> Result<Option<Vec<u8>>, String> {
        if self.0.is_empty() {
            return Ok(None);
        }
        self.0.remove(0).map(Some)
    }
    fn cancel(&mut self) {}
}

struct Watch {
    stuck: bool,
    activity: Arc<Mutex<u32>>,
}

impl StallWatch for Watch {
    fn note_activity(&mut self) {
        *self.activity.lock().unwrap() += 1;
    }
    fn stuck(&self) -> bool {
        self.stuck
    }
    fn clear(&mut self) {}
}

struct Host {
    stuck: bool,
    broken: bool,
    activity: Arc<Mutex<u32>>,
}

impl HeadlessHost for Host {
    fn post_chat(&self, _: &str) -> Result<Option<HeadlessResponse>, String> {
        let mut chunks = vec![Ok(b": ping".to_vec()), Ok(b"data".to_vec())];
        if self.broken {
            chunks.push(Err("connection reset".into()));
        }
        Ok(Some(HeadlessResponse { status: 200, body: Box::new(Reader(chunks)) }))
    }
    fn abort(&self, _: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn take_turn_end(&self, _: &str) -> Option<Value> {
        None
    }
    fn arm_stall(&self, _: &str, _: i64) -> Box<dyn StallWatch> {
        Box::new(Watch { stuck: self.stuck, activity: self.activity.clone() })
    }
    fn is_sse_comment_only(&self, chunk: &[u8]) -> bool {
        chunk.starts_with(b":")
    }
    fn live_claim(&self, name: &str, _: &str) -> Option<bool> {
        (name == "topics").then_some(true)
    }
    fn pick_turn_owner(&self, claims: &[(&'static str, bool)]) -> Option<&'static str> {
        claims.first().map(|c| c.0)
    }
}

#[test]
fn a_headless_turn_counts_chunks_and_reports_a_stall_over_the_deposit() {
    let host = |stuck, broken| Host { stuck, broken, activity: Arc::default() };
    let calm = host(false, false);
    let options = HeadlessOptions::default();
    assert_eq!(run_headless_reattach(&calm, "s", options, None, false).unwrap(), json!({ "end": "end_turn" }));
    assert_eq!(*calm.activity.lock().unwrap(), 1, "a ping is no sign of life");
    let end = run_headless_reattach(&host(true, false), "s", options, None, false).unwrap();
    assert_eq!(end["cause"], "stall");
    assert_eq!(end["detail"], "idle stall detector (reattach): judge found the session stuck (idle 300000ms)");
    assert!(run_headless_turn(&host(false, true), "s", "c", options, None, &[]).is_err());
    assert_eq!(live_turn_owner(&calm, "s"), Some("topics"));
    abort_headless_turn(&calm, "s", "stall");

    let messages: Vec<Value> = (0..8).map(|i| json!({ "role": "user", "content": "x".repeat(i * 400) })).collect();
    let tail = stall_transcript_tail(&messages).unwrap();
    assert_eq!(tail.len(), 6000);
    assert_eq!(stall_transcript_tail(&[]), None);
    assert!(rearm_message("tool", "s").ends_with("a tool call is still running, the judge is not asked"));
}

struct Media {
    fail: bool,
    frames: Mutex<Vec<Value>>,
}

impl TurnMedia for Media {
    fn find_new_media_files(&self, _: i64) -> Result<Vec<String>, String> {
        if self.fail {
            return Err("unreadable".into());
        }
        Ok(vec!["out/mine.png".into(), "out/other.png".into()])
    }
    fn attribute(&self, candidates: &[String], _: &[Value]) -> (Vec<String>, Vec<String>) {
        (candidates[..1].to_vec(), candidates[1..].to_vec())
    }
    fn update_last_message_with_media(&self, _: &str, _: &[String], _: &str) -> Result<(), String> {
        Ok(())
    }
    fn broadcast(&self, frame: Value) -> Result<(), String> {
        self.frames.lock().unwrap().push(frame);
        Ok(())
    }
}

#[test]
fn a_turn_gets_only_the_media_it_named() {
    use super::attach_media_of_turn::attach_media_of_turn;
    for fail in [false, true] {
        let media = Media { fail, frames: Mutex::default() };
        attach_media_of_turn("s", Some("t"), 0, &[], "row", &media);
        let frames = media.frames.into_inner().unwrap();
        let expected = json!({ "type": "message:media", "sessionKey": "s", "topicId": "t", "media": ["out/mine.png"] });
        assert_eq!(frames, if fail { vec![] } else { vec![expected] });
    }
}

/// Over the weekly budget, with one pass to spend.
struct Spent(Mutex<bool>);

impl QuotaBrake for Spent {
    fn project_is_paused(&self, _: &Connection, _: &str, _: i64) -> bool {
        false
    }
    fn budget_folder_for_launch(&self, _: &Connection, _: Option<&str>, folder: Option<&str>, _: Option<&str>) -> Option<String> {
        folder.map(str::to_string)
    }
    fn weekly_budget_overrun(&self, _: &Connection, _: Option<&str>, _: i64) -> Option<(String, String)> {
        Some(("p".into(), "budget spent".into()))
    }
    fn take_pass(&self, _: &Connection, _: &str, _: i64) -> bool {
        std::mem::take(&mut *self.0.lock().unwrap())
    }
    fn project_id_of_folder(&self, _: &Connection, _: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
}

#[test]
fn the_weekly_budget_refuses_spawns_only_and_a_pass_buys_one() {
    use super::turn_gate::{turn_gate, GateScope, TurnOrigin};
    let db = Connection::open_in_memory().unwrap();
    let brake = Spent(Mutex::new(true));
    let ask = |source: &str| turn_gate(&db, &brake, &TurnOrigin::Automation(source.into()), None, 0, &GateScope::default());
    // A chat, a card and the wakes go on over the budget, as in `turn-gate.ts`, and spend no pass.
    for source in [
        "goal-nudge", "boot-resume", "process-exit-wake", "subagent-wake", "card-outcome-wake", "agent-chat", "hook-nudge", "channel-turn", "scheduled-job", "node-run",
    ] {
        assert!(ask(source).allowed, "{source}");
    }
    assert!(ask("child-send").allowed, "the pass");
    let refused = ask("agent-spawn");
    assert_eq!((refused.allowed, refused.reason, refused.message.as_deref()), (false, Some("project-over-budget"), Some("budget spent")));
}
