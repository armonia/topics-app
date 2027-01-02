//! The ports the translated files ask for: the bridge connection, the handler of
//! its frames and `createSession`.

use std::future::Future;
use std::pin::Pin;
use std::sync::{OnceLock, Weak};
use std::time::Instant;

use serde_json::{json, Value};
use topics_server_agents_around::ports::{BridgeCommand, BridgeHost, WatchdogStep};
use topics_server_agents_around::terminals::pty_bridge_platform as platform;
use topics_server_chat::external::claude_transcript_path::claude_transcript_path;
use topics_server_chat::external::claude_transcript_title::TitleScanner;
use topics_server_chat::external::opencode_session;
use topics_server_chat::external::transcript_keeper::restore_swept_transcript;
use topics_server_chat_api::ports::{BridgeMessagePorts, SessionCreatePorts, TerminalSession as ChatSession, TerminalState as RosterPort};
use topics_server_chat_around::claude_pane_args::{claude_pane_args, PaneArgs};
use topics_server_chat_around::pty_activity as activity;
use topics_server_chat_around::terminal_guards::settle_exited_session_row;
use topics_server_chat_around::ports::TerminalSessionRows;
use topics_server_chat_around::ports::Warn;
use topics_server_claude_code::turn::session::{cleanup_mcp_config_for_session, write_mcp_config_for_session, McpConfigOptions};
use topics_server_core::rusqlite::params_from_iter;
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::{dirs, js};
use topics_server_fleet::api::processes::identify_bridge_process;
use topics_server_fleet::wiring::Processes;
use topics_server_shared::server::{child_env, low_priority, subagent_store};
use topics_server_shared::utils::path_env;
use topics_server_system_around::processes::bridge as system;

use super::{codex, host, lock, EndedTerminal, Out, Terminals, TerminalSession};

pub(super) fn to_chat(s: &TerminalSession) -> ChatSession {
    ChatSession {
        id: s.id.clone(),
        name: s.name.clone(),
        name_source: s.name_source.clone(),
        created_at: s.created_at.clone(),
        cwd: s.cwd.clone(),
        command: s.command.clone(),
        cols: s.cols.into(),
        rows: s.rows.into(),
        topic_id: s.topic_id.clone(),
        kind: s.kind.clone(),
        skip_permissions: s.skip_permissions,
        claude_session_id: s.claude_session_id.clone(),
        pty_pid: s.pty_pid.and_then(|p| u32::try_from(p).ok()),
        parent_session_key: s.parent_session_key.clone(),
    }
}

fn side(value: u32) -> u16 {
    u16::try_from(value).unwrap_or(u16::MAX)
}

fn ended(s: &ChatSession, spawn_prompt_snippet: Option<String>) -> EndedTerminal {
    EndedTerminal {
        id: s.id.clone(),
        name: s.name.clone(),
        cwd: s.cwd.clone(),
        created_at: s.created_at.clone(),
        claude_session_id: s.claude_session_id.clone(),
        parent_session_key: s.parent_session_key.clone(),
        spawn_prompt_snippet,
    }
}

/// `new Date(text).getTime()` for the ISO times this server writes and SQLite's own.
pub(super) fn date_ms(text: &str) -> Option<i64> {
    let ms = topics_server_shared::services::daemon_state::date_parse(text);
    ms.is_finite().then_some(ms as i64)
}

fn sql(value: &Value) -> Sql {
    match value {
        Value::Null => Sql::Null,
        Value::Bool(b) => Sql::Integer(i64::from(*b)),
        Value::Number(n) => n.as_i64().map(Sql::Integer).unwrap_or_else(|| Sql::Real(n.as_f64().unwrap_or(0.0))),
        Value::String(s) => Sql::Text(s.clone()),
        other => Sql::Text(other.to_string()),
    }
}

struct Log;

impl Warn for Log {
    fn warn(&self, _: &str, message: &str) {
        eprintln!("{message}");
    }
}

struct Rows<'a>(&'a Terminals);

