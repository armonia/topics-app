//! Driver of the runtime helpers for `parity.runtime.test.ts`.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_chat_around::*;
use topics_server_core::Db;

type Log = Arc<Mutex<Vec<Value>>>;

fn say(log: &Log, entry: Value) {
    log.lock().unwrap_or_else(|p| p.into_inner()).push(entry);
}

fn taken(log: &Log) -> Value {
    Value::Array(std::mem::take(&mut *log.lock().unwrap_or_else(|p| p.into_inner())))
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn int(v: &Value) -> i64 {
    v.as_i64().unwrap_or_default()
}
fn yes(v: &Value) -> bool {
    v.as_bool().unwrap_or_default()
}
fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn strings(v: &Value) -> Vec<String> {
    list(v).iter().map(|s| text(s).to_string()).collect()
}

/// A predicate from a map key -> bool, "throw" meaning it fails.
fn predicate(map: &Value) -> impl Fn(&str) -> Result<bool, String> + '_ {
    move |key| match &map[key] {
        Value::String(_) => Err("threw".into()),
        v => Ok(yes(v)),
    }
}

struct Fs;
impl adopted_checkout::CheckoutFs for Fs {
    fn read_file(&self, path: &str) -> Option<String> {
        std::fs::read(path).ok().map(|b| String::from_utf8_lossy(&b).into_owned())
    }
    fn is_dir(&self, path: &str) -> bool {
        Path::new(path).is_dir()
    }
}

/// Lines of a file, remembered; `choose` answers with all of them.
struct Lines;
impl incremental_jsonl_scan::ScanSpec for Lines {
    type State = Vec<String>;
    type Answer = Vec<String>;
    fn blank(&self) -> Vec<String> {
        Vec::new()
    }
    fn scan_lines(&self, state: &mut Vec<String>, lines: &[&str]) {
        state.extend(lines.iter().map(|l| l.to_string()));
    }
    fn choose(&self, state: &Vec<String>) -> Option<Vec<String>> {
        Some(state.clone())
    }
}

struct Warns(Log);
impl ports::Warn for Warns {
    fn warn(&self, key: &str, _message: &str) {
        say(&self.0, json!(["warn", key]));
    }
}

struct Rows(Log, bool);
impl ports::TerminalSessionRows for Rows {
    fn park(&self, id: &str, exit_code: Option<i64>) -> Result<(), String> {
        say(&self.0, json!(["park", id, exit_code]));
        if self.1 {
            Err("locked".into())
        } else {
            Ok(())
        }
    }
    fn delete(&self, id: &str) -> Result<(), String> {
        say(&self.0, json!(["delete", id]));
        if self.1 {
            Err("locked".into())
        } else {
            Ok(())
        }
    }
}

struct Runner(Log, Mutex<VecDeque<i32>>);
impl channel_recall::RecallRunner for Runner {
    fn run(&self, argv: Vec<String>) -> Pin<Box<dyn Future<Output = Result<i32, String>> + Send + '_>> {
        Box::pin(async move {
            say(&self.0, json!(["run", argv]));
            match self.1.lock().unwrap_or_else(|p| p.into_inner()).pop_front() {
                Some(-99) => Err("spawn failed".into()),
                code => Ok(code.unwrap_or(0)),
            }
        })
    }
}

struct Sub {
    log: Log,
    topic: Value,
    wake: bool,
    requests: Mutex<Vec<ports::ExitWake>>,
}

impl ports::SubagentHost for Sub {
    fn topic_by_session_key(&self, key: &str) -> Option<Value> {
        (self.topic["sessionKey"] == key).then(|| self.topic.clone())
    }
    fn save_topic(&self, topic: &Value) -> Result<(), String> {
        say(&self.log, json!(["save", topic]));
        Ok(())
    }
    fn append_assistant_message(&self, key: &str, content: &str, blocks: Option<&Value>) -> Result<String, String> {
        say(&self.log, json!(["append", key, content, blocks]));
        Ok("m1".into())
    }
    fn broadcast_to_all(&self, frame: Value) {
        say(&self.log, json!(["broadcast", frame]));
    }
    fn bump_unread(&self, topic_id: &str) {
        say(&self.log, json!(["unread", topic_id]));
    }
    fn exit_result(&self, info: &Value) -> Value {
        info["_result"].clone()
    }
    fn result_key(&self, result: &Value) -> String {
        result["key"].to_string()
    }
    fn exit_body(&self, info: &Value, _language: &str) -> String {
        text(&info["_body"]).into()
    }
    fn exit_message(&self, info: &Value, _language: &str) -> String {
        text(&info["_message"]).into()
    }
    fn result_card(&self, result: &Value) -> Value {
        result["card"].clone()
    }
    fn can_wake(&self) -> bool {
        self.wake
    }
    fn request_wake(&self, request: ports::ExitWake) {
        // `card` and `key` are what the fake port carries along with the result.
        let mut result = request.result.clone();
        if let Some(fields) = result.as_object_mut() {
            fields.shift_remove("card");
            fields.shift_remove("key");
        }
        say(&self.log, json!(["wake", request.parent_session_key, result, request.row_written]));
        self.requests.lock().unwrap_or_else(|p| p.into_inner()).push(request);
    }
}

