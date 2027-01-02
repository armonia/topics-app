//! Parity entry points of the goals group. The ports are fakes: scripted answers
//! and an effect log that the test compares with Bun's.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_core::Db;
use topics_server_chat_around::answer_relay::{owed_answer_of, AnswerRelay, Carry, FirstModelEvent, OwedAnswer};
use topics_server_chat_around::goal_continuation::*;
use topics_server_chat_around::ports::*;
use topics_server_chat_around::saving_hold::{Intercept, Release, SavingHold};
use topics_server_chat_around::subagent_wake::*;
use topics_server_chat_around::{ask_answer_routing as ask, goals, hook_continuation as hook, user_row_marks as marks, waiting_ask};

/// Effects in order, scripted switches, live timers and a virtual clock.
#[derive(Default)]
struct Fake {
    log: Mutex<Vec<Value>>,
    set: Mutex<HashMap<String, Value>>,
    queues: Mutex<HashMap<String, VecDeque<Value>>>,
    timers: Mutex<BTreeMap<u64, String>>,
    next: AtomicI64,
    now: AtomicI64,
    db: PathBuf,
}

impl Fake {
    fn new(db: &str) -> Arc<Self> {
        Arc::new(Self { db: db.into(), ..Default::default() })
    }
    fn push(&self, entry: Value) {
        self.log.lock().unwrap().push(entry);
    }
    fn take_log(&self) -> Value {
        Value::Array(std::mem::take(&mut *self.log.lock().unwrap()))
    }
    fn get(&self, key: &str) -> Value {
        self.set.lock().unwrap().get(key).cloned().unwrap_or(Value::Null)
    }
    fn flag(&self, key: &str) -> bool {
        self.get(key) == true
    }
    fn pop(&self, key: &str) -> Option<Value> {
        self.queues.lock().unwrap().get_mut(key).and_then(VecDeque::pop_front)
    }
    fn apply(&self, step: &Value) {
        if let Some(map) = step["set"].as_object() {
            self.set.lock().unwrap().extend(map.clone());
        }
        if let Some(map) = step["queue"].as_object() {
            let mut queues = self.queues.lock().unwrap();
            for (key, items) in map {
                queues.entry(key.clone()).or_default().extend(items.as_array().cloned().unwrap_or_default());
            }
        }
        if let Some(ms) = step["advance"].as_i64() {
            self.now.fetch_add(ms, Ordering::SeqCst);
        }
    }
    fn timer(&self, session: &str, ms: i64) -> u64 {
        let id = self.next.fetch_add(1, Ordering::SeqCst) as u64 + 1;
        self.timers.lock().unwrap().insert(id, session.to_owned());
        self.push(json!({ "timer": ms }));
        id
    }
    fn cancel(&self, id: u64) {
        if self.timers.lock().unwrap().remove(&id).is_some() {
            self.push(json!("clearTimer"));
        }
    }
    fn fire(&self) -> Option<String> {
        self.timers.lock().unwrap().pop_first().map(|(_, s)| s)
    }
    fn clock(&self) -> i64 {
        self.now.load(Ordering::SeqCst)
    }
}

/// A text column is read as it is; the test stores no compressed blob.
struct Codec(Vec<String>);

impl RowCodec for Codec {
    fn decompress(&self, _blob: &[u8]) -> Result<String, String> {
        Err("no zstd in the fake".into())
    }
    fn machine_row_kinds(&self) -> Vec<String> {
        self.0.clone()
    }
}

/// A short stand-in for `goal-loop.ts` (owned by another crate), enough for the scenarios.
struct Rules;