impl TerminalSessionRows for Rows<'_> {
    fn park(&self, id: &str, exit_code: Option<i64>) -> Result<(), String> {
        self.0.execute("UPDATE terminal_sessions SET status = 'dormant', exit_code = ? WHERE id = ?", vec![exit_code.map_or(Sql::Null, Sql::Integer), Sql::Text(id.into())])
    }
    fn delete(&self, id: &str) -> Result<(), String> {
        self.0.execute("DELETE FROM terminal_sessions WHERE id = ?", vec![Sql::Text(id.into())])
    }
}

impl Terminals {
    pub(super) fn execute(&self, statement: &'static str, values: Vec<Sql>) -> Result<(), String> {
        self.ctx.db.write_blocking_public(statement, values)
    }
}

/// `Db::write` is async; the callbacks of the bridge are not.
trait BlockingWrite {
    fn write_blocking_public(&self, statement: &'static str, values: Vec<Sql>) -> Result<(), String>;
}

impl BlockingWrite for topics_server_core::Db {
    fn write_blocking_public(&self, statement: &'static str, values: Vec<Sql>) -> Result<(), String> {
        let db = self.clone();
        let write = async move { db.write(move |c| c.execute(statement, params_from_iter(values)).map(|_| ())).await.map_err(|e| e.to_string()) };
        let runtime = tokio::runtime::Handle::try_current().map_err(|e| e.to_string())?;
        // A statement of one row: the worker hands its other tasks over meanwhile.
        tokio::task::block_in_place(|| runtime.block_on(write))
    }
}

/// Who holds the socket of the bridge, which one it is and since when: it
/// outlives the server, so its age is not the server's. Asked off the async threads
/// of a runtime with more than one: a runtime of one would never answer.
fn bridge_holder(lsof: &str, socket: &str) -> Option<(i64, String, String)> {
    let runtime = tokio::runtime::Handle::try_current().ok()?;
    let found = runtime.block_on(identify_bridge_process(&Processes, lsof, socket, std::process::id(), None, cfg!(windows)))?;
    Some((i64::from(found.pid), found.implementation.to_string(), found.started_at))
}

/// What the bridge client asks of the rest of the server.
pub(super) struct BridgeSide {
    terminals: Weak<Terminals>,
    started: Instant,
    socket: OnceLock<String>,
}

impl BridgeSide {
    pub(super) fn new(terminals: Weak<Terminals>) -> Self {
        Self { terminals, started: Instant::now(), socket: OnceLock::new() }
    }

    /// Milliseconds on the watchdog's own clock; 0 is "never".
    fn at(&self, instant: Instant) -> i64 {
        instant.saturating_duration_since(self.started).as_millis() as i64 + 1
    }
}

impl BridgeHost for BridgeSide {
    fn register_fleet_socket(&self, _kind: &str, socket: &str) {
        let _ = self.socket.set(socket.to_string());
    }

    fn resolve_bridge_command(&self) -> BridgeCommand {
        let fallback = || {
            let script = self.terminals.upgrade().map(|t| t.root.join("runtime/bridges/pty-bridge.mjs").to_string_lossy().into_owned()).unwrap_or_default();
            BridgeCommand { cmd: "node".into(), args: vec![script.clone()], reason: "disabled".into(), path: Some(script) }
        };
        let Some(terminals) = self.terminals.upgrade() else { return fallback() };
        let root = terminals.root.clone();
        let chosen = terminals.ctx.db.read_blocking(move |c| Ok(system::resolve_pty_bridge_command(&root, c, None)));
        match chosen {
            Ok(chosen) => {
                let reason = serde_json::to_value(chosen.reason).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default();
                BridgeCommand { cmd: chosen.cmd, args: chosen.args, reason, path: chosen.path }
            }
            Err(error) => {
                eprintln!("[Terminal] bridge selection failed: {error}");
                fallback()
            }
        }
    }

    /// No gateway token, augmented `PATH`.
    fn bridge_env(&self) -> Vec<(String, String)> {
        let mut env: topics_server_shared::api::Env = std::env::vars_os()
            .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
            .collect();
        env = child_env::without_gateway_token(&env);
        let current = env.get("PATH").cloned().unwrap_or_default();
        env.insert("PATH".into(), path_env::augment_path(&current));
        env.into_iter().collect()
    }

