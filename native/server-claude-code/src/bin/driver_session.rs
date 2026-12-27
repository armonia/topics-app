//! Talks to `parity-session.test.ts` in JSON lines. A request is `{op, ..}`;
//! while serving it the driver may ask `{call, args}` (answered `{ret}` or
//! `{err}`): the ports are answered by Bun's own modules. Ends with `{result}`.

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use serde_json::{json, Value};
use topics_server_claude_code::api::{Error, IngestResult, SessionState, SessionTracker};
use topics_server_claude_code::ports::session::*;
use topics_server_claude_code::session::repo::Repo;
use topics_server_claude_code::session::external::{self, FileStat, ScanFs, ScanOptions};
use topics_server_claude_code::session::resumable::{self, ListOptions, ResumableFs};
use topics_server_claude_code::session::tracker::{frame_state, Deps, Frames, Job, Options, Scheduler, Tracker};
use topics_server_claude_code::session::state::{JsonlEvent, LineKind, ReaperConfig};
use topics_server_claude_code::session::{jsval, signal, state};
use topics_server_core::Db;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn read_line() -> Option<Value> {
    let mut line = String::new();
    if std::io::stdin().lock().read_line(&mut line).unwrap_or(0) == 0 {
        return None;
    }
    serde_json::from_str(&line).ok()
}

fn write_line(v: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}");
    let _ = out.flush();
}

static CURRENT: AtomicU64 = AtomicU64::new(0);

fn call(name: &str, args: Value) -> Result<Value, Error> {
    write_line(json!({ "call": name, "args": args, "id": CURRENT.load(Ordering::SeqCst) }));
    // Requests made while a port is being answered (a hook landing mid-read) are served here.
    let reply = loop {
        match read_line() {
            Some(q) if q.get("op").is_some() => write_line(json!({ "result": serve(&q) })),
            other => break other.unwrap_or(Value::Null),
        }
    };
    match reply.get("err") {
        Some(e) => Err(Error(e.as_str().unwrap_or("").into())),
        None => Ok(reply.get("ret").cloned().unwrap_or(Value::Null)),
    }
}

fn ask(name: &str, args: Value) -> Value {
    call(name, args).unwrap_or(Value::Null)
}

fn text(v: &Value) -> String {
    v.as_str().unwrap_or("").to_string()
}

/// One tracker's ports: every question carries its id.
#[derive(Clone, Copy)]
struct Bun(u64);

impl Bun {
    fn call(&self, name: &str, args: Value) -> Result<Value, Error> {
        CURRENT.store(self.0, Ordering::SeqCst);
        call(name, args)
    }
    fn ask(&self, name: &str, args: Value) -> Value {
        CURRENT.store(self.0, Ordering::SeqCst);
        ask(name, args)
    }
}

impl Attention for Bun {
    fn counting_tasks(&self, subject: &str) -> u64 {
        self.ask("countingTasks", json!([subject])).as_u64().unwrap_or(0)
    }
    fn observe_tasks_emptied(&self, observer: Box<dyn Fn(&str) + Send + Sync>) {
        lock(&OBSERVERS).insert(self.0, observer);
    }
    fn process_ended_crash(&self, subject: &str) -> Result<(), Error> {
        self.call("processEndedCrash", json!([subject])).map(drop)
    }
    fn remove_monitor_tasks(&self, subject: &str) -> bool {
        self.ask("removeMonitorTasks", json!([subject])) == true
    }
    fn hook_tasks(&self, subject: &str, payload: &Value, at: i64) {
        self.ask("hookTasks", json!([subject, payload, at]));
    }
    fn sync_attention(&self, subject: &str, prev: &SessionState, next: &SessionState, event: Option<&str>, terminal: bool, at: i64) {
        self.ask("syncAttention", json!([subject, prev, next, event, terminal, at]));
    }
    fn transcript_turn_started(&self, subject: &str, prev: &SessionState) {
        self.ask("transcriptTurnStarted", json!([subject, prev]));
    }
    fn transcript_ends(&self) -> Box<dyn TranscriptEnds> {
        self.ask("ends.new", json!([]));
        Box::new(*self)
    }
}

type Observer = Box<dyn Fn(&str) + Send + Sync>;
static OBSERVERS: Mutex<BTreeMap<u64, Observer>> = Mutex::new(BTreeMap::new());