#[derive(Default)]
struct Gateway {
    log: Vec<Value>,
    disconnected: bool,
    streaming: bool,
}

impl ports::GatewayHost for Gateway {
    async fn forward_to_client(&mut self, chunk: &[u8]) -> Result<(), String> {
        self.log.push(json!(["forward", chunk.len()]));
        Ok(())
    }
    async fn close_client(&mut self) -> Result<(), String> {
        self.log.push(json!(["close"]));
        Ok(())
    }
    fn is_client_disconnected(&self) -> bool {
        self.disconnected
    }
    fn write_extra(&mut self, payload: &str) {
        self.log.push(json!(["extra", payload]));
    }
    fn broadcast_to_all(&mut self, frame: Value) {
        self.log.push(json!(["all", frame]));
    }
    fn broadcast_to_topic_subscribers(&mut self, topic_id: &str, frame: Value) {
        self.log.push(json!(["topic", topic_id, frame]));
    }
    fn update_stream_content(&mut self, _key: &str, content: &str, thinking: &str) {
        self.log.push(json!(["stream", content, thinking]));
    }
    fn update_last_message(&mut self, _key: &str, u: ports::MessageUpdate, row_id: &str) {
        self.log.push(json!(["update", u.content, u.thinking, u.end_reason, row_id]));
    }
    fn end_stream(&mut self, _key: &str) {
        self.streaming = false;
        self.log.push(json!(["end"]));
    }
    fn is_streaming(&self, _key: &str) -> bool {
        self.streaming
    }
    fn add_tool_call(&mut self, _key: &str, call: &Value, _row: &str) {
        self.log.push(json!(["tool", call]));
    }
    fn update_tool_call_result(&mut self, _key: &str, id: &Value, result: &Value, _row: &str) {
        self.log.push(json!(["result", id, result]));
    }
    fn on_done(&mut self, id: &str) {
        self.log.push(json!(["done", id]));
    }
    fn on_stream_end(&mut self) {
        self.log.push(json!(["streamEnd"]));
    }
}

struct Source {
    chunks: VecDeque<Value>,
    abort: tokio::sync::watch::Sender<bool>,
}

impl ports::ChunkSource for Source {
    async fn next_chunk(&mut self) -> Result<Option<Vec<u8>>, String> {
        match self.chunks.pop_front() {
            None => Ok(None),
            Some(Value::String(s)) if s == "!error" => Err("reset".into()),
            Some(Value::String(s)) if s == "!abort" => {
                let _ = self.abort.send(true);
                std::future::pending().await
            }
            Some(chunk) => Ok(Some(list(&chunk).iter().map(|b| int(b) as u8).collect())),
        }
    }
}

struct Watching {
    watcher: Arc<subagent_watch::SubagentWatcher>,
    host: Arc<Sub>,
    clock: Arc<AtomicI64>,
}

/// A timer the script fires by hand, ticking as `armTurnDeadline` does.
#[derive(Default)]
struct Manual {
    armed: Mutex<Option<(u64, Arc<dyn ports::DeadlineWatch>)>>,
    last_activity: Arc<AtomicI64>,
    now: Arc<AtomicI64>,
}

struct Armed(Arc<AtomicI64>, Arc<AtomicI64>);
impl ports::TurnDeadline for Armed {
    fn clear(&self) {}
    fn note_activity(&self) {
        self.0.store(self.1.load(Ordering::SeqCst), Ordering::SeqCst);
    }
}