    fn identify_bridge(&self, socket: &str) -> Option<(i64, String, String)> {
        bridge_holder(if cfg!(target_os = "macos") { "/usr/sbin/lsof" } else { "lsof" }, socket)
    }

    fn on_bridge_message(&self, frame: Value) {
        if let Some(terminals) = self.terminals.upgrade() {
            terminals.messages.handle(&*terminals, &frame);
        }
    }

    fn reconcile(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async move {
            if let Some(terminals) = self.terminals.upgrade() {
                terminals.reconcile().await;
            }
        })
    }

    fn broadcast_sessions(&self) {
        if let Some(terminals) = self.terminals.upgrade() {
            terminals.broadcast_roster();
        }
    }

    fn watchdog_step(&self, now: Instant, last_pong: Instant, last_byte: Instant, armed_at: Option<Instant>) -> WatchdogStep {
        let armed = armed_at.map_or(0, |a| self.at(a));
        match system::bridge_watchdog_step(self.at(now), self.at(last_pong), self.at(last_byte), armed, system::BRIDGE_MUTE_MS, system::BRIDGE_ESCALATE_MS) {
            system::WatchdogAction::Ok => WatchdogStep::Ok,
            system::WatchdogAction::SoftReset => WatchdogStep::SoftReset,
            system::WatchdogAction::Sigterm => WatchdogStep::Sigterm,
        }
    }

    fn log_bridge_recycle_kills(&self, reason: &str) {
        let Some(terminals) = self.terminals.upgrade() else { return };
        for session in terminals.session_list() {
            println!("{}", topics_server_fleet::processes::misc::format_terminal_kill_log(&session.id, "bridge-recycle", "recycleBridge", Some(reason)));
        }
    }
}

impl RosterPort for Terminals {
    fn session(&self, id: &str) -> Option<ChatSession> {
        Terminals::session(self, id).as_ref().map(to_chat)
    }

    fn sessions(&self) -> Vec<ChatSession> {
        self.session_list().iter().map(to_chat).collect()
    }

    fn put_session(&self, s: ChatSession) {
        let mut inner = lock(&self.inner);
        let spawn_prompt_snippet = inner.state.sessions.get(&s.id).and_then(|old| old.spawn_prompt_snippet.clone());
        inner.state.session_sockets.entry(s.id.clone()).or_default();
        inner.state.sessions.insert(
            s.id.clone(),
            TerminalSession {
                id: s.id,
                name: s.name,
                name_source: s.name_source,
                created_at: s.created_at,
                cwd: s.cwd,
                command: s.command,
                cols: side(s.cols),
                rows: side(s.rows),
                topic_id: s.topic_id,
                kind: s.kind,
                skip_permissions: s.skip_permissions,
                claude_session_id: s.claude_session_id,
                pty_pid: s.pty_pid.map(i64::from),
                parent_session_key: s.parent_session_key,
                spawn_prompt_snippet,
            },
        );
    }

    fn broadcast_terminal_sessions(&self) {
        self.broadcast_roster();
    }
}

impl BridgeMessagePorts for Terminals {
    fn now_ms(&self) -> i64 {
        js::now_ms()
    }
    fn date_ms(&self, text: &str) -> Option<i64> {
        date_ms(text)
    }
    fn settle_pending_create(&self, id: &Value, pid: &Value) {
        self.acks.settle(id.as_str().unwrap_or(""), pid.as_i64().unwrap_or(0));
    }
    fn has_pending_create(&self, id: &str) -> bool {
        self.acks.has(id)
    }
    fn fail_pending_create(&self, id: &str, error: &str) {
        self.acks.fail(id, error);
    }
    fn fail_all_pending_creates(&self, error: &str) {
        self.acks.fail_all(error);
    }
    fn recycle_bridge(&self, reason: &str) {
        self.bridge.recycle(reason);
    }