impl GoalRules for Rules {
    fn turn_can_continue(&self, t: &TurnEnd, goal: Option<&Value>) -> bool {
        let Some(g) = goal else { return false };
        let budget = t.end == "error" && t.cause.as_deref() == Some("tool-budget");
        g["status"] == "active" && g["loopState"] == "running" && !t.dispatched && (t.end == "end_turn" || budget) && !t.discarded && !t.pending_ask && !t.background_work
    }
    fn tool_budget_resume_step(&self, t: &TurnEnd, resumed: bool) -> String {
        let budget = t.end == "error" && t.cause.as_deref() == Some("tool-budget");
        if !budget || t.dispatched || t.pending_ask || t.discarded {
            return "none".into();
        }
        if resumed { "stop" } else { "resume" }.into()
    }
    fn goal_loop_step(&self, verdict: Option<&str>, c: &LoopCounters, used_tools: bool) -> (LoopAction, LoopCounters) {
        let act = |kind: &str, attempt| LoopAction { kind: kind.into(), attempt };
        let with = |continuations, idle_turns, state: &str| LoopCounters { continuations, idle_turns, state: state.into() };
        match verdict {
            None => (act("undecided", 0), c.clone()),
            Some("met") => (act("achieved", 0), with(c.continuations, c.idle_turns, "stopped")),
            Some("blocked_on_user") => (act("blocked", 0), with(c.continuations, 0, "blocked")),
            Some(_) => {
                let idle = if used_tools { 0 } else { c.idle_turns + 1 };
                if idle >= 2 {
                    return (act("stalled", 0), with(c.continuations, idle, "blocked"));
                }
                let attempt = c.continuations + 1;
                if attempt > 20 {
                    return (act("capped", c.continuations), with(c.continuations, idle, "stopped"));
                }
                (act("continue", attempt), with(attempt, idle, "running"))
            }
        }
    }
    fn parse_verdict(&self, answer: &str) -> Option<String> {
        ["met", "blocked_on_user", "continue"].into_iter().find(|v| answer.trim() == *v).map(str::to_owned)
    }
    fn judge_prompt(&self, _goal: &str, _steps: &[Value], _last: &str) -> String {
        "PROMPT".into()
    }
    fn nudge_text(&self, _goal: &str, background: bool) -> String {
        format!("NUDGE {background}")
    }
    fn stop_notice(&self, action: &LoopAction, _goal: &str) -> Option<String> {
        Some(format!("STOP {}", action.kind))
    }
    fn tool_budget_resume_text(&self) -> String {
        "RESUME".into()
    }
    fn tool_budget_stop_notice(&self) -> String {
        "BUDGET".into()
    }
}

impl GoalHost for Fake {
    fn judge<'a>(&'a self, _prompt: &'a str, _turn: &'a TurnEnd) -> PortFuture<'a, Result<String, String>> {
        self.push(json!("judge"));
        let answer = self.pop("judge").unwrap_or(json!("continue"));
        if self.flag("busyAfterJudge") {
            self.set.lock().unwrap().insert("busy".into(), json!(true));
        }
        Box::pin(async move { answer.as_str().map(str::to_owned).ok_or_else(|| "judge down".to_owned()) })
    }
    fn resend(&self, r: Resend) -> PortFuture<'_, Result<(), String>> {
        self.push(json!({ "resend": [r.session_key, r.text, r.attempt, r.mark] }));
        let fail = self.flag("resendFails");
        Box::pin(async move { if fail { Err("the chat route answered 409".into()) } else { Ok(()) } })
    }
    fn broadcast(&self, mut frame: Value) {
        if frame["type"] == "goal:updated" {
            let goal = &frame["goal"];
            frame = json!({ "updated": frame["topicId"], "goal": if goal.is_null() { Value::Null } else { json!([goal["content"], goal["continuations"], goal["loopState"]]) } });
        } else if let Some(map) = frame.as_object_mut() {
            map.remove("messageId");
        }
        self.push(frame);
    }
    fn append_assistant_notice<'a>(&'a self, session_key: &'a str, content: &'a str, blocks_json: &'a str) -> PortFuture<'a, Result<String, String>> {
        self.push(json!({ "notice": [session_key, content, blocks_json] }));
        Box::pin(async move { Ok("notice".into()) })
    }
    fn write_restart_notice<'a>(&'a self, _topic: &'a str, _session: &'a str, text: &'a str) -> PortFuture<'a, Result<(), String>> {
        self.push(json!({ "restartNotice": text }));
        Box::pin(async { Ok(()) })
    }
    fn is_busy(&self, _s: &str) -> bool {
        self.flag("busy")
    }
    fn background_work(&self, _s: &str) -> bool {
        self.flag("background")
    }
    fn wake_queued(&self, _s: &str) -> bool {
        self.flag("wakeQueued")
    }
    fn declared_wait(&self, _s: &str) -> bool {
        self.flag("declaredWait")
    }
    fn gate_allows(&self, _t: &str) -> bool {
        !self.flag("paused")
    }
    fn project_of_topic(&self, _t: &str) -> Option<String> {
        Some("p1".into())
    }
    fn hold_until_resumed(&self, _project: &str, key: &str) {
        self.push(json!({ "held": key }));
    }
    fn stopped_subagent_chat(&self, _t: &str) -> bool {
        self.flag("stoppedChild")
    }
    fn topic_of_session(&self, _s: &str) -> Option<(String, bool)> {
        Some(("t1".into(), false))
    }
    fn last_assistant_words(&self, _s: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
    fn has_open_question(&self, _s: &str) -> bool {
        false
    }
    fn now_ms(&self) -> i64 {
        self.clock()
    }
    fn set_timer(&self, s: &str, ms: i64) -> u64 {
        self.timer(s, ms)
    }
    fn clear_timer(&self, id: u64) {
        self.cancel(id)
    }
    fn log(&self, line: &str) {
        if !line.starts_with("goal-loop: judge call at=") {
            self.push(json!({ "log": line }));
        }
    }
}