impl TranscriptEnds for Bun {
    fn read(&mut self, subject: &str, line: &str, at: i64, late: bool) {
        self.ask("ends.read", json!([subject, line, at, late]));
    }
    fn expire(&mut self, subject: &str, state: &SessionState, now: i64) {
        self.ask("ends.expire", json!([subject, state, now]));
    }
    fn emptied(&mut self, subject: &str, at: i64) {
        self.ask("ends.emptied", json!([subject, at]));
    }
    fn woke(&mut self, subject: &str) {
        self.ask("ends.woke", json!([subject]));
    }
    fn drained(&mut self, subject: &str, now: i64) -> bool {
        self.ask("ends.drained", json!([subject, now])) == true
    }
    fn parked(&mut self, subject: &str) {
        self.ask("ends.parked", json!([subject]));
    }
}

impl HookOrdering for Bun {
    fn event_time(&self, fired_at: Option<&Value>, arrived_at: i64) -> i64 {
        self.ask("eventTime", json!([fired_at, arrived_at])).as_i64().unwrap_or(arrived_at)
    }
    fn dedup_key(&self, sid: &str, event: &str, tool_use_id: Option<&Value>) -> String {
        text(&self.ask("dedupKey", json!([sid, event, tool_use_id])))
    }
    fn order(&self) -> Box<dyn HookOrder> {
        self.ask("order.new", json!([]));
        Box::new(*self)
    }
}

impl HookOrder for Bun {
    fn admit(&mut self, sid: &str, event: &str, tool_use_id: Option<&Value>, at: i64) -> Verdict {
        match self.ask("admit", json!([sid, event, tool_use_id, at])).as_str() {
            Some("stale") => Verdict::Stale,
            Some("finished-call") => Verdict::FinishedCall,
            _ => Verdict::InOrder,
        }
    }
    fn opened(&mut self, sid: &str, at: i64) -> bool {
        self.ask("opened", json!([sid, at])) == true
    }
}

impl Transcripts for Bun {
    fn read_tail_window(&self, path: &str, from: u64, size: u64) -> Result<TailWindow, Error> {
        let w = self.call("readTailWindow", json!([path, from, size]))?;
        Ok(TailWindow {
            lines: w["lines"].as_array().map(|a| a.iter().map(text).collect()).unwrap_or_default(),
            consumed_bytes: w["consumedBytes"].as_u64().unwrap_or(0),
            held_bytes: w["heldBytes"].as_u64().unwrap_or(0),
        })
    }
    fn note_big_tail_read(&self, _path: &str, _held_bytes: u64) {}
    fn find_fork_continuation(
        &self,
        current_path: &str,
        consumed_bytes: u64,
        is_path_taken: &dyn Fn(&str) -> bool,
        skip: &dyn Fn(&str, f64) -> bool,
    ) -> Result<ForkResult, Error> {
        // Bun calls these synchronously: answer them for every neighbour beforehand.
        let neighbours = self.ask("neighbours", json!([current_path]));
        let (mut taken, mut skipped) = (Vec::new(), Vec::new());
        for n in neighbours.as_array().into_iter().flatten() {
            let path = text(&n[0]);
            if is_path_taken(&path) {
                taken.push(path.clone());
            }
            if skip(&path, n[1].as_f64().unwrap_or(0.0)) {
                skipped.push(path);
            }
        }
        let r = self.call("findFork", json!([current_path, consumed_bytes, taken, skipped]))?;
        Ok(ForkResult {
            found: r["found"].as_object().map(|f| ForkFound {
                session_id: text(&f["sessionId"]),
                path: text(&f["path"]),
                offset: f["offset"].as_u64().unwrap_or(0),
                matched: f["matched"].as_u64().unwrap_or(0),
            }),
            rejected: r["rejected"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|x| (text(&x["path"]), x["mtimeMs"].as_f64().unwrap_or(0.0)))
                .collect(),
        })
    }
    fn parse_transcript_delta(&self, delta: &str, parent_id: Option<&str>) -> Delta {
        let r = self.ask("parseDelta", json!([delta, parent_id]));
        Delta {
            messages: r["messages"].as_array().cloned().unwrap_or_default(),
            resolutions: r["resolutions"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|x| ToolResolution { tool_use_id: text(&x["toolUseId"]), result: text(&x["result"]), is_error: x["isError"] == true })
                .collect(),
        }
    }
    fn claude_project_dir_name(&self, cwd: &str) -> String {
        text(&self.ask("projectDirName", json!([cwd])))
    }
}