    fn last_visible_sig(&self, id: &str) -> Value {
        lock(&self.inner).marks.last_visible_sig.get(id).map_or(Value::Null, |s| s.clone().into())
    }
    fn set_last_visible_sig(&self, id: &str, sig: Value) {
        if let Value::String(sig) = sig {
            lock(&self.inner).marks.last_visible_sig.insert(id.into(), sig);
        }
    }
    fn classify_frame(&self, previous: &Value, data: &Value) -> (bool, Value) {
        let found = activity::classify_frame(previous.as_str(), data.as_str().unwrap_or(""));
        (found.cosmetic, found.sig.into())
    }
    fn last_input_at(&self, id: &str) -> Option<i64> {
        lock(&self.inner).marks.last_input_at.get(id).copied()
    }
    fn last_resize_at(&self, id: &str) -> Option<i64> {
        lock(&self.inner).marks.last_resize_at.get(id).copied()
    }
    fn is_input_echo(&self, since_ms: Option<i64>) -> bool {
        activity::is_input_echo(since_ms.map(|m| m as f64), activity::INPUT_ECHO_WINDOW_MS)
    }
    fn is_resize_repaint(&self, since_ms: Option<i64>) -> bool {
        activity::is_resize_repaint(since_ms.map(|m| m as f64), activity::RESIZE_REPAINT_WINDOW_MS)
    }
    fn take_baseline_frame(&self, id: &str) -> bool {
        lock(&self.inner).marks.awaiting_baseline.remove(id)
    }
    fn counts_as_activity(&self, baseline: bool, cosmetic: bool, input_echo: bool, resize_echo: bool) -> bool {
        activity::counts_as_activity(activity::ActivitySignals { baseline, cosmetic, input_echo, resize_echo })
    }
    fn mark_terminal_activity(&self, id: &str) {
        self.mark_activity(id);
    }
    fn clear_terminal_activity(&self, id: &str) {
        self.clear_activity(id);
    }

    fn note_pty_activity(&self, claude_session_id: &str) {
        self.neighbours.note_pty_activity(claude_session_id);
    }
    fn note_dormant(&self, claude_session_id: &str) {
        self.neighbours.note_dormant(claude_session_id);
    }
    fn note_pty_crash(&self, claude_session_id: &str, exit_code: Value) {
        self.neighbours.note_pty_crash(claude_session_id, exit_code.as_i64().and_then(|c| i32::try_from(c).ok()).unwrap_or(1));
    }
    fn drop_tracker_session(&self, claude_session_id: &str) {
        self.neighbours.drop_session(claude_session_id);
    }

    fn sockets(&self, id: &str) -> Option<Vec<u64>> {
        lock(&self.inner).state.session_sockets.get(id).map(|set| set.iter().copied().collect())
    }
    /// The socket of this server negotiates no compression.
    fn socket_may_compress(&self, _socket: u64) -> bool {
        false
    }
    fn should_compress_frame(&self, _bytes: usize, _remote: bool) -> bool {
        false
    }
    fn send_to_socket(&self, socket: u64, data: &Value, _compress: bool) -> bool {
        let inner = lock(&self.inner);
        let text = data.as_str().unwrap_or("").to_string();
        inner.sockets.get(&socket).is_some_and(|s| s.tx.send(Out::Text(text)).is_ok())
    }
    fn drop_socket(&self, id: &str, socket: u64) {
        if let Some(set) = lock(&self.inner).state.session_sockets.get_mut(id) {
            set.remove(&socket);
        }
    }
    fn close_socket(&self, socket: u64, code: u16, reason: &str) {
        if let Some(s) = lock(&self.inner).sockets.get(&socket) {
            let _ = s.tx.send(Out::Close(code, reason.to_string()));
        }
    }
    fn drop_sockets(&self, id: &str) {
        lock(&self.inner).state.session_sockets.shift_remove(id);
    }
    fn dormant_close_code(&self) -> u16 {
        super::socket::CLOSE_DORMANT
    }
    fn encode_exit_reason(&self, verdict: &str, exit_code: &Value) -> String {
        topics_server_chat::checks::shared_terminal_messages::encode_exit_reason(verdict, exit_code.as_f64())
    }