fn str_of(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn turn(v: &Value) -> TurnEnd {
    let b = |k: &str| v[k] == true;
    TurnEnd {
        session_key: str_of(&v["sessionKey"]).into(),
        topic_id: str_of(&v["topicId"]).into(),
        dispatched: b("dispatched"),
        end: str_of(&v["end"]).into(),
        cause: v["cause"].as_str().map(str::to_owned),
        discarded: b("discarded"),
        pending_ask: b("pendingAsk"),
        background_work: b("backgroundWork"),
        background_wake_only: b("backgroundWakeOnly"),
        from_human: b("fromHuman"),
        woken: b("woken"),
        used_tools: b("usedTools"),
        last_assistant_text: str_of(&v["lastAssistantText"]).into(),
    }
}

async fn goal_loop(path: &str, script: &[Value]) -> Value {
    let fake = Fake::new(path);
    let db = Db::new(Some(fake.db.clone()), ["topic_goals".to_string(), "topic_goal_steps".to_string()]);
    let gc = GoalContinuation::new(db, fake.clone(), Arc::new(Rules));
    for step in script {
        fake.apply(step);
        if !step["turn"].is_null() {
            let outcome = gc.on_turn_end(turn(&step["turn"])).await;
            fake.push(json!({ "outcome": outcome }));
        } else if step["do"] == "fire" {
            if let Some(session) = fake.fire() {
                gc.check_in(&session).await;
            }
        } else if step["do"] == "stop" {
            gc.stop_waiting(str_of(&step["sessionKey"]));
        } else if step["do"] == "resume" {
            gc.resume_held(str_of(&step["key"])).await;
        }
    }
    fake.take_log()
}

impl RelayHost for Fake {
    fn is_busy(&self, s: &str) -> bool {
        self.get("busy")[s] == true
    }
    fn post_chat(&self, body: Value) -> PortFuture<'_, Result<Option<RouteReply>, String>> {
        self.push(json!({ "post": body }));
        let reply = self.pop("reply").unwrap_or(json!({ "status": 200 }));
        Box::pin(async move {
            if let Some(error) = reply["throw"].as_str() {
                return Err(error.to_owned());
            }
            Ok(reply["status"].as_u64().map(|s| RouteReply { status: s as u16, code: reply["code"].as_str().map(str::to_owned) }))
        })
    }
    fn settle(&self, owed: &OwedAnswer) {
        self.push(json!({ "settle": owed.tool_call_id }));
    }
    fn now_ms(&self) -> i64 {
        self.clock()
    }
    fn set_timer(&self, s: &str, ms: i64) -> u64 {
        self.timer(s, ms)
    }
    fn clear_timer(&self, id: u64) {
        self.cancel(id)
    }
    fn log(&self, line: &str) {
        self.push(json!({ "log": line }));
    }
}

