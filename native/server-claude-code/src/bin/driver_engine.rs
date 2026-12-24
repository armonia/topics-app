//! Drives the `engine` area from `parity-engine.test.ts`: JSON requests on
//! stdin, replies and handler calls on stdout. The broker port is answered by a
//! small client of the real ai-bridge daemon (the bridge area's job in the
//! server), the other ports with values the test computed with Bun's own code.

#[cfg(unix)]
mod driver {
    use std::collections::{BTreeMap, HashMap, HashSet};
    use std::io::{BufRead, Write};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex, MutexGuard};
    use std::time::Duration;

    use base64::Engine as _;
    use serde_json::{json, Map, Value};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixStream;
    use tokio::runtime::Handle;
    use tokio::sync::{mpsc, oneshot};
    use topics_server_claude_code::api::*;
    use topics_server_claude_code::engine::{ClaudeCodeProvider, EngineOptions, TurnState};
    use topics_server_claude_code::ports::engine::*;
    use topics_server_claude_code::ports::provider::{AgentEnv, ClaudeHooks, ClaudeSettings, Credentials, ProviderHold};
    use topics_server_claude_code::ports::turn::*;
    use topics_server_core::Db;

    fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
        m.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn send(value: &Value) {
        let mut out = std::io::stdout().lock();
        let _ = writeln!(out, "{value}");
        let _ = out.flush();
    }

    fn text(v: &Value) -> Option<String> {
        v.as_str().map(str::to_owned)
    }

    // ------------------------------------------------------------ broker

    #[derive(Default)]
    struct Routes {
        handlers: HashMap<String, Arc<dyn SessionHandlers>>,
        waiters: HashMap<u64, oneshot::Sender<Value>>,
        killed: HashSet<String>,
        spawning: HashMap<String, u64>,
    }

    struct Client {
        routes: Arc<Mutex<Routes>>,
        out: mpsc::UnboundedSender<String>,
        rid: AtomicU64,
    }

    impl Client {
        async fn connect(socket: &str) -> Arc<Client> {
            let stream = UnixStream::connect(socket).await.expect("the daemon is listening");
            let (read, mut write) = stream.into_split();
            let (out, mut queued) = mpsc::unbounded_channel::<String>();
            tokio::spawn(async move {
                while let Some(line) = queued.recv().await {
                    if write.write_all(line.as_bytes()).await.is_err() {
                        break;
                    }
                }
            });
            let routes = Arc::new(Mutex::new(Routes::default()));
            let shared = routes.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(read).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Ok(frame) = serde_json::from_str::<Value>(&line) {
                        deliver(&shared, frame);
                    }
                }
            });
            Arc::new(Client { routes, out, rid: AtomicU64::new(0) })
        }

        fn post(&self, mut frame: Value) -> u64 {
            let rid = self.rid.fetch_add(1, Ordering::SeqCst) + 1;
            frame["rid"] = rid.into();
            let _ = self.out.send(format!("{frame}\n"));
            rid
        }

        async fn request(&self, frame: Value) -> Result<Value, Error> {
            let (tx, rx) = oneshot::channel();
            let rid = self.rid.fetch_add(1, Ordering::SeqCst) + 1;
            lock(&self.routes).waiters.insert(rid, tx);
            if frame["type"] == "spawn" {
                lock(&self.routes).spawning.insert(text(&frame["id"]).unwrap_or_default(), rid);
            }
            let mut frame = frame;
            frame["rid"] = rid.into();
            let _ = self.out.send(format!("{frame}\n"));
            tokio::time::timeout(Duration::from_secs(10), rx)
                .await
                .map_err(|_| Error("ai-bridge: ack timeout".into()))?
                .map_err(|_| Error("ai-bridge: closed".into()))
        }

        async fn attach_at(&self, id: &str, from: u64) -> Result<AttachResult, Error> {
            let m = self.request(json!({ "type": "attach", "id": id, "fromOffset": from })).await?;
            Ok(AttachResult {
                end_offset: m["endOffset"].as_u64().unwrap_or(0),
                alive: m["alive"] == true,
                exit_code: m["exitCode"].as_i64().map(|c| c as i32),
                missing: m["missing"] == true,
                last_data_at: m["lastDataAt"].as_i64(),
                protocol: m["protocol"].as_u64().unwrap_or(1) as u32,
            })
        }

        async fn sessions(&self) -> Result<Vec<SessionInfo>, Error> {
            let m = self.request(json!({ "type": "list" })).await?;
            serde_json::from_value(m["sessions"].clone()).map_err(|e| Error(e.to_string()))
        }
    }

    /// Frames are handled in wire order, so a replay is folded before its ack.
    fn deliver(routes: &Arc<Mutex<Routes>>, m: Value) {
        let id = text(&m["id"]).unwrap_or_default();
        let kind = m["type"].as_str().unwrap_or("").to_owned();
        let handlers = {
            let mut r = lock(routes);
            let rid = m["rid"].as_u64();
            if kind == "spawned" && rid.is_none_or(|rid| r.spawning.get(&id) == Some(&rid)) {
                r.spawning.remove(&id);
                r.killed.remove(&id);
            }
            if let Some(waiter) = rid.and_then(|rid| r.waiters.remove(&rid)) {
                let _ = waiter.send(m);
                return;
            }
            if r.killed.contains(&id) || (kind == "exit" && r.spawning.contains_key(&id)) {
                return;
            }
            r.handlers.get(&id).cloned()
        };
        let Some(h) = handlers else { return };
        let chunk = || base64::engine::general_purpose::STANDARD.decode(m["chunk"].as_str().unwrap_or("")).unwrap_or_default();
        match kind.as_str() {
            "data" => h.on_data(&chunk(), m["offset"].as_u64().unwrap_or(0)),
            "stderr" => h.on_stderr(&chunk()),
            "exit" => h.on_exit(m["exitCode"].as_i64().map(|c| c as i32), m["endOffset"].as_u64()),
            _ => {}
        }
    }

    /// No daemon in direct mode: every call says so.
    struct Daemon(Option<Arc<Client>>);

    impl Daemon {
        fn client(&self) -> Result<Arc<Client>, Error> {
            self.0.clone().ok_or_else(|| Error("no daemon".into()))
        }
    }

    impl Broker for Daemon {
        fn spawn<'a>(&'a self, id: &'a str, opts: SpawnOpts, handlers: Arc<dyn SessionHandlers>) -> Task<'a, Result<i64, Error>> {
            self.register_handlers(id, handlers);
            Box::pin(async move { Ok(self.spawn_child(id, opts).await?.pid) })
        }
        fn attach<'a>(&'a self, id: &'a str, from: u64, handlers: Arc<dyn SessionHandlers>) -> Task<'a, Result<AttachResult, Error>> {
            self.register_handlers(id, handlers);
            self.attach_from(id, from, None)
        }
        fn write<'a>(&'a self, id: &'a str, data: &'a str) -> Task<'a, Result<(), Error>> {
            Box::pin(async move { self.send_write(id, data, None) })
        }
        fn signal<'a>(&'a self, id: &'a str, signal: &'a str) -> Task<'a, Result<(), Error>> {
            Box::pin(async move { self.send_signal(id, signal) })
        }
        fn kill<'a>(&'a self, id: &'a str) -> Task<'a, Result<(), Error>> {
            Box::pin(async move {
                self.send_kill(id);
                Ok(())
            })
        }
        fn list<'a>(&'a self) -> Task<'a, Result<Vec<SessionInfo>, Error>> {
            Box::pin(async move { self.client()?.sessions().await })
        }
    }

    impl EngineBroker for Daemon {
        fn register_handlers(&self, id: &str, handlers: Arc<dyn SessionHandlers>) {
            if let Ok(c) = self.client() {
                lock(&c.routes).handlers.insert(id.to_owned(), handlers);
            }
        }
        fn unregister(&self, id: &str) {
            if let Ok(c) = self.client() {
                lock(&c.routes).handlers.remove(id);
            }
        }
        fn spawn_child<'a>(&'a self, id: &'a str, o: SpawnOpts) -> Task<'a, Result<Spawned, Error>> {
            Box::pin(async move {
                let frame = json!({ "type": "spawn", "id": id, "cliPath": o.cli_path, "args": o.args, "cwd": o.cwd, "env": o.env });
                let m = self.client()?.request(frame).await?;
                if m["type"] == "error" {
                    return Err(Error(format!("ai-bridge spawn: {}", m["error"].as_str().unwrap_or(""))));
                }
                Ok(Spawned { pid: m["pid"].as_i64().unwrap_or(0), resumed: m["resumed"] == true })
            })
        }
        fn attach_from<'a>(&'a self, id: &'a str, from: u64, _: Option<u32>) -> Task<'a, Result<AttachResult, Error>> {
            Box::pin(async move { self.client()?.attach_at(id, from).await })
        }
        fn attach_whole<'a>(&'a self, id: &'a str, from: u64, _: Option<u32>) -> Task<'a, Result<AttachResult, Error>> {
            Box::pin(async move { self.client()?.attach_at(id, from).await })
        }
        fn attach_live<'a>(&'a self, id: &'a str, _: Option<u32>) -> Task<'a, Result<(AttachResult, u64), Error>> {
            Box::pin(async move {
                let c = self.client()?;
                let from = c.sessions().await?.iter().find(|s| s.id == id).map_or(0, |s| s.end_offset);
                Ok((c.attach_at(id, from).await?, from))
            })
        }
        fn peek_sessions(&self) -> Task<'_, Result<Vec<SessionInfo>, Error>> {
            Box::pin(async move { self.client()?.sessions().await })
        }
        fn send_write(&self, id: &str, data: &str, mark: Option<&str>) -> Result<(), Error> {
            let mut frame = json!({ "type": "write", "id": id, "data": data });
            if let Some(mark) = mark.filter(|m| !m.is_empty()) {
                frame["mark"] = mark.into();
            }
            self.client()?.post(frame);
            Ok(())
        }
        fn send_signal(&self, id: &str, signal: &str) -> Result<(), Error> {
            self.client()?.post(json!({ "type": "signal", "id": id, "signal": signal }));
            Ok(())
        }
        fn send_kill(&self, id: &str) {
            if let Ok(c) = self.client() {
                c.post(json!({ "type": "kill", "id": id }));
                let mut r = lock(&c.routes);
                r.handlers.remove(id);
                r.killed.insert(id.to_owned());
            }
        }
        fn detach(&self, id: &str) {
            if let Ok(c) = self.client() {
                c.post(json!({ "type": "detach", "id": id }));
            }
        }
        fn daemon_pid(&self) -> Option<i64> {
            None
        }
        fn on_reconnect(&self, _: Box<dyn Fn() + Send + Sync>) -> Box<dyn FnOnce() + Send> {
            Box::new(|| {})
        }
    }

    // ------------------------------------------------------------ cursor rules

    /// `claude/broker-cursor.ts`, as the bridge area will answer it.
    struct Rules;

    impl CursorRules for Rules {
        fn admit_frame(&self, c: &mut Cursor, len: usize, offset: u64) -> Option<(usize, u64)> {
            let folded = |c: &mut Cursor, skip: usize, offset: u64| {
                c.reattach_live = false;
                c.rewind_lost = false;
                Some((skip, offset))
            };
            if let Some(from) = c.rewind_from {
                if offset != from {
                    return None;
                }
                c.rewind_from = None;
                return folded(c, 0, offset);
            }
            if c.rewind_lost && offset > c.consumed_offset {
                return None;
            }
            if offset < c.consumed_offset && !c.replay_mute {
                let seen = (c.consumed_offset - offset) as usize;
                if seen >= len {
                    return None;
                }
                let at = c.consumed_offset;
                return folded(c, seen, at);
            }
            folded(c, 0, offset)
        }
        fn abandon_rewind(&self, c: &mut Cursor) {
            if c.rewind_from.take().is_some() {
                c.rewind_lost = true;
            }
        }
        fn close_after_tail(&self, c: &Cursor, end: Option<u64>) -> TailClose {
            let Some(gap) = end.and_then(|e| e.checked_sub(c.consumed_offset)).filter(|g| *g > 0) else { return TailClose::Now };
            let why = if !c.alive {
                "its process was already given up"
            } else if c.aborting || c.stopped {
                "the turn was stopped, and a stopped child's tail is dropped"
            } else if c.attach_pending {
                "its first attach had not landed, so there is no cursor of ours to fetch from"
            } else if c.reattach_live {
                "its cursor was left inside the history by a scan cut short, and what follows it there is no new turn"
            } else {
                return TailClose::Fetch { from: c.consumed_offset, gap };
            };
            TailClose::Skip { gap, why }
        }
    }

    // ------------------------------------------------------------ deadlines

    struct Deadline(Arc<AtomicBool>);

    impl TurnDeadline for Deadline {
        fn clear(&self) {
            self.0.store(true, Ordering::SeqCst);
        }
        fn note_activity(&self) {}
    }

    struct Timers(Handle);

    impl Deadlines for Timers {
        fn arm(&self, ms: u64, rearm: u64, waiting: Box<dyn Fn() -> bool + Send + Sync>, expired: Box<dyn FnOnce() + Send>) -> Box<dyn TurnDeadline> {
            let stopped = Arc::new(AtomicBool::new(false));
            let flag = stopped.clone();
            self.0.spawn(async move {
                let mut wait = ms;
                loop {
                    tokio::time::sleep(Duration::from_millis(wait)).await;
                    if flag.load(Ordering::SeqCst) {
                        return;
                    }
                    if !waiting() {
                        break;
                    }
                    wait = rearm;
                }
                expired();
            });
            Box::new(Deadline(stopped))
        }
    }

    // ------------------------------------------------------------ host

    /// What the test computed with Bun's code.
    struct Host {
        given: Value,
        db: Db,
    }

    impl Host {
        fn say(&self, name: &str, value: Value) {
            send(&json!({ "host": name, "value": value }));
        }
    }

    impl EngineHost for Host {
        fn is_global_coordinator(&self, _: &str) -> bool {
            false
        }
        fn card_id_for_session(&self, _: &str) -> Option<String> {
            None
        }
        fn apply_job_quota(&self, _: &str, _: &mut BTreeMap<String, String>) -> Option<u64> {
            None
        }
        fn permission_mode_for_autonomy(&self, autonomy: &str) -> String {
            text(&self.given["permissionModes"][autonomy]).unwrap_or_default()
        }
        fn permission_prompt_tool(&self) -> String {
            text(&self.given["permissionPromptTool"]).unwrap_or_default()
        }
        fn agent_workspace(&self, _: &str, default: Option<&str>) -> String {
            default.unwrap_or("/tmp").to_owned()
        }
        fn demote_agent_cli(&self, _: &str, _: &str, _: i64) {}
        fn hook_script_path(&self) -> Option<String> {
            text(&self.given["hookScriptPath"])
        }
        fn session_worktree_hook_path(&self) -> Option<String> {
            text(&self.given["worktreeHookPath"])
        }
        fn delegation_hook_path(&self) -> Option<String> {
            text(&self.given["delegationHookPath"])
        }
        fn subagent_policy(&self, _: &str) -> Option<bool> {
            None
        }
        fn agent_system_prompt(&self, _: bool, _: bool) -> String {
            text(&self.given["systemPrompt"]).unwrap_or_default()
        }
        fn claude_effort(&self, topic: Option<&str>) -> Option<String> {
            topic.map(str::to_owned).or_else(|| text(&self.given["effort"]))
        }
        fn mcp_output_tokens(&self) -> Option<u64> {
            self.given["mcpOutputTokens"].as_u64()
        }
        fn record_cli_slash_commands(&self, _: &str, _: &Value) {}
        fn observe_plan_usage(&self, _: Value) {}
        fn read_fast_mode(&self, _: &Value) -> Option<Value> {
            None
        }
        fn same_fast_mode(&self, _: &Value, _: Option<&Value>) -> bool {
            true
        }
        fn fast_mode_command(&self, _: Option<&Value>, _: bool) -> Option<String> {
            None
        }
        fn fast_mode_multiplier(&self, _: &str) -> Value {
            1.into()
        }
        fn patch_fast_mode(&self, _: Value) {}
        fn probe_binary<'a>(&'a self, _: &'a str) -> Task<'a, BinaryProbe> {
            Box::pin(async { BinaryProbe::default() })
        }
        fn handoff_from_store(&self, _: &str) -> Option<String> {
            None
        }
        fn is_human_hold(&self, _: &str) -> bool {
            false
        }
        fn release_human_hold(&self, _: &str, _: &str) {}
        fn end_ask(&self, _: &str) {}
        /// The two shapes the scenarios produce.
        fn classify_result_event(&self, event: &Value) -> Value {
            let subtype = event["subtype"].as_str().unwrap_or("");
            if event["is_error"] != true && !subtype.starts_with("error") {
                return json!({ "end": "end_turn" });
            }
            let said = if event["is_error"] == true { event["result"].as_str().unwrap_or("") } else { "" };
            let detail: Vec<&str> = [subtype, said].into_iter().filter(|s| !s.is_empty()).collect();
            json!({ "end": "error", "cause": "provider-error", "detail": detail.join(" ") })
        }
        fn set_session_cli_pid(&self, _: &str, _: i64) {}
        fn clear_session_cli_pid(&self, _: &str) {}
        fn consume_fork(&self, _: &str) {}
        fn restore_swept_transcript(&self, _: &str, _: &str, _: &str) {}
        fn fork_start(&self, _: &str, _: &str, _: bool) -> Option<ForkFrom> {
            None
        }
        fn main_assistant(&self, _: &str, _: Option<&str>) -> Option<(String, String)> {
            None
        }
        fn newest_sonnet_id(&self) -> String {
            "claude-sonnet".into()
        }
        fn live_model_ids(&self) -> Task<'_, Vec<String>> {
            Box::pin(async { Vec::new() })
        }
        fn declared_windows(&self, _: &[String]) -> BTreeMap<String, u64> {
            BTreeMap::new()
        }
    }

    impl InputHost for Host {
        fn partial_args_emit_ms(&self) -> i64 {
            self.given["partialArgsEmitMs"].as_i64().unwrap_or(0)
        }
        fn extract_primary_tool_arg(&self, _: &str) -> Option<(String, String)> {
            None
        }
        /// Only the Topics question tool, as the scenarios use it.
        fn detect_user_input_request(&self, name: &str, input: &Value) -> Option<Value> {
            (name == "mcp__topics__ask_user_question").then(|| json!({ "kind": "raw", "rawInput": input }))
        }
        fn is_spawned_child_session(&self, _: &str) -> bool {
            false
        }
    }

    impl Transcripts for Host {
        fn claude_transcript_path(&self, cwd: &str, id: &str) -> PathBuf {
            Path::new(cwd).join(format!("{id}.jsonl"))
        }
        fn find_claude_transcript(&self, _: &str, _: &str) -> Option<PathBuf> {
            None
        }
    }

    impl McpHost for Host {
        fn topics_home(&self) -> String {
            text(&self.given["topicsHome"]).unwrap_or_default()
        }
        fn issue_session_token_file(&self, _: &str, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn bridge_launch(&self, flags: &[String]) -> (String, Vec<String>) {
            ("topics-mcp".into(), flags.to_vec())
        }
        fn resolve_inherited_mcp(&self) -> InheritedMcp {
            InheritedMcp::default()
        }
        fn gateway_server_spec(&self, _: &str, _: &str) -> Option<Value> {
            None
        }
    }

    impl Dispatch for Host {
        fn is_dispatched(&self, _: &str) -> bool {
            false
        }
    }

    impl HumanHold for Host {
        fn released_at(&self, _: &str) -> Option<i64> {
            None
        }
    }

    impl StopReasons for Host {
        fn cancelled(&self, cause: &str, detail: Option<&str>) -> Value {
            let mut end = json!({ "end": "cancelled", "cause": cause });
            if let Some(detail) = detail {
                end["detail"] = detail.into();
            }
            end
        }
    }

    impl ClaudeHooks for Host {
        fn topics_hooks(&self, _: &str) -> Value {
            self.given["topicsHooks"].clone()
        }
        fn worktree_hooks(&self, _: &str) -> Value {
            self.given["worktreeHooks"].clone()
        }
        fn live_checkout_guard_hooks(&self) -> Value {
            json!({})
        }
    }

    impl AgentEnv for Host {
        fn agent_base_env(&self) -> BTreeMap<String, String> {
            serde_json::from_value(self.given["env"].clone()).unwrap_or_default()
        }
        fn ask_transport_ceiling_ms(&self) -> u64 {
            self.given["askCeilingMs"].as_u64().unwrap_or(0)
        }
    }

    impl ProviderHold for Host {
        fn hold_for_api_down(&self, _: i64) {}
        fn lift_api_down_hold(&self, _: i64) {}
    }

    impl Credentials for Host {
        fn read_files(&self) -> Result<Option<Value>, Error> {
            Ok(None)
        }
        fn read(&self) -> topics_server_claude_code::api::Task<'_, Result<Option<Value>, Error>> {
            Box::pin(async { Ok(None) })
        }
    }

    impl ClaudeSettings for Host {
        fn claude_model(&self) -> Option<String> {
            None
        }
        fn claude_max_tokens(&self) -> Option<f64> {
            None
        }
    }

    // ------------------------------------------------------------ sinks, observers

    struct Tagged(String);

    impl StreamSink for Tagged {
        fn emit(&self, event: StreamEvent) {
            send(&json!({ "tag": self.0, "method": event.method, "args": event.args }));
        }
    }

    fn sink(tag: &str) -> Sink {
        Arc::new(Tagged(tag.to_owned()))
    }

    /// The server's observers: a wake is adopted on the spot, under tag `woken`.
    struct Watch {
        host: Arc<Host>,
    }

    impl EngineObservers for Watch {
        fn woken_turn(&self, key: &str, events: Vec<Value>, _: topics_server_claude_code::turn::woken::WakeTicket) -> Result<WokenAnswer, Error> {
            self.host.say("woken", json!([key, events.len()]));
            Ok(WokenAnswer::Adopt { sink: sink(&format!("woken:{key}")), row_id: None })
        }
        fn turn_released(&self, key: &str) {
            self.host.say("released", json!(key));
        }
        fn process_ended(&self, key: &str, cause: &'static str, by_person: bool) {
            self.host.say("ended", json!([key, cause, by_person]));
        }
    }

    // ------------------------------------------------------------ loop

    pub async fn run() {
        let (lines, mut requests) = mpsc::unbounded_channel::<Value>();
        std::thread::spawn(move || {
            for line in std::io::stdin().lock().lines().map_while(Result::ok) {
                if let Ok(v) = serde_json::from_str(&line) {
                    if lines.send(v).is_err() {
                        break;
                    }
                }
            }
        });
        let mut provider: Option<ClaudeCodeProvider> = None;
        while let Some(req) = requests.recv().await {
            let id = req["id"].clone();
            let op = req["op"].as_str().unwrap_or("").to_owned();
            let key = text(&req["key"]).unwrap_or_default();
            let reply = move |value: Value| send(&json!({ "reply": id, "value": value }));
            if op == "init" {
                provider = Some(build(&req).await);
                reply(Value::Null);
                continue;
            }
            let Some(p) = provider.clone() else { continue };
            // Each request runs on its own, like the calls into Bun's provider.
            tokio::spawn(async move {
                let value = match op.as_str() {
                    "send" => {
                        let tag = text(&req["tag"]).unwrap_or_default();
                        let options = SendOptions { run_id: None, options: req["options"].as_object().cloned().unwrap_or_else(Map::new) };
                        match p.send(&key, req["text"].as_str().unwrap_or(""), sink(&tag), options).await {
                            Ok(o) => json!({ "notSent": o.not_sent }),
                            Err(e) => json!({ "error": e.0 }),
                        }
                    }
                    "abort" => {
                        p.abort(&key, AbortReason::User).await;
                        Value::Null
                    }
                    "reset" => {
                        p.reset_session(&key).await;
                        Value::Null
                    }
                    "resume" => match p.resume_with_tool_response(&key, req["tool"].as_str().unwrap_or(""), req["response"].clone()).await {
                        Ok(()) => Value::Null,
                        Err(e) => json!({ "error": e.0 }),
                    },
                    "reattach" => {
                        let tag = text(&req["tag"]).unwrap_or_default();
                        let outcome = p.reattach(&key, sink(&tag), text(&req["rowId"])).await;
                        json!(match outcome {
                            Reattach::Completed => "completed",
                            Reattach::Live => "live",
                            Reattach::AwaitingInput => "awaiting-input",
                            Reattach::Dead => "dead",
                        })
                    }
                    "register" => {
                        p.register_stream_handler(&key, sink(&text(&req["tag"]).unwrap_or_default()));
                        Value::Null
                    }
                    "resync" => json!(p.resync_stream(&key, None).await),
                    "refresh" => json!(p.refresh_session_config(&key, &mut Vec::new())),
                    "background" => {
                        let state = match p.background_state(&key) {
                            BackgroundState::Running => "running",
                            BackgroundState::WakeQueued => "wake-queued",
                            BackgroundState::None => "none",
                        };
                        let tasks = p.background_work_detail(&key).map(|d| {
                            d["tasks"].as_array().into_iter().flatten().map(|t| json!([t["type"], t["description"]])).collect::<Vec<_>>()
                        });
                        json!({ "has": p.has_background_work(&key), "state": state, "tasks": tasks })
                    }
                    "probe" => json!(match p.broker_turn_state(&key, req["park"] == true).await {
                        TurnState::Open => "open",
                        TurnState::Idle => "idle",
                        TurnState::Unknown => "unknown",
                    }),
                    "live" => json!(p.has_live_session(&key).await),
                    "alive" => json!(p.is_turn_process_alive(&key)),
                    "stop" => {
                        p.stop().await;
                        Value::Null
                    }
                    other => json!({ "error": format!("unknown op {other}") }),
                };
                reply(value);
            });
        }
    }

    async fn build(given: &Value) -> ClaudeCodeProvider {
        let db = Db::new(text(&given["db"]).map(PathBuf::from), ["claude_code_sessions".to_owned()]);
        let bridge = given["bridge"] == true;
        let client = match text(&given["socket"]) {
            Some(socket) if bridge => Some(Client::connect(&socket).await),
            _ => None,
        };
        let host = Arc::new(Host { given: given.clone(), db: db.clone() });
        let deps = EngineDeps {
            broker: Arc::new(Daemon(client)),
            cursor: Arc::new(Rules),
            deadlines: Arc::new(Timers(Handle::current())),
            host: host.clone(),
            observers: Arc::new(Watch { host: host.clone() }),
            input: host.clone(),
            transcripts: host.clone(),
            mcp: host.clone(),
            dispatch: host.clone(),
            holds: host.clone(),
            stops: host.clone(),
            hooks: host.clone(),
            agent_env: host.clone(),
            api_hold: host.clone(),
            credentials: host.clone(),
            settings: host.clone(),
            app_root: text(&given["appRoot"]).map(PathBuf::from).unwrap_or_default(),
            db: Some(host.db.clone()),
        };
        let config = ProviderConfig { workspace: text(&given["workspace"]), ..ProviderConfig::default() };
        let mut options = EngineOptions::new(config);
        options.use_ai_bridge = bridge;
        if let Some(ms) = given["watchdogMs"].as_u64().filter(|ms| *ms > 0) {
            options.timing.turn_watchdog_ms = ms;
        }
        if let Some(ms) = given["inactivityMs"].as_u64() {
            options.timing.inactivity_ms = ms;
        }
        if let Some(ms) = given["lifetimeMs"].as_u64() {
            options.timing.max_lifetime_ms = ms;
            options.timing.lifetime_rearm_ms = 100;
        }
        let provider = ClaudeCodeProvider::new(deps, options, Handle::current());
        provider.start();
        provider
    }
}

#[cfg(unix)]
#[tokio::main(flavor = "multi_thread")]
async fn main() {
    driver::run().await;
    // The stdin thread may still be blocked.
    std::process::exit(0);
}

#[cfg(not(unix))]
fn main() {}