    fn take_orphaned_for_test(&self, id: &str) -> bool {
        lock(&self.inner).orphaned.remove(id)
    }
    fn delete_session(&self, id: &str) {
        let mut inner = lock(&self.inner);
        if let Some(snippet) = inner.state.sessions.shift_remove(id).and_then(|s| s.spawn_prompt_snippet) {
            inner.departed.insert(id.into(), snippet);
        }
    }
    fn cleanup_mcp_config(&self, id: &str) {
        cleanup_mcp_config_for_session(id);
    }
    fn is_reloading(&self, id: &str) -> bool {
        lock(&self.inner).state.reloading.contains(id)
    }
    fn take_parked_by_server(&self, id: &str) -> bool {
        lock(&self.inner).state.parked_by_server.remove(id)
    }
    fn recorded_exit_code(&self, exit_code: &Value, parked: bool) -> Value {
        match topics_server_fleet::processes::misc::recorded_exit_code(exit_code, parked) {
            Some(code) => exit_code.as_i64().map(Value::from).unwrap_or_else(|| json!(code)),
            None => Value::Null,
        }
    }
    fn settle_exited_session_row(&self, id: &str, resumable: bool, exit_code: &Value) {
        settle_exited_session_row(&Rows(self), id, resumable, exit_code.as_i64(), &Log);
    }
    fn cascade_kill_children(&self, id: &str, _reason: &str) {
        self.kill_children(id, "parent-exit");
    }
    /// Called for every pane whose process ended: the exit listeners hang here.
    fn report_child_end(&self, session: &ChatSession, exit_code: Option<f64>, how: &str) {
        let code = exit_code.map(|c| c as i64);
        // The row is gone from the map by now: `delete_session` kept what it held.
        let snippet = lock(&self.inner).departed.remove(&session.id);
        self.neighbours.report_child_end(ended(session, snippet), code, how);
        if how != "reloaded" {
            let gone = TerminalSession {
                id: session.id.clone(),
                name: session.name.clone(),
                cwd: session.cwd.clone(),
                kind: session.kind.clone(),
                created_at: session.created_at.clone(),
                topic_id: session.topic_id.clone(),
                parent_session_key: session.parent_session_key.clone(),
                claude_session_id: session.claude_session_id.clone(),
                pty_pid: session.pty_pid.map(i64::from),
                ..Default::default()
            };
            self.exited(&gone, code);
        }
    }
    fn terminal_exited(&self, id: &str, ok: bool) {
        self.neighbours.attention_exited(id, ok);
    }

    fn handle_list_response(&self, sessions: Value) {
        if let Some(waiter) = lock(&self.list_waiter).take() {
            let _ = waiter.send(sessions);
        }
    }
    fn resolve_buffer_request(&self, id: &str, data: Vec<u8>) {
        self.bridge.buffers.deliver(id, Some(data));
    }
    fn note_bridge_pong(&self) {
        self.bridge.note_pong();
    }
    fn set_bridge_implementation(&self, implementation: &str) {
        self.bridge.set_implementation(implementation);
    }
    fn disarm_bridge_recycle(&self) {
        self.bridge.disarm_recycle();
    }
    fn bridge_outside_gui_session(&self, session: &Value) -> bool {
        platform::bridge_outside_gui_session(session.as_str(), || platform::gui_session_name(host::platform(), platform::launchctl_manager_name))
    }
}

impl SessionCreatePorts for Terminals {
    fn now_ms(&self) -> i64 {
        js::now_ms()
    }
    fn new_uuid(&self) -> String {
        super::uuid()
    }
    fn is_windows(&self) -> bool {
        cfg!(windows)
    }
    fn env_var(&self, name: &str) -> Option<String> {
        std::env::var(name).ok()
    }
    fn home_dir(&self) -> String {
        host::home_text()
    }
    fn real_home(&self) -> String {
        path_env::real_home().to_string()
    }
    fn augment_path(&self) -> String {
        path_env::augment_path(&std::env::var("PATH").unwrap_or_default())
    }
    fn which(&self, name: &str) -> bool {
        host::on_path(name).is_some()
    }