async fn relay(script: &[Value]) -> Value {
    let fake = Fake::new("");
    let relay = AnswerRelay::new(fake.clone());
    let mut carries: Vec<Option<Carry>> = Vec::new();
    for step in script {
        fake.apply(step);
        let session = str_of(&step["sessionKey"]);
        match str_of(&step["do"]) {
            "enqueue" => {
                relay.enqueue(OwedAnswer { session_key: session.into(), tool_call_id: str_of(&step["id"]).into(), row_id: None, content: str_of(&step["content"]).into() }).await
            }
            "claim" | "take" => {
                let carry = if step["do"] == "claim" { relay.claim(session, str_of(&step["id"])) } else { relay.take_owed(session) };
                fake.push(json!({ "carry": carry.as_ref().map(|c| c.answers.iter().map(|a| a.tool_call_id.clone()).collect::<Vec<_>>()) }));
                carries.push(carry);
            }
            "started" | "heard" | "notCarried" => {
                if let Some(Some(carry)) = step["carry"].as_u64().and_then(|i| carries.get(i as usize)) {
                    match str_of(&step["do"]) {
                        "started" => relay.mark_turn_started(carry),
                        "heard" => relay.heard(carry),
                        _ => relay.not_carried(carry),
                    }
                }
            }
            "turnEnd" => relay.on_turn_ended(session).await,
            "hold" => relay.hold(),
            "release" => relay.release_hold().await,
            "dispose" => relay.dispose(),
            "fire" => {
                if let Some(session) = fake.fire() {
                    relay.on_timer(&session).await;
                }
            }
            _ => {}
        }
    }
    fake.take_log()
}

impl SavingHoldHost for Fake {
    fn now_ms(&self) -> i64 {
        self.clock()
    }
    fn folder_of(&self, _s: &str) -> Result<Option<String>, String> {
        Ok(self.get("folder").as_str().map(str::to_owned))
    }
    fn saving_verdict(&self, folder: Option<&str>, now: i64) -> Result<Option<(i64, String)>, String> {
        let until = self.get("until").as_i64().unwrap_or(0);
        Ok((folder == Some("/tmp/games") && until > now).then(|| (until, "Games".into())))
    }
    fn is_confirm_word(&self, text: Option<&str>) -> bool {
        text.is_some_and(|t| t.trim().to_lowercase() == "procedi")
    }
    fn store_user_row(&self, _s: &str, text: &str, key: Option<&str>, _author: Option<&Value>) -> Result<Option<String>, String> {
        if self.flag("noStore") {
            return Ok(None);
        }
        self.push(json!({ "user": [text, key] }));
        Ok(Some(format!("row-{}", self.next.fetch_add(1, Ordering::SeqCst) + 1)))
    }
    fn paint_panel(&self, _s: &str, call: &Value) -> Result<Option<String>, String> {
        if self.flag("noPanel") {
            return Ok(None);
        }
        self.push(json!({ "panel": call }));
        self.set.lock().unwrap().insert("panelId".into(), call["id"].clone());
        self.set.lock().unwrap().insert("question".into(), call["args"]["questions"][0]["question"].clone());
        Ok(Some("panel-row".into()))
    }
    fn settle_panel(&self, _s: &str, _panel: &PanelRef, answer: &str) -> Result<(), String> {
        self.push(json!({ "settle": answer }));
        Ok(())
    }
    fn resend<'a>(&'a self, s: &'a str, body: &'a str) -> PortFuture<'a, Result<(), String>> {
        self.push(json!({ "send": [s, body] }));
        Box::pin(async { Ok(()) })
    }
    fn write_state_file(&self, path: &Path, content: &str) -> Result<(), String> {
        std::fs::write(path, content).map_err(|e| e.to_string())
    }
    fn set_timer(&self, s: &str, ms: i64) -> u64 {
        self.timer(s, ms)
    }
    fn clear_timer(&self, id: u64) {
        self.cancel(id)
    }
    fn log(&self, line: &str) {
        self.push(json!({ "log": line }));
    }
}