impl ports::TurnDeadlines for Manual {
    fn arm(&self, ms: u64, watch: Arc<dyn ports::DeadlineWatch>) -> Box<dyn ports::TurnDeadline> {
        self.last_activity.store(self.now.load(Ordering::SeqCst), Ordering::SeqCst);
        *self.armed.lock().unwrap_or_else(|p| p.into_inner()) = Some((ms, watch));
        Box::new(Armed(self.last_activity.clone(), self.now.clone()))
    }
}

impl Manual {
    fn fire(&self) {
        let armed = self.armed.lock().unwrap_or_else(|p| p.into_inner()).clone();
        let Some((ms, watch)) = armed else { return };
        if watch.is_waiting_for_human() {
            watch.on_rearm();
        } else if self.now.load(Ordering::SeqCst) - self.last_activity.load(Ordering::SeqCst) >= ms as i64 {
            *self.armed.lock().unwrap_or_else(|p| p.into_inner()) = None;
            watch.on_expired();
        }
    }
}

struct Stalled {
    log: Log,
    holds: Mutex<Value>,
}

impl Stalled {
    fn flag(&self, name: &str) -> bool {
        yes(&self.holds.lock().unwrap_or_else(|p| p.into_inner())[name])
    }
}

impl ports::StallWatch for Stalled {
    fn is_waiting_for_human(&self) -> bool {
        self.flag("human")
    }
    fn is_waiting_for_checks(&self) -> bool {
        self.flag("checks")
    }
    fn is_frozen(&self) -> bool {
        self.flag("freeze")
    }
    fn is_waiting_for_background(&self) -> bool {
        self.flag("background")
    }
    fn is_waiting_for_subagent(&self) -> bool {
        self.flag("subagent")
    }
    fn is_tool_running(&self) -> bool {
        self.flag("tool")
    }
    fn get_tail(&self) -> Option<String> {
        self.holds.lock().unwrap_or_else(|p| p.into_inner())["tail"].as_str().map(str::to_string)
    }
    fn judge(&self, tail: String) -> Pin<Box<dyn Future<Output = stall_judge::StallVerdict> + Send + '_>> {
        say(&self.log, json!(["judge", tail]));
        let reply = self.holds.lock().unwrap_or_else(|p| p.into_inner())["verdict"].clone();
        Box::pin(async move {
            stall_judge::judge_stall(|_| async move { reply.as_str().map(str::to_string).ok_or(()) }, &tail).await
        })
    }
    fn on_stuck(&self) {
        say(&self.log, json!(["stuck"]));
    }
    fn on_rearm(&self, reason: &str) {
        say(&self.log, json!(["rearm", reason]));
    }
}

thread_local! {
    static SCANNER: RefCell<incremental_jsonl_scan::IncrementalJsonlScanner<Lines>> = RefCell::new(incremental_jsonl_scan::IncrementalJsonlScanner::new(Lines, 2));
    static WATCHING: RefCell<Option<Watching>> = const { RefCell::new(None) };
}

fn block_on<T>(future: impl Future<Output = T>) -> Result<T, String> {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_time().build().map_err(|e| e.to_string())?;
    Ok(runtime.block_on(future))
}