    fn get_subagent(&self, id: &str) -> Option<Value> {
        let id = id.to_string();
        let row = self.ctx.db.read_blocking(move |c| Ok(subagent_store::get_subagent(c, &id))).ok().flatten()?;
        serde_json::to_value(row).ok()
    }
    fn set_subagent_state(&self, id: &str, state: &str) {
        // The same statement as `setSubagentState`; its waiters belong to another crate.
        let now = js::iso_time(js::now_ms());
        let written = if state == "running" {
            self.execute("UPDATE subagents SET state = ?, ended_at = NULL WHERE id = ?", vec![Sql::Text(state.into()), Sql::Text(id.into())])
        } else {
            self.execute("UPDATE subagents SET state = ?, ended_at = ? WHERE id = ?", vec![Sql::Text(state.into()), Sql::Text(now), Sql::Text(id.into())])
        };
        if let Err(error) = written {
            eprintln!("[Terminal] state of sub-agent {id} not written: {error}");
        }
    }
    fn resolve_claude_bin(&self) -> Option<String> {
        self.bins.claude(&self.ctx.db)
    }
    fn resolve_codex_bin(&self) -> Option<String> {
        self.bins.codex(&self.ctx.db)
    }
    fn resolve_kimi_bin(&self) -> Option<String> {
        self.bins.kimi(&self.ctx.db)
    }
    fn resolve_muse_bin(&self) -> Option<String> {
        self.bins.muse(&self.ctx.db)
    }
    fn restore_swept_transcript(&self, cwd: &str, claude_session_id: &str, label: &str) {
        let (cwd, id, label) = (cwd.to_string(), claude_session_id.to_string(), label.to_string());
        let _ = self.ctx.db.read_blocking(move |c| Ok(restore_swept_transcript(&dirs::home(), Some(c), Some(&cwd), Some(&id), &label)));
    }
    fn write_mcp_config(&self, id: &str) -> Result<Option<Value>, String> {
        let pane = host::Pane { db: &self.ctx.db, root: &self.root };
        match write_mcp_config_for_session(id, McpConfigOptions::default(), &pane, &self.root) {
            Ok(config) => Ok(Some(json!({ "path": config.path, "strict": config.strict }))),
            Err(error) => {
                eprintln!("[Terminal] MCP config write failed for {id}: {error}");
                Err(error)
            }
        }
    }
    fn pane_effort(&self, topic_id: Option<&str>) -> Value {
        json!(host::Pane { db: &self.ctx.db, root: &self.root }.effort(topic_id))
    }
    fn claude_pane_args(&self, input: Value) -> Vec<String> {
        let text = |key: &str| input[key].as_str().map(str::to_string);
        let args = PaneArgs {
            resume: text("resume"),
            session_id: text("sessionId"),
            skip_permissions: input["skipPermissions"] == true,
            launch: Some(input["launch"].clone()).filter(|l| !l.is_null()),
            effort: text("effort"),
            mcp: input["mcp"]["path"].as_str().map(|p| (p.to_string(), input["mcp"]["strict"] == true)),
        };
        claude_pane_args(&args, &host::Pane { db: &self.ctx.db, root: &self.root })
    }
    fn codex_rollout_exists(&self, id: &str) -> bool {
        SessionCreatePorts::codex_rollout_path(self, id).is_some()
    }
    fn codex_rollout_path(&self, id: &str) -> Option<String> {
        let root = codex::sessions_root(host::var("CODEX_HOME").as_deref(), &dirs::home());
        codex::rollout_path(&root, id).map(|p| p.to_string_lossy().into_owned())
    }
    fn codex_reasoning_effort(&self) -> Option<String> {
        host::Pane { db: &self.ctx.db, root: &self.root }.codex_effort()
    }
    fn discover_codex_session_id(&self, cwd: &str, since_ms: i64) -> Option<String> {
        codex::discover(&codex::sessions_root(host::var("CODEX_HOME").as_deref(), &dirs::home()), cwd, since_ms)
    }