async fn hold(file: &str, script: &[Value]) -> Value {
    let fake = Fake::new("");
    let mut hold: Option<SavingHold> = None;
    for step in script {
        fake.apply(step);
        let session = str_of(&step["sessionKey"]);
        if step["do"] == "boot" {
            if let Some(old) = &hold {
                old.dispose();
            }
            fake.timers.lock().unwrap().clear();
            hold = Some(SavingHold::new(fake.clone(), file.into()));
            continue;
        }
        let Some(h) = &hold else { continue };
        let mut release: Option<Release> = None;
        let mut verdict_entry: Option<Value> = None;
        match str_of(&step["do"]) {
            "intercept" => {
                let (verdict, job) = h.intercept(session, str_of(&step["text"]), &step["body"], None);
                release = job;
                verdict_entry = Some(match verdict {
                    Intercept::Nothing => json!(null),
                    Intercept::Held { until } => json!({ "held": true, "until": until }),
                    Intercept::Pass { stored_row } => json!({ "pass": true, "storedRow": stored_row }),
                    Intercept::Released => json!({ "released": true }),
                });
            }
            "answer" => {
                let question = str_of(&fake.get("question")).to_owned();
                let mut answers = serde_json::Map::new();
                answers.insert(question, step["said"].clone());
                let panel = str_of(&fake.get("panelId")).to_owned();
                if let Ok((verdict, job)) = h.answer(session, &panel, &answers) {
                    release = job;
                    verdict_entry = Some(json!({ "answer": verdict }));
                }
            }
            "fire" => {
                if let Some(session) = fake.fire() {
                    h.on_timer(&session).await;
                }
            }
            "peek" => fake.push(json!({ "peek": h.peek(session) })),
            "file" => fake.push(json!({ "file": std::fs::read_to_string(file).ok() })),
            _ => {}
        }
        if let Some(job) = release {
            h.deliver(job).await;
        }
        if let Some(entry) = verdict_entry {
            fake.push(entry);
        }
    }
    fake.take_log()
}

impl WakeHost for Fake {
    fn post_chat(&self, body: Value) -> PortFuture<'_, Result<Option<WakeReply>, String>> {
        self.push(json!({ "post": body }));
        let reply = self.pop("reply").unwrap_or(json!({ "status": 200 }));
        Box::pin(async move {
            if let Some(error) = reply["throw"].as_str() {
                return Err(error.to_owned());
            }
            Ok(reply["status"].as_u64().map(|s| WakeReply { status: s as u16, code: reply["code"].as_str().map(str::to_owned), stream: None }))
        })
    }
    fn wait_stream(&self, _stream: u64, _poll: i64) -> PortFuture<'_, bool> {
        Box::pin(async { true })
    }
    fn cancel_stream(&self, _stream: u64) {}
    fn is_busy(&self, _s: &str) -> bool {
        self.pop("busy").is_some_and(|v| v == true)
    }
    fn can_wake(&self, _s: &str, agent: &str) -> String {
        if self.get("waits").as_u64().is_some_and(|n| n > 0) {
            let mut set = self.set.lock().unwrap();
            let left = set.get("waits").and_then(Value::as_u64).unwrap_or(1);
            set.insert("waits".into(), json!(left - 1));
            return "wait".into();
        }
        self.get("canWake")[agent].as_str().unwrap_or("wake").into()
    }
    fn child_at_work(&self, _agent: &str) -> bool {
        false
    }
    fn paused_project(&self, _s: &str) -> Option<String> {
        self.flag("paused").then(|| "p1".into())
    }
    fn hold_until_resumed(&self, _project: &str, key: &str) {
        self.push(json!({ "held": key }));
    }
    fn write_row(&self, request: u64) -> Result<(), String> {
        if self.get("rowFails") == json!(request) {
            return Err("disk full".into());
        }
        self.push(json!({ "row": request }));
        Ok(())
    }
    fn settle(&self, request: u64) -> Result<(), String> {
        self.push(json!({ "settle": request }));
        Ok(())
    }
    fn note_row_written(&self, request: u64) -> Result<(), String> {
        self.push(json!({ "noted": request }));
        Ok(())
    }
    /// The test passes Bun's own bodies: the formatter belongs to another crate.
    fn exit_body(&self, result: &Value) -> String {
        str_of(&self.get("bodies")[str_of(&result["agentId"])]).to_owned()
    }
    fn result_key(&self, r: &Value) -> String {
        let key = format!("{}:{}", str_of(&r["agentId"]), r["turn"]);
        if r["status"] == "undelivered" { format!("{key}:undelivered") } else { key }
    }
    fn names_noted_card(&self, _s: &str, _text: &str, _max: i64, _grace: i64, _now: i64) -> bool {
        false
    }
    fn wake_deadline(&self, entries: &[(i64, bool)], urgent: i64, quiet: i64, max: i64) -> Option<i64> {
        let urgents = entries.iter().filter(|e| e.1).map(|e| e.0 + urgent);
        let calm: Vec<i64> = entries.iter().filter(|e| !e.1).map(|e| e.0).collect();
        let calm = calm.iter().max().zip(calm.iter().min()).map(|(last, first)| (last + quiet).min(first + max));
        urgents.chain(calm).min()
    }
    fn calm_wake_quiet_ms(&self) -> i64 {
        1
    }
    fn calm_wake_max_ms(&self) -> i64 {
        5
    }
    fn now_ms(&self) -> i64 {
        self.clock()
    }
    fn sleep(&self, ms: i64) -> PortFuture<'_, ()> {
        self.now.fetch_add(ms, Ordering::SeqCst);
        Box::pin(tokio::task::yield_now())
    }
    fn log(&self, line: &str) {
        self.push(json!({ "log": line }));
    }
}