impl ImportSink for Bun {
    fn last_message_id(&self, key: &str) -> Result<Option<String>, Error> {
        Ok(self.call("sink.getLastMessageId", json!([key]))?.as_str().map(str::to_string))
    }
    fn append_messages(&self, key: &str, messages: &[Value]) -> Result<(), Error> {
        self.call("sink.appendMessages", json!([key, messages])).map(drop)
    }
    fn resolve_tool_result(&self, key: &str, r: &ToolResolution) -> Result<(), Error> {
        self.call("sink.resolveToolResult", json!([key, r.tool_use_id, r.result, r.is_error])).map(drop)
    }
    fn topic_id_for_session_key(&self, key: &str) -> Result<Option<String>, Error> {
        Ok(self.call("sink.topicIdForSessionKey", json!([key]))?.as_str().map(str::to_string))
    }
    fn announce_thread_changed(&self, key: &str) -> Result<(), Error> {
        self.call("sink.announceThreadChanged", json!([key])).map(drop)
    }
}

impl Host for Bun {
    fn attention_subject(&self, key: Option<&str>, sid: &str) -> Option<String> {
        self.ask("subject", json!([key, sid])).as_str().map(str::to_string)
    }
    fn pty_idle_ms(&self, sid: &str) -> Option<i64> {
        self.ask("ptyIdleMs", json!([sid])).as_i64()
    }
    fn is_session_locally_driven(&self, key: &str) -> bool {
        self.ask("locallyDriven", json!([key])) == true
    }
}

#[derive(Default)]
struct Manual {
    deferred: Mutex<VecDeque<Job>>,
    background: Mutex<VecDeque<Job>>,
}

impl Scheduler for Manual {
    fn defer(&self, _delay_ms: u64, job: Job) {
        lock(&self.deferred).push_back(job);
    }
    fn background(&self, job: Job) {
        lock(&self.background).push_back(job);
    }
}

fn run(queue: &Mutex<VecDeque<Job>>) {
    loop {
        let job = lock(queue).pop_front();
        match job {
            Some(job) => job(),
            None => break,
        }
    }
}

#[derive(Default)]
struct Recorded(Mutex<Vec<Value>>);

impl Frames for Recorded {
    fn publish(&self, frame: Value) {
        lock(&self.0).push(frame);
    }
}

fn state_of(s: Option<SessionState>) -> Value {
    s.map_or(Value::Null, |s| frame_state(&s))
}

fn ingest(r: Result<IngestResult, Error>) -> Value {
    let sid = |kind: &str, sid: String| json!({ "kind": kind, "claudeSessionId": sid });
    match r {
        Err(e) => json!({ "throws": e.0 }),
        Ok(IngestResult::Ok { state, changed }) => json!({ "kind": "ok", "state": frame_state(&state), "changed": changed }),
        Ok(IngestResult::UnknownSession(s)) => sid("unknown-session", s),
        Ok(IngestResult::RateLimited(s)) => sid("rate-limited", s),
        Ok(IngestResult::Duplicate(s)) => sid("duplicate", s),
        Ok(IngestResult::Stale(s)) => sid("stale", s),
        Ok(IngestResult::UnknownEvent(e)) => json!({ "kind": "unknown-event", "event": e }),
    }
}

/// The test's fake file system, asked over the same pipe.
struct TestFs;

fn stat_of(v: Value) -> Option<FileStat> {
    Some(FileStat { mtime_ms: v.get("mtimeMs")?.as_f64()?, size: v.get("size")?.as_u64()? })
}

impl ScanFs for TestFs {
    fn readdir(&self, dir: &str) -> Vec<String> {
        strings(&ask("fs.readdir", json!([dir])))
    }
    fn stat(&self, path: &str) -> Option<FileStat> {
        stat_of(ask("fs.stat", json!([path])))
    }
    fn read_tail(&self, path: &str, bytes: u64) -> String {
        text(&ask("fs.readTail", json!([path, bytes])))
    }
}

impl ResumableFs for TestFs {
    fn readdir(&self, dir: &str) -> Vec<String> {
        ScanFs::readdir(self, dir)
    }
    fn stat(&self, path: &str) -> Option<FileStat> {
        ScanFs::stat(self, path)
    }
    fn read_tail(&self, path: &str, size: u64, bytes: u64) -> String {
        text(&ask("fs.readTail", json!([path, size, bytes])))
    }
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().map(|a| a.iter().map(text).collect()).unwrap_or_default()
}