pub fn call(name: &str, args: &[Value]) -> Result<Value, String> {
    let a = |i: usize| args.get(i).cloned().unwrap_or(Value::Null);
    Ok(match name {
        "quiescence" => {
            use quiescence::*;
            let x = a(1);
            match text(&a(0)) {
                "providerSurvivesRestart" => json!(provider_survives_restart(yes(&x["reattach"]), x["enabled"].as_bool())),
                "turnSurvivesRestart" => json!(turn_survives_restart(yes(&x["providerReattaches"]), yes(&x["boardCard"]))),
                "turnComesBack" => json!(turn_comes_back(yes(&x["bridgeOn"]), yes(&x["brokerKeeps"]), yes(&x["nativeTurn"]), yes(&x["nativeDetached"]))),
                "chatGraceMs" => json!(chat_grace_ms(int(&x["unrecoverable"]), yes(&x["everyTurnComesBack"]), int(&x["capMs"]))),
                "unadoptableStreams" => json!(unadoptable_streams(list(&x).iter().map(|s| (text(&s["sessionKey"]), yes(&s["survivesRestart"]))))),
                "cardTurnsHoldingReload" => {
                    let turns = list(&x["turns"]).iter().map(|t| CardTurn { task_id: text(&t["taskId"]).into(), session_key: text(&t["sessionKey"]).into() });
                    let out = card_turns_holding_reload(turns, predicate(&x["waiting"]));
                    let shape = |v: &[CardTurn]| v.iter().map(|t| json!({ "taskId": t.task_id, "sessionKey": t.session_key })).collect::<Vec<_>>();
                    json!({ "holding": shape(&out.holding), "waiting": shape(&out.waiting) })
                }
                "unfinishedStreams" => {
                    let streams = list(&x["streams"]).to_vec();
                    json!(unfinished_streams(streams, |s| text(&s["messageId"]), predicate(&x["finished"])))
                }
                "splitOnPerson" => {
                    let out = split_on_person(strings(&x["turns"]), |s| s.as_str(), predicate(&x["waits"]));
                    json!({ "working": out.working, "onPerson": out.on_person })
                }
                "quiescenceVerdict" => json!(quiescence_verdict(x["busy"].as_str(), int(&x["unrecoverable"]), int(&x["now"]), int(&x["startedAt"]), int(&x["chatCapMs"])).as_str()),
                "unrecoverableHolders" => json!(unrecoverable_holders(Holders {
                    cards: int(&x["cards"]),
                    unadoptable: int(&x["unadoptable"]),
                    working_chats: int(&x["workingChats"]),
                    zero_turns: yes(&x["zeroTurns"]),
                    lost_working_chats: x["lostWorkingChats"].as_i64(),
                })),
                "dispatchDoor" => json!(dispatch_door(int(&x["chatsHolding"]))),
                "chatsHolding" => {
                    let cards = strings(&x["cardSessionKeys"]);
                    json!(chats_holding(&strings(&x["streamKeys"]), &strings(&x["brokerOpenKeys"]), &strings(&x["parkedKeys"]), cards.iter().map(String::as_str)))
                }
                "reloadHeldNotice" => reload_held_notice(&HeldWait {
                    waited_ms: int(&x["waitedMs"]),
                    notice_after_ms: int(&x["noticeAfterMs"]),
                    busy: text(&x["busy"]).into(),
                    holder_name: x["holderName"].as_str().map(str::to_string),
                    question: x["holderKind"] == "question",
                    wait_id: text(&x["waitId"]).into(),
                })
                .map_or(Value::Null, |n| json!({ "title": n.title, "body": n.body, "dedupeKey": n.dedupe_key })),
                "describeInFlight" => json!(describe_in_flight(&QuiescenceSources {
                    cards: int(&x["cards"]),
                    stream_keys: strings(&x["streamKeys"]),
                    broker_open_keys: strings(&x["brokerOpenKeys"]),
                    ask_open_keys: strings(&x["askOpenKeys"]),
                })),
                other => return Err(format!("unknown function {other}")),
            }
        }
        "visibleSignature" => json!(pty_activity::visible_signature(text(&a(0)))),
        "classifyFrame" => {
            let out = pty_activity::classify_frame(a(0).as_str(), text(&a(1)));
            json!({ "cosmetic": out.cosmetic, "sig": out.sig })
        }
        "isInputEcho" => json!(pty_activity::is_input_echo(a(0).as_f64(), a(1).as_f64().unwrap_or(pty_activity::INPUT_ECHO_WINDOW_MS))),
        "isResizeRepaint" => json!(pty_activity::is_resize_repaint(a(0).as_f64(), a(1).as_f64().unwrap_or(pty_activity::RESIZE_REPAINT_WINDOW_MS))),
        "countsAsActivity" => {
            let x = a(0);
            json!(pty_activity::counts_as_activity(pty_activity::ActivitySignals {
                baseline: yes(&x["baseline"]),
                cosmetic: yes(&x["cosmetic"]),
                input_echo: yes(&x["inputEcho"]),
                resize_echo: yes(&x["resizeEcho"]),
            }))
        }
        "toolsSuspendSoftTimer" => json!(soft_timer_suspension::tools_suspend_soft_timer(int(&a(0)), int(&a(1)), yes(&a(2)))),
        "parseStallVerdict" => json!(stall_judge::parse_stall_verdict(a(0).as_str()).map(|v| v.as_str())),
        "stallPrompt" => json!(stall_judge::build_stall_judge_prompt(text(&a(0)))),
        "stall" => {
            // (idle ms, steps: {now, holds, do: "fire" | "activity" | "clear"})
            let log = Log::default();
            let watch = Arc::new(Stalled { log: log.clone(), holds: Mutex::new(Value::Null) });
            let timers = Arc::new(Manual::default());
            let steps = a(1);
            let idle = int(&a(0)) as u64;
            block_on(async {
                let detector = stall_detector::arm_stall_detector(idle, watch.clone(), timers.clone());
                for step in list(&steps) {
                    timers.now.store(int(&step["now"]), Ordering::SeqCst);
                    *watch.holds.lock().unwrap_or_else(|p| p.into_inner()) = step["holds"].clone();
                    match text(&step["do"]) {
                        "activity" => detector.note_activity(),
                        "clear" => detector.clear(),
                        _ => timers.fire(),
                    }
                    for _ in 0..8 {
                        tokio::task::yield_now().await;
                    }
                }
            })?;
            taken(&log)
        }
        "humanWait" => {
            let mut ledger = human_wait::HumanWaitLedger::new();
            let mut out = Vec::new();
            for op in list(&a(0)) {
                match text(&op[0]) {
                    "open" => ledger.open(text(&op[1]), int(&op[2])),
                    "close" => ledger.close(text(&op[1]), int(&op[2])),
                    _ => ledger.close_all(int(&op[2])),
                }
                out.push(json!([ledger.total_ms(), ledger.is_waiting()]));
            }
            json!(out)
        }
        "idempotency" => {
            let mut cache = idempotency_cache::IdempotencyCache::new(int(&a(0)), int(&a(1)) as usize);
            let mut out = Vec::new();
            for op in list(&a(2)) {
                if op[0] == "remember" {
                    cache.remember(text(&op[1]), text(&op[2]), int(&op[3]));
                    out.push(json!(cache.size()));
                } else {
                    out.push(json!([cache.lookup(text(&op[1]), int(&op[2])), cache.size()]));
                }
            }
            json!(out)
        }
        "scan" => json!(SCANNER.with(|s| s.borrow_mut().scan(Path::new(text(&a(0)))))),
        "adoptedCheckout" => {
            let out = adopted_checkout::resolve_adopted_checkout(text(&a(0)), &Fs);
            json!({ "projectDir": out.project_dir, "worktreeDir": out.worktree_dir, "worktreeName": out.worktree_name })
        }
        "detectProjectPath" => {
            let messages: Vec<_> = list(&a(0)).iter().map(|m| detect_project_path::Message { role: text(&m["role"]).into(), content: text(&m["content"]).into() }).collect();
            json!(detect_project_path::detect_project_path(&messages, &detect_project_path::RealFs, text(&a(1))))
        }
        "projectRef" => {
            let candidates: Vec<_> = list(&a(1))
                .iter()
                .map(|c| project_ref::ProjectRefCandidate { path: text(&c["path"]).into(), name: c["name"].as_str().map(str::to_string), slug: c["slug"].as_str().map(str::to_string) })
                .collect();
            json!(project_ref::match_project_ref_all(text(&a(0)), &candidates, |s| s.to_lowercase().replace(' ', "-")))
        }
        "bridgeLine" => {
            let log = Log::default();
            let handled = log.clone();
            let throws = yes(&a(1));
            terminal_guards::dispatch_bridge_line(
                text(&a(0)),
                move |msg| {
                    say(&handled, json!(["handle", msg]));
                    if throws {
                        Err("boom".into())
                    } else {
                        Ok(())
                    }
                },
                &Warns(log.clone()),
            );
            taken(&log)
        }
        "settleRow" => {
            let log = Log::default();
            let row = a(0);
            terminal_guards::settle_exited_session_row(&Rows(log.clone(), yes(&a(1))), text(&row["id"]), yes(&row["resumable"]), row["exitCode"].as_i64(), &Warns(log.clone()));
            taken(&log)
        }
        "killChildren" => {
            let log = Log::default();
            let ids = strings(&a(0));
            let failing = strings(&a(1));
            terminal_guards::kill_children(
                ids.iter().map(String::as_str),
                "parent",
                |id| {
                    say(&log, json!(["kill", id]));
                    if failing.iter().any(|f| f == id) {
                        Err("gone".into())
                    } else {
                        Ok(())
                    }
                },
                &Warns(log.clone()),
            );
            taken(&log)
        }
        "readRecallCommand" => json!(channel_recall::read_recall_command(a(0).as_str())),
        "recall" => {
            // (db path, command, exit codes, ops)
            let log = Log::default();
            let runner = Arc::new(Runner(log.clone(), Mutex::new(list(&a(2)).iter().map(|c| int(c) as i32).collect())));
            let db = Db::new(Some(PathBuf::from(text(&a(0)))), channel_recall::OWNED_TABLES.iter().map(|t| t.to_string()));
            let logged = log.clone();
            let recall = channel_recall::ChannelRecall::new(db, strings(&a(1)), runner, Box::new(move |m| say(&logged, json!(["log", m.split(" failed").next()]))));
            let ops = a(3);
            block_on(async {
                for op in list(&ops) {
                    if op[0] == "register" {
                        let t = &op[2];
                        let target = channel_recall::RecallTarget { platform: text(&t["platform"]).into(), channel: text(&t["channel"]).into(), thread: t["thread"].as_str().map(str::to_string) };
                        let ok = recall.register(text(&op[1]), &target, int(&op[3])).await.map_err(|e| e.to_string());
                        say(&log, json!(["registered", ok?]));
                    } else {
                        let n = recall.deliver(text(&op[1])).await.map_err(|e| e.to_string());
                        say(&log, json!(["answered", n?]));
                    }
                }
                Ok::<_, String>(())
            })??;
            taken(&log)
        }
        "extractTextContent" => json!(subagent_watch::extract_text_content(&a(0))),
        "watchNew" => {
            let log = Log::default();
            let clock = Arc::new(AtomicI64::new(int(&a(3))));
            let host = Arc::new(Sub { log, topic: a(1), wake: yes(&a(2)), requests: Mutex::default() });
            let mut options = subagent_watch::WatcherOptions::new(Path::new("/nonexistent"));
            options.transcript_dir = PathBuf::from(text(&a(0)));
            options.watch_timeout_ms = 1000;
            let read = clock.clone();
            options.now = Arc::new(move || read.load(Ordering::SeqCst));
            let watcher = subagent_watch::SubagentWatcher::new(host.clone(), options);
            WATCHING.with(|w| *w.borrow_mut() = Some(Watching { watcher, host, clock }));
            Value::Null
        }
        "watch" | "poll" | "exit" | "clock" | "runWake" => WATCHING.with(|w| {
            let held = w.borrow();
            let Some(w) = held.as_ref() else { return Err("no watcher".to_string()) };
            match name {
                "watch" => w.watcher.watch(text(&a(0)), text(&a(1))),
                "poll" => w.watcher.poll_once(),
                "clock" => w.clock.store(int(&a(0)), Ordering::SeqCst),
                "exit" => {
                    let info = a(0);
                    let (settled, marked) = (w.host.log.clone(), w.host.log.clone());
                    w.watcher.deliver_exit(ports::SubagentExit {
                        parent_session_key: text(&info["parentSessionKey"]).into(),
                        row_written: yes(&info["rowWritten"]),
                        info,
                        settle: Some(Arc::new(move || say(&settled, json!(["settle"])))),
                        mark_row_written: Some(Arc::new(move || say(&marked, json!(["marked"])))),
                    })?;
                }
                _ => {
                    for request in std::mem::take(&mut *w.host.requests.lock().unwrap_or_else(|p| p.into_inner())) {
                        (request.write_row)()?;
                        (request.note_row_written)();
                        (request.settle)();
                    }
                }
            }
            Ok(json!({ "log": taken(&w.host.log), "watched": w.watcher.watched_count() }))
        })?,
        "gateway" => {
            let x = a(0);
            let mut options = gateway_sse_consumer::GatewayOptions::new("sk", x["topicId"].as_str(), "row");
            options.save_interval = x["saveInterval"].as_u64().unwrap_or(10);
            options.now = || 42;
            let host = Gateway { disconnected: yes(&x["disconnected"]), streaming: true, ..Gateway::default() };
            let mut processor = gateway_sse_consumer::GatewaySseProcessor::new(host, options);
            let (abort, _) = tokio::sync::watch::channel(false);
            let source = Source { chunks: list(&x["chunks"]).iter().cloned().collect(), abort: abort.clone() };
            block_on(processor.consume_gateway(source, abort))?;
            json!(processor.host.log)
        }
        "settingsKeys" => json!(serde_json::to_value(app_settings_shape::AppSettings::default()).map_err(|e| e.to_string())?.as_object().map(|o| o.keys().cloned().collect::<Vec<_>>())),
        other => return Err(format!("unknown function {other}")),
    })
}