async fn wake(script: &[Value]) -> Value {
    let fake = Fake::new("");
    let sub = SubagentWake::new(fake.clone(), WakeOptions { debounce_ms: Some(1), poll_ms: Some(1), busy_retry_ms: Some(1), ..Default::default() });
    let mut parents: Vec<String> = Vec::new();
    for step in script {
        fake.apply(step);
        match str_of(&step["do"]) {
            "request" => {
                let request = WakeRequest { id: step["id"].as_u64().unwrap_or(0), parent_session_key: str_of(&step["parent"]).into(), result: step["result"].clone(), row_written: step["rowWritten"] == true, held: false };
                parents.extend(sub.request(request));
            }
            "rows" => sub.write_queued_as_rows(str_of(&step["parent"])),
            "resume" => parents.extend(sub.resume_parked(str_of(&step["parent"]))),
            "idle" => {
                for parent in std::mem::take(&mut parents) {
                    sub.run(&parent).await;
                }
            }
            _ => {}
        }
    }
    fake.take_log()
}

fn open(path: &Value) -> Result<Connection, String> {
    Connection::open(str_of(path)).map_err(|e| e.to_string())
}

fn goal_op(db: &Connection, op: &Value) -> Result<Value, String> {
    let now = op["now"].as_i64().unwrap_or(0);
    let id = str_of(&op["id"]);
    let topic = str_of(&op["topicId"]);
    let fail = |e: goals::GoalError| e.to_string();
    let option = |r: Result<Option<Value>, goals::GoalError>| r.map(|g| g.unwrap_or(Value::Null)).map_err(fail);
    match str_of(&op["op"]) {
        "active" => option(goals::get_active_goal(db, topic)),
        "list" => goals::list_goals(db, topic).map(Value::Array).map_err(fail),
        "get" => option(goals::get_goal(db, id)),
        "set" => goals::set_goal(db, topic, str_of(&op["content"]), op["createdBy"].as_str(), now).map_err(fail),
        "close" => option(goals::close_goal(db, id, str_of(&op["status"]), now)),
        "loop" => option(goals::set_goal_loop(
            db,
            id,
            &goals::LoopUpdate { continuations: op["loop"]["continuations"].as_i64(), idle_turns: op["loop"]["idleTurns"].as_i64(), state: op["loop"]["state"].as_str().map(str::to_owned) },
        )),
        "promote" => option(goals::promote_goal(db, id)),
        "reopen" => option(goals::reopen_goal(db, id, now)),
        "steps" => goals::replace_steps(db, id, op["steps"].as_array().map(Vec::as_slice).unwrap_or_default(), now).map(Value::Array).map_err(fail),
        "context" => {
            let goal = goals::get_goal(db, id).map_err(fail)?;
            Ok(json!(goals::goal_context_content(goal.as_ref())))
        }
        "hint" => Ok(json!(goals::goal_tools_hint_content())),
        other => Err(format!("unknown goal op {other}")),
    }
}