const KINDS: [(&str, LineKind); 7] = [
    ("user", LineKind::User),
    ("assistant", LineKind::Assistant),
    ("tool_use", LineKind::ToolUse),
    ("tool_result", LineKind::ToolResult),
    ("summary", LineKind::Summary),
    ("meta", LineKind::Meta),
    ("other", LineKind::Other),
];

fn event_of(v: &Value) -> JsonlEvent {
    let kind = KINDS.iter().find(|(n, _)| v["type"] == *n).map_or(LineKind::Other, |(_, k)| *k);
    let (name, input) = (v.get("name").cloned(), v.get("input").cloned());
    JsonlEvent { kind, ts: v["ts"].as_i64(), name, input, raw: v["raw"].clone() }
}

fn reaper_of(v: &Value) -> ReaperConfig {
    let d = ReaperConfig::default();
    let ms = |k: &str, d: i64| v[k].as_i64().unwrap_or(d);
    ReaperConfig {
        tool_running_timeout_ms: ms("toolRunningTimeoutMs", d.tool_running_timeout_ms),
        awaiting_approval_timeout_ms: ms("awaitingApprovalTimeoutMs", d.awaiting_approval_timeout_ms),
        start_timeout_ms: ms("startTimeoutMs", d.start_timeout_ms),
        running_timeout_ms: ms("runningTimeoutMs", d.running_timeout_ms),
        abandoned_timeout_ms: ms("abandonedTimeoutMs", d.abandoned_timeout_ms),
    }
}

/// The pure functions: `None` for an op that is not one.
fn pure(op: &str, q: &Value) -> Option<Value> {
    let prev = || serde_json::from_value::<SessionState>(q["prev"].clone()).ok();
    let now = q["now"].as_i64().unwrap_or(0);
    let counting = q["counting"].as_u64();
    let moved = |p: &SessionState, next: Option<SessionState>| json!({ "moved": next.is_some(), "state": frame_state(next.as_ref().unwrap_or(p)) });
    Some(match op {
        "applyHook" => {
            let p = prev()?;
            match state::apply_hook(&p, &q["hook"], now, counting) {
                Ok(next) => moved(&p, Some(next)),
                Err(e) => json!({ "throws": e.0 }),
            }
        }
        "applyStaleHook" => prev().map(|p| moved(&p, state::apply_stale_hook(&p, &q["hook"], now, counting)))?,
        "settleWatching" => prev().map(|p| moved(&p, state::settle_watching(&p, counting.unwrap_or(0), q["drained"] == true, now)))?,
        "applyJsonl" => {
            let p = prev()?;
            let next = state::apply_jsonl_event(&p, &event_of(&q["event"]), now);
            moved(&p, next)
        }
        "reapState" => prev().map(|p| moved(&p, state::reap_stale_session(&p, now, &reaper_of(&q["config"]), q["idle"].as_i64())))?,
        "crash" => prev().map(|p| moved(&p, state::mark_pty_crash(&p, q["code"].as_i64().unwrap_or(0) as i32, now)))?,
        "dormant" => prev().map(|p| moved(&p, state::mark_dormant(&p, now)))?,
        "revive" => prev().map(|p| moved(&p, state::revive_on_pty_activity(&p, now)))?,
        "parseLine" => state::parse_jsonl_line(&text(&q["line"])).map_or(Value::Null, |e| {
            let mut v = json!({ "type": KINDS[e.kind as usize].0, "raw": e.raw });
            for (key, field) in [("ts", e.ts.map(Value::from)), ("name", e.name), ("input", e.input)] {
                if let Some(field) = field {
                    v[key] = field;
                }
            }
            v
        }),
        "opensTurn" => json!(state::opens_turn(&event_of(&q["event"]))),
        "initialState" => frame_state(&state::make_initial_state(
            &text(&q["sid"]),
            q["sessionKey"].as_str(),
            now,
            q["jsonlPath"].as_str(),
        )),
        "newSession" => {
            let p = prev()?;
            let next = serde_json::from_value::<SessionState>(q["next"].clone()).ok()?;
            frame_state(&state::new_session_from_byte_zero(&p, next, &q["hook"]))
        }
        "split" => {
            let chunk = text(&q["chunk"]);
            let (lines, remainder) = state::split_jsonl_chunk(&chunk);
            json!({ "lines": lines, "remainder": remainder })
        }
        "derivePath" => json!(state::derive_transcript_path(&text(&q["home"]), &text(&q["cwd"]), &text(&q["sid"]))),
        "dateParse" => json!(jsval::date_parse(&text(&q["text"]))),
        "facts" => json!(external::parse_transcript_facts(&text(&q["text"]))),
        "title" => json!(resumable::parse_transcript_title(&text(&q["text"]))),
        "owningProject" => json!(external::resolve_owning_project(&text(&q["cwd"]), &strings(&q["candidates"]))),
        "scan" => {
            let known: HashSet<String> = strings(&q["known"]).into_iter().collect();
            let candidates = strings(&q["candidates"]);
            let id_for = |p: &str| format!("id:{p}");
            let mut o = ScanOptions::new(&text(&q["home"]), &known, &candidates, &id_for);
            o.now_ms = q["nowMs"].as_f64().unwrap_or(o.now_ms);
            o.window_ms = q["windowMs"].as_f64().unwrap_or(o.window_ms);
            o.active_ms = q["activeMs"].as_f64().unwrap_or(o.active_ms);
            if let Some(dir) = q["projectsDir"].as_str() {
                o.projects_dir = dir.to_string();
            }
            if let Some(dir) = q["worktreeRoot"].as_str() {
                o.worktree_root = dir.to_string();
            }
            let ids = &q["projectIds"];
            let mapped = |p: &str| ids.get(p).and_then(Value::as_str).map_or_else(|| format!("id:{p}"), str::to_string);
            o.project_id_for = &mapped;
            if q["fakeFs"] == true {
                o.fs = &TestFs;
            }
            json!(external::scan_external_claude_sessions(&o))
        }
        "resumable" => {
            let owned: HashSet<String> = strings(&q["owned"]).into_iter().collect();
            let project = text(&q["project"]);
            let mut o = ListOptions::new(&text(&q["home"]), &project, &owned, &Bun(0));
            o.before = q["before"].as_str();
            o.page_size = q["pageSize"].as_u64().map_or(o.page_size, |n| n as usize);
            o.now_ms = q["nowMs"].as_f64().unwrap_or(o.now_ms);
            o.active_ms = q["activeMs"].as_f64().unwrap_or(o.active_ms);
            if let Some(dir) = q["projectsDir"].as_str() {
                o.projects_dir = dir.to_string();
            }
            if q["fakeFs"] == true {
                o.fs = &TestFs;
            }
            json!(resumable::list_resumable_claude_sessions(&o))
        }
        "signal" => {
            let env: BTreeMap<String, String> = serde_json::from_value(q["env"].clone()).unwrap_or_default();
            let existing = strings(&q["existing"]);
            json!(signal::has_claude_session_signal(&env, |p| existing.iter().any(|x| x == p), || text(&q["homedir"])))
        }
        _ => return None,
    })
}