    fn create_pty(&self, message: Value) -> impl Future<Output = Result<Option<u32>, String>> + Send {
        let id = message["id"].as_str().unwrap_or("").to_string();
        // Registered before the frame leaves: the ack may be back at once.
        let ack = self.acks.wait(&id, 5000);
        let sent = self.send_to_bridge(message);
        if sent.is_err() {
            self.acks.cancel(&id);
        }
        async move {
            sent?;
            let pid = ack.await?;
            Ok(u32::try_from(pid).ok())
        }
    }
    fn is_agent_workspace(&self, cwd: &str, parent_session_key: Option<&str>, home: &str) -> bool {
        low_priority::is_agent_workspace(cwd, parent_session_key, home)
    }
    fn lower_priority(&self, pid: u32) {
        low_priority::lower_priority(pid.into(), low_priority::platform(), low_priority::knobs());
    }
    fn persist_session(&self, row: Value) -> Result<(), String> {
        let values: Vec<Sql> = row.as_array().map(|r| r.iter().map(sql).collect()).unwrap_or_default();
        self.execute(
            "INSERT OR REPLACE INTO terminal_sessions (id, name, name_source, cwd, command, type, topic_id, cols, rows, skip_permissions, created_at, claude_session_id, parent_session_key)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            values,
        )
    }
    fn persist_resume_pointer(&self, id: &str, claude_session_id: &str) -> Result<(), String> {
        self.execute("UPDATE terminal_sessions SET claude_session_id = ? WHERE id = ?", vec![Sql::Text(claude_session_id.into()), Sql::Text(id.into())])
    }
    fn persist_auto_name(&self, id: &str, name: &str) -> Result<(), String> {
        self.execute("UPDATE terminal_sessions SET name = ?, name_source = 'auto' WHERE id = ?", vec![Sql::Text(name.into()), Sql::Text(id.into())])
    }
    fn register_terminal_session(&self, claude_session_id: &str, cwd: &str) {
        self.neighbours.register_session(claude_session_id, cwd);
    }

    fn claude_transcript_path(&self, cwd: &str, claude_session_id: &str) -> String {
        claude_transcript_path(&dirs::home(), cwd, claude_session_id).to_string_lossy().into_owned()
    }
    fn claude_session_title(&self, path: &str) -> Option<String> {
        static TITLES: OnceLock<TitleScanner> = OnceLock::new();
        TITLES.get_or_init(TitleScanner::default).title(std::path::Path::new(path))
    }
    fn codex_session_title(&self, path: &str) -> Option<String> {
        codex::session_title(std::path::Path::new(path))
    }
    fn discover_opencode_session_id(&self, cwd: &str, since_ms: i64) -> Option<String> {
        let db = opencode_session::opencode_db_path(host::var("XDG_DATA_HOME").as_deref(), &dirs::home());
        opencode_session::discover_opencode_session_id(&db, cwd, since_ms as f64, None)
    }
    fn opencode_session_title(&self, opencode_session_id: &str) -> Option<String> {
        let db = opencode_session::opencode_db_path(host::var("XDG_DATA_HOME").as_deref(), &dirs::home());
        opencode_session::derive_opencode_session_title(&db, opencode_session_id)
    }
    fn date_ms(&self, text: &str) -> Option<i64> {
        date_ms(text)
    }
}


#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    /// @covers TERM-BRIDGE-AGE-01
    #[tokio::test(flavor = "multi_thread")]
    async fn the_bridge_says_its_process_and_since_when() {
        let mut bridge = std::process::Command::new("sleep").arg("30").spawn().unwrap();
        let lsof = std::env::temp_dir().join(format!("bridge-holder-{}", std::process::id()));
        std::fs::write(&lsof, format!("#!/bin/sh\necho {}\n", bridge.id())).unwrap();
        std::fs::set_permissions(&lsof, std::fs::Permissions::from_mode(0o755)).unwrap();
        // As the bridge client asks: off the async threads, which drive the programs started.
        let program = lsof.to_string_lossy().into_owned();
        let found = tokio::task::spawn_blocking(move || bridge_holder(&program, "/tmp/any.sock")).await.unwrap();
        let _ = (bridge.kill(), bridge.wait(), std::fs::remove_file(&lsof));
        let (pid, implementation, since) = found.expect("the holder of the socket");
        assert_eq!((pid, implementation.as_str()), (i64::from(bridge.id()), "unknown"));
        let age = js::now_ms() - date_ms(&since).unwrap();
        assert!((0..60_000).contains(&age), "{since}");
    }
}