/// Runs the ops in order; an id of `"$n"` is the id answered by op `n`.
fn goal_ops(path: &Value, ops: &[Value]) -> Result<Value, String> {
    let db = open(path)?;
    let mut answers: Vec<Value> = Vec::new();
    for op in ops {
        let mut op = op.clone();
        if let Some(n) = op["id"].as_str().and_then(|s| s.strip_prefix('$')).and_then(|n| n.parse::<usize>().ok()) {
            op["id"] = answers.get(n).map(|a| a["ok"]["id"].clone()).unwrap_or(Value::Null);
        }
        answers.push(match goal_op(&db, &op) {
            Ok(value) => json!({ "ok": value }),
            Err(error) => json!({ "err": error }),
        });
    }
    Ok(Value::Array(answers))
}

fn ask_row(v: &Value) -> ask::AskRow {
    ask::AskRow { id: v["id"].as_str().map(str::to_owned), tool_calls: v["tool_calls"].as_str().map(str::to_owned), blocks: v["blocks"].as_str().map(str::to_owned) }
}

struct Questions;
impl QuestionText for Questions {
    fn answer_message(&self, call: &Value) -> Option<String> {
        call["userResponse"]["answers"].as_object().map(|_| "MESSAGE".into())
    }
}

/// What is owed lives as long as the driver, one store per database, as in Bun.
fn owed_of(path: &str) -> &'static hook::OwedNudges {
    static BY_DB: std::sync::Mutex<Vec<(String, &'static hook::OwedNudges)>> = std::sync::Mutex::new(Vec::new());
    let mut stores = BY_DB.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some((_, store)) = stores.iter().find(|(p, _)| p == path) {
        return store;
    }
    let store: &'static hook::OwedNudges = Box::leak(Box::default());
    stores.push((path.to_string(), store));
    store
}

struct Hooks(Arc<Fake>);
impl HookResend for Hooks {
    fn resend<'a>(&'a self, s: &'a str, text: &'a str, attempt: usize, mark: &'a str, _asked_by: Option<Value>) -> PortFuture<'a, Result<(), String>> {
        self.0.push(json!({ "resend": [s, text, attempt, mark] }));
        let fail = self.0.flag("resendFails");
        Box::pin(async move { if fail { Err("the chat route answered 409".into()) } else { Ok(()) } })
    }
    fn log(&self, line: &str) {
        self.0.push(json!({ "log": line }));
    }
}

fn run<T>(future: impl std::future::Future<Output = T>) -> Result<T, String> {
    Ok(tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())?.block_on(future))
}