fn repo_op(repo: &Repo, op: &str, q: &Value) -> Value {
    let one = |r: Result<Option<SessionState>, Error>| r.map(state_of);
    let many = |r: Result<Vec<SessionState>, Error>| r.map(|a| Value::Array(a.iter().map(frame_state).collect()));
    let (a, b) = (text(&q["a"]), text(&q["b"]));
    let answer = match op {
        "loadById" => one(repo.load_by_claude_session_id(&a)),
        "loadByKey" => one(repo.load_by_session_key(&a)),
        "listAll" => many(repo.list_all()),
        "listActive" => many(repo.list_active()),
        "listLive" => many(repo.list_live()),
        "listImportable" => many(repo.list_importable()),
        "pathTaken" => repo.is_transcript_path_taken(&a, &b).map(Value::from),
        "setImportOffset" => repo.set_import_offset(&a, q["offset"].as_u64().unwrap_or(0)).map(Value::from),
        "relink" => repo
            .relink_transcript(
                &a,
                &b,
                &text(&q["to"]),
                &text(&q["sid"]),
                q["offset"].as_u64().unwrap_or(0),
                q["updatedAt"].as_i64().unwrap_or(0),
            )
            .map(Value::from),
        "update" => serde_json::from_value::<SessionState>(q["state"].clone())
            .map_err(|e| Error(e.to_string()))
            .and_then(|s| repo.update(&s))
            .map(Value::from),
        _ => return json!({ "unknownOp": op }),
    };
    answer.unwrap_or_else(|e| json!({ "throws": e.0 }))
}

static OPEN: Mutex<BTreeMap<u64, Arc<Open>>> = Mutex::new(BTreeMap::new());
static NOW: AtomicI64 = AtomicI64::new(0);
static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();

fn runtime() -> &'static tokio::runtime::Runtime {
    RUNTIME.get_or_init(|| tokio::runtime::Runtime::new().expect("runtime"))
}

struct Open {
    tracker: Tracker,
    scheduler: Arc<Manual>,
    frames: Arc<Recorded>,
}

fn serve(q: &Value) -> Value {
    let op = text(&q["op"]);
    let id = q["id"].as_u64().unwrap_or(0);
    if let Some(t) = q["now"].as_i64() {
        NOW.store(t, Ordering::SeqCst);
    }
    if op == "new" {
        let db = Db::new(Some(text(&q["db"]).into()), ["claude_code_sessions".to_string()]);
        let mut options = Options::new(text(&q["home"]));
        let ms = |k: &str, d: i64| q[k].as_i64().unwrap_or(d);
        options.dedup_window_ms = ms("dedupWindowMs", options.dedup_window_ms);
        options.rate_limit_per_sec = q["rateLimitPerSec"].as_u64().unwrap_or(options.rate_limit_per_sec);
        options.fork_stale_ms = ms("forkStaleMs", options.fork_stale_ms);
        options.fork_scan_cooldown_ms = ms("forkScanCooldownMs", options.fork_scan_cooldown_ms);
        options.reaper = reaper_of(&q["reaperConfig"]);
        let scheduler = Arc::new(Manual::default());
        let frames = Arc::new(Recorded::default());
        let ports = Arc::new(Bun(id));
        let deps = Deps {
            db,
            runtime: runtime().handle().clone(),
            frames: frames.clone(),
            scheduler: scheduler.clone(),
            now: Arc::new(|| NOW.load(Ordering::SeqCst)),
            attention: ports.clone(),
            hooks: ports.clone(),
            transcripts: ports.clone(),
            host: ports.clone(),
            import_sink: (q["importSink"] == true).then(|| ports.clone() as Arc<dyn ImportSink>),
        };
        let tracker = Tracker::new(deps, options);
        lock(&OPEN).insert(id, Arc::new(Open { tracker, scheduler, frames }));
        Value::Null
    } else if let Some(v) = pure(&op, q) {
        v
    } else if let Some(path) = q["repo"].as_str() {
        let db = Db::new(Some(path.into()), ["claude_code_sessions".to_string()]);
        repo_op(&Repo::new(db, runtime().handle().clone()), &op, q)
    } else if let Some(o) = { let o = lock(&OPEN).get(&id).cloned(); o } {
        let t = &o.tracker;
        let sid = text(&q["sid"]);
        let at = q["now"].as_i64();
        match op.as_str() {
            "hook" => ingest(t.try_ingest_hook(&q["payload"], at)),
            "ptyCrash" => json!(t.note_pty_crash(&sid, q["code"].as_i64().unwrap_or(0) as i32, at)),
            "noteDormant" => json!(t.note_dormant(&sid, at)),
            "ptyActivity" => json!(t.note_pty_activity(&sid, at)),
            "watchDelivered" => json!(t.note_watch_delivered(&sid, at)),
            "line" => json!(t.ingest_transcript_line(&sid, &text(&q["line"]), at)),
            "register" => {
                t.register_terminal_session(&sid, q["cwd"].as_str(), at);
                Value::Null
            }
            "drop" => {
                t.drop_terminal_session(&sid);
                Value::Null
            }
            "reap" => json!(t.reap_once(at)),
            "list" => Value::Array(t.list_sessions().iter().map(frame_state).collect()),
            "get" => state_of(t.get_session(&sid)),
            "getByKey" => state_of(t.get_session_by_key(&sid)),
            "recover" => json!(t.recover_from_jsonl(at)),
            "tail" => json!(t.tail_once(at)),
            "import" => json!(t.import_once(at)),
            "syncImport" => json!(t.sync_import_offset_to_end(&sid)),
            "emptied" => {
                if let Some(f) = lock(&OBSERVERS).get(&id) {
                    f(&sid);
                }
                Value::Null
            }
            "background" => {
                run(&o.scheduler.background);
                t.wait_catch_ups();
                Value::Null
            }
            "frames" => {
                if q["deferred"] != false {
                    run(&o.scheduler.deferred);
                }
                Value::Array(std::mem::take(&mut *lock(&o.frames.0)))
            }
            _ => json!({ "unknownOp": op }),
        }
    } else {
        json!({ "unknownOp": op })
    }
}

fn main() {
    while let Some(q) = read_line() {
        let result = serve(&q);
        write_line(json!({ "result": result }));
    }
}