pub fn call(name: &str, args: &[Value]) -> Result<Value, String> {
    let arg = |i: usize| args.get(i).cloned().unwrap_or(Value::Null);
    let list = |i: usize| arg(i).as_array().cloned().unwrap_or_default();
    let codec = |i: usize| Codec(list(i).iter().map(|k| str_of(k).to_owned()).collect());
    Ok(match name {
        "goals" => goal_ops(&arg(0), &list(1))?,
        "waiting" => json!(waiting_ask::waiting_ask_started_at(arg(0).as_str(), arg(1).as_str(), arg(2).as_f64(), arg(3) == true)),
        "ask" => {
            let rows: Vec<ask::AskRow> = list(0).iter().map(ask_row).collect();
            let id = arg(1);
            json!([ask::rows_carry_ask(&rows, str_of(&id)), ask::row_carrying_ask(&rows, str_of(&id)), ask::row_carrying_tool(&rows, str_of(&id))])
        }
        "recent" => {
            let ids: Vec<String> = list(1).iter().map(|k| str_of(k).to_owned()).collect();
            let rows = ask::recent_active_rows(&open(&arg(0))?, &Codec(vec![]), &ids, arg(2).as_u64().unwrap_or(20) as usize).map_err(|e| e.to_string())?;
            Value::Array(rows.iter().map(|r| json!({ "id": r.id, "tool_calls": r.tool_calls, "blocks": r.blocks })).collect())
        }
        "marks" => json!(marks::user_row_marks(&arg(0))),
        "repeated" => json!(marks::repeated_row_marks(&open(&arg(0))?, &codec(3), str_of(&arg(1)), str_of(&arg(2)))),
        "wakeRow" => json!(marks::answers_wake_row(&open(&arg(0))?, &codec(3), str_of(&arg(1)), arg(2).as_str())),
        "chain" => json!(hook::hook_chain_length(&open(&arg(0))?, &codec(2), str_of(&arg(1)))),
        "lastRow" => json!(hook::last_row_id_of(&open(&arg(0))?, &codec(2), str_of(&arg(1)))),
        "bought" => json!(hook::goal_bought_turn(str_of(&arg(0)))),
        "hook" => {
            let v = arg(1);
            let fake = Fake::new("");
            fake.apply(&arg(3));
            let input = hook::HookContinuationInput {
                session_key: str_of(&v["sessionKey"]).into(),
                subagent_chat: v["subagentChat"] == true,
                text: str_of(&v["text"]).into(),
                chain_length: v["chainLength"].as_u64().unwrap_or(0) as usize,
                turn_last_row_id: v["turnLastRowId"].as_str().map(str::to_owned),
                ended_cleanly: v["endedCleanly"] == true,
                pending_ask: v["pendingAsk"] == true,
                goal_owns_turn: v["goalOwnsTurn"] == true,
                asked_by: v["askedBy"].as_object().cloned().map(Value::Object),
                requests: v["requests"].as_array().map(|list| list.iter().map(hook::OwedNudge::from_json).collect()),
            };
            let db = Db::new(Some(str_of(&arg(0)).into()), []);
            let codec: Arc<dyn RowCodec> = Arc::new(codec(2));
            let result = run(hook::continue_after_turn_end_hook(&input, &db, codec, &Hooks(fake.clone()), owed_of(str_of(&arg(0)))))?;
            json!([result, fake.take_log()])
        }
        "body" => continuation_body(&Resend { session_key: str_of(&arg(0)).into(), text: str_of(&arg(1)).into(), attempt: arg(2).as_i64().unwrap_or(0), mark: arg(3).as_str().map(str::to_owned), asked_by: arg(4).as_object().cloned().map(Value::Object), goal_id: arg(5).as_str().map(str::to_owned) }),
        "background" => {
            let v = arg(0);
            let (work, wake_only) = background_of_turn(v["state"].as_str(), v["has"] == true, str_of(&v["command"]), str_of(&v["subagent"]), str_of(&v["card"]), v["waits"].as_str().unwrap_or("none"));
            json!({ "backgroundWork": work, "backgroundWakeOnly": wake_only })
        }
        "delay" => json!(goal_check_in_delay_ms(arg(0).as_u64().unwrap_or(0) as u32)),
        "goalLoop" => run(goal_loop(str_of(&arg(0)), &list(1)))?,
        "relay" => run(relay(&list(0)))?,
        "owed" => {
            let owed = owed_answer_of(&arg(0), arg(1).as_str(), str_of(&arg(2)), &Questions);
            json!(owed.map(|o| json!({ "sessionKey": o.session_key, "toolCallId": o.tool_call_id, "rowId": o.row_id, "content": o.content })))
        }
        "firstEvent" => {
            let mut first = FirstModelEvent::default();
            json!(list(0).iter().map(|n| first.on(str_of(n))).collect::<Vec<_>>())
        }
        "hold" => run(hold(str_of(&arg(0)), &list(1)))?,
        "wake" => run(wake(&list(0)))?,
        "urgent" => json!(is_urgent_result(&arg(0))),
        "noNews" => json!([is_no_news_reply(&arg(0)), result_wakes_parent(&arg(0))]),
        "wakeText" => {
            let bodies: Vec<String> = list(1).iter().map(|b| str_of(b).to_owned()).collect();
            json!(subagent_wake_text(&list(0), &bodies))
        }
        "card" => subagent_result_card(&arg(0)),
        other => return Err(format!("unknown function {other}")),
    })
}
