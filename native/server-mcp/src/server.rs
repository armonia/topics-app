//! The MCP server (`server/mcp/topics-mcp-server.ts`): JSON-RPC 2.0, one
//! message per line on stdio.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, watch};

use crate::api::BridgeArgs;
use crate::catalog::{self, catalog};
use crate::http::{self, Tool, ToolError};
use crate::js;
use crate::ports::Ports;

const PROTOCOL_VERSION: &str = "2024-11-05";

/// Receives the `notifications/progress` of a call in flight.
pub type Emit<'a> = dyn Fn(Value) + std::marker::Send + Sync + 'a;

/// "Still working" for one call. Silent when the client asked for none.
pub struct Progress<'a> {
    token: Option<Value>,
    emit: &'a Emit<'a>,
}

impl<'a> Progress<'a> {
    /// For a caller that asked for no notifications.
    pub fn silent(emit: &'a Emit<'a>) -> Self {
        Progress { token: None, emit }
    }

    pub fn beat(&self, leg: u64, message: &str) {
        if let Some(token) = &self.token {
            (self.emit)(json!({ "jsonrpc": "2.0", "method": "notifications/progress", "params": { "progressToken": token, "progress": leg, "message": message } }));
        }
    }
}

/// The clocks of the bridge, as Bun sets them. Tests shorten them.
#[derive(Debug, Clone)]
pub struct Timings {
    pub request: Duration,
    pub ask_leg: Duration,
    pub ask_grace: Duration,
    pub ask_backoff: Vec<Duration>,
    pub ask_max_legs: u64,
    pub permission_max_legs: u64,
    pub outbound_max_legs: u64,
    pub spawn_wait_leg: Duration,
    pub spawn_foreground: Duration,
    pub login_slice: Duration,
    pub login_cap: Duration,
    pub login_poll: Duration,
    pub cut_send_poll: Duration,
    pub cut_send_max_wait: Duration,
    pub cut_send_unreachable: Duration,
}

impl Default for Timings {
    fn default() -> Self {
        let ms = Duration::from_millis;
        let min = |m: u64| Duration::from_secs(m * 60);
        Timings {
            request: ms(45_000),
            ask_leg: ms(25_000),
            ask_grace: ms(90_000),
            ask_backoff: [500, 1000, 2000, 4000, 5000].map(ms).to_vec(),
            ask_max_legs: 100_000,
            permission_max_legs: 600,
            outbound_max_legs: 600,
            spawn_wait_leg: ms(25_000),
            spawn_foreground: min(10),
            login_slice: min(4),
            login_cap: min(30),
            login_poll: ms(5_000),
            cut_send_poll: ms(2_000),
            cut_send_max_wait: min(30),
            cut_send_unreachable: min(2),
        }
    }
}

/// One session's bridge to the server.
pub struct Bridge {
    pub args: BridgeArgs,
    pub ports: Arc<dyn Ports>,
    pub timings: Timings,
    /// `process.platform` of Node: `darwin`, `linux`, `win32`.
    pub platform: String,
    pub(crate) client: reqwest::Client,
    stop: watch::Sender<bool>,
}

pub fn node_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

impl Bridge {
    pub fn new(args: BridgeArgs, ports: Arc<dyn Ports>) -> Self {
        Bridge { args, ports, timings: Timings::default(), platform: node_platform().into(), client: http::client(), stop: watch::channel(false).0 }
    }

    /// The turn's Stop: waiting calls give up, stoppable requests are dropped.
    pub fn stop(&self) {
        self.stop.send_replace(true);
    }

    pub(crate) fn is_stopped(&self) -> bool {
        *self.stop.borrow()
    }

    pub(crate) async fn stopped(&self) {
        let mut seen = self.stop.subscribe();
        // The sender lives in `self`, so the wait can only end with a stop.
        let _ = seen.wait_for(|s| *s).await;
    }

    /// One request to the server. `None`: a notification, nothing to answer.
    pub async fn handle_message<'a>(&'a self, raw: &'a Value, emit: &'a Emit<'a>) -> Option<Value> {
        let id = raw.get("id").cloned().unwrap_or(Value::Null);
        let method = raw.get("method").and_then(Value::as_str);
        let Some(method) = method else {
            let why = "undefined is not an object (evaluating 'method.startsWith')";
            return Some(error(id, -32603, "Internal error", Some(why)));
        };
        if id.is_null() && method.starts_with("notifications/") {
            return None;
        }
        let params = raw.get("params").unwrap_or(&Value::Null);
        if method.starts_with("resources/") {
            match self.answer_resource(method, params).await {
                Ok(Some(Ok(result))) => return Some(json!({ "jsonrpc": "2.0", "id": id, "result": result })),
                Ok(Some(Err(refused))) => return Some(json!({ "jsonrpc": "2.0", "id": id, "error": refused })),
                Ok(None) => {}
                Err(e) => return Some(error(id, -32603, "Internal error", Some(&e.message))),
            }
        }
        let answer = |result: Value| Some(json!({ "jsonrpc": "2.0", "id": id.clone(), "result": result }));
        match method {
            "initialize" => answer(json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": { "tools": {}, "resources": {} },
                "serverInfo": { "name": "topics-app", "version": "1.0.0" },
            })),
            "tools/list" => answer(json!({ "tools": self.tools() })),
            "tools/call" => {
                let name = js::some(params, "name");
                let args = js::some(params, "arguments").cloned().unwrap_or_else(|| json!({}));
                let profile = self.args.profile.as_deref();
                let shown = js::text(js::field(params, "name"));
                if js::truthy(name) && !catalog::is_tool_allowed_for_profile(profile, &shown) {
                    return Some(error(id, -32601, &format!("Tool not available in this session profile: {shown}"), None));
                }
                let token = params.get("_meta").and_then(|m| m.get("progressToken")).filter(|t| t.is_string() || t.is_number()).cloned();
                let progress = Progress { token, emit };
                match self.call_tool_result(&shown, &args, &progress).await {
                    None => Some(error(id, -32601, &format!("Unknown tool: {shown}"), None)),
                    Some(Ok(result)) => answer(result),
                    Some(Err(e)) => answer(json!({ "isError": true, "content": [{ "type": "text", "text": e.message }] })),
                }
            }
            _ => Some(error(id, -32601, &format!("Method not found: {method}"), None)),
        }
    }

    /// `toolsForProfile` of this session.
    pub fn tools(&self) -> Vec<Value> {
        catalog::tools_for_profile(self.args.profile.as_deref(), &self.platform, || self.ports.agent_type_description())
    }

    /// The `result` of `tools/call`. `None`: no tool has that name.
    pub async fn call_tool_result(&self, name: &str, args: &Value, progress: &Progress<'_>) -> Option<Tool<Value>> {
        // Over MCP `show_view` also carries the drawn view, in `_meta`.
        if name == "show_view" {
            return Some(self.show_view_result(args).await);
        }
        Some(self.call_tool(name, args, progress).await?.map(|text| json!({ "content": [{ "type": "text", "text": text }] })))
    }

    /// `TOOL_HANDLERS[name]`: the text a tool answers with.
    pub async fn call_tool(&self, name: &str, args: &Value, progress: &Progress<'_>) -> Option<Tool> {
        if let Some((endpoint, _)) = catalog().bridged.iter().find(|(_, tool)| tool.as_str() == name) {
            return Some(self.browser_bridge(args, endpoint).await);
        }
        Some(match name {
            "open_browser_pane" => self.open_browser_pane_text(args).await,
            "request_login" => self.request_login(args).await,
            "close_browser_pane" => self.close_browser_pane(args).await,
            "browser_list_tabs" => self.list_browser_tabs().await,
            "browser_focus_tab" => self.focus_browser_tab(args).await,
            "import_chrome" => self.import_chrome(args).await,
            "run_script" => self.run_script(args).await,
            "run_command" => self.run_command(args).await,
            "create_scheduled_job" => self.create_scheduled_job(args).await,
            "list_scheduled_jobs" => self.list_scheduled_jobs(args).await,
            "run_scheduled_job" => self.run_scheduled_job(args).await,
            "pause_scheduled_job" => self.pause_scheduled_job(args).await,
            "delete_scheduled_job" => self.delete_scheduled_job(args).await,
            "list_processes" => self.list_processes().await,
            "read_process_output" => self.read_process_output(args).await,
            "wait_for_process" => self.wait_for_process(args).await,
            "stop_process" => self.stop_process(args).await,
            "list_tasks" => self.list_tasks(args).await,
            "create_task" => self.create_task(args).await,
            "get_task" => self.get_task(args).await,
            "list_global_tasks" => self.list_global_tasks(args).await,
            "get_global_task" => self.get_global_task(args).await,
            "create_global_task" => self.create_global_task(args).await,
            "update_global_task" => self.update_global_task(args).await,
            "comment_global_task" => self.comment_global_task(args).await,
            "get_goal" => self.get_goal().await,
            "close_goal" => self.close_goal(args).await,
            "set_goal" => self.set_goal(args).await,
            "update_goal_steps" => self.update_goal_steps(args).await,
            "ask_open_question" => self.ask_open_question(args).await,
            "withdraw_open_question" => self.withdraw_open_question(args).await,
            "declare_close_state" => self.declare_close_state(args).await,
            "update_task" => self.update_task(args, None).await,
            "comment_task" => self.comment_task(args).await,
            "review_task" => self.review_task(args).await,
            "big_card" => self.big_card(args).await,
            "hand_card_to_person" => self.hand_card_to_person(args).await,
            "label_task" => self.label_task(args).await,
            "send_mail" => self.send_mail(args, progress).await,
            "google_call" => self.google_call(args, progress).await,
            "ask_user_question" => self.ask_user_question(args, progress).await,
            "approval_prompt" => self.approval_prompt(args, progress).await,
            "wait_for_condition" => self.wait_for_condition(args).await,
            "wait_for_mail" => self.wait_for_mail(args).await,
            "wait_for_pr" => self.wait_for_pr(args).await,
            "wait_for_local" => self.wait_for_local(args).await,
            "cancel_local_wait" => self.cancel_local_wait(args).await,
            "cancel_mail_wait" => self.cancel_mail_wait(args).await,
            "cancel_pr_wait" => self.cancel_pr_wait(args).await,
            "read_mail" => self.read_mail(args).await,
            "search_mail" => self.search_mail(args).await,
            "move_session_to_project" => self.move_to_project(args).await,
            "move_chat" => self.move_chat(args).await,
            "spawn_agent" => self.spawn_agent(args, progress).await,
            "send_to_agent" => self.send_to_agent(args).await,
            "read_agent" => self.read_agent(args).await,
            "list_agents" => self.list_agents().await,
            "stop_agent" => self.stop_agent(args).await,
            "switch_topic" => self.switch_topic(args).await,
            "new_topic" => self.new_topic(args).await,
            "send_chat_message" => self.send_chat_message(args).await,
            "read_chat_messages" => self.read_chat_messages(args).await,
            "create_project" => self.create_project(args).await,
            "open_project" => self.open_project(args).await,
            "resolve_tab" => self.resolve_tab(args).await,
            "show_view" => self.show_view_text(args).await,
            "phone_test" => self.phone_test(args).await,
            "disk_usage" => self.disk_usage().await,
            _ => return None,
        })
    }

    /// The stdio loop: requests run side by side, the end of input ends it.
    pub async fn serve(self: Arc<Self>, input: impl AsyncRead + Unpin, mut output: impl AsyncWrite + Unpin + std::marker::Send + 'static) {
        let (out, mut lines) = mpsc::unbounded_channel::<Value>();
        let writer = tokio::spawn(async move {
            while let Some(message) = lines.recv().await {
                let line = js::stringify(&message) + "\n";
                if output.write_all(line.as_bytes()).await.is_err() || output.flush().await.is_err() {
                    break;
                }
            }
        });
        let mut running = tokio::task::JoinSet::new();
        let mut input = BufReader::new(input);
        let mut buffer = Vec::new();
        loop {
            buffer.clear();
            match input.read_until(b'\n', &mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let line = String::from_utf8_lossy(&buffer);
            let line = js::trim(&line);
            if line.is_empty() {
                continue;
            }
            let request: Value = match serde_json::from_str(line) {
                Ok(v) => v,
                Err(e) => {
                    let _ = out.send(error(Value::Null, -32700, "Parse error", Some(&e.to_string())));
                    continue;
                }
            };
            let (bridge, out) = (self.clone(), out.clone());
            while running.try_join_next().is_some() {}
            running.spawn(async move {
                let notify = out.clone();
                let emit = move |v: Value| {
                    let _ = notify.send(v);
                };
                if let Some(answer) = bridge.handle_message(&request, &emit).await {
                    let _ = out.send(answer);
                }
            });
        }
        // As Bun: calls still running are abandoned.
        drop(running);
        drop(out);
        let _ = writer.await;
    }
}

fn error(id: Value, code: i64, message: &str, data: Option<&str>) -> Value {
    let mut body = json!({ "code": code, "message": message });
    if let Some(data) = data {
        body["data"] = json!(data);
    }
    json!({ "jsonrpc": "2.0", "id": id, "error": body })
}

/// `--base-url=… --session-key=…` and the optional ones.
pub fn parse_args(argv: &[String]) -> Result<BridgeArgs, String> {
    let mut map = std::collections::HashMap::new();
    for a in argv {
        if let Some((key, value)) = a.strip_prefix("--").and_then(|r| r.split_once('=')) {
            if !key.is_empty() && !value.is_empty() && !value.contains('\n') {
                map.insert(key, value);
            }
        }
    }
    let need = |k: &str| map.get(k).map(|v| v.to_string()).ok_or_else(|| format!("topics-mcp-server: --{k} is required"));
    let base_url = need("base-url")?;
    Ok(BridgeArgs {
        base_url: base_url.strip_suffix('/').unwrap_or(&base_url).to_string(),
        session_key: need("session-key")?,
        topics_home: map.get("topics-home").map(Into::into),
        profile: map.get("profile").map(|v| v.to_string()),
        call_id: None,
    })
}

/// The bridge process (`runTopicsMcpServer`): stdin to stdout until it closes.
pub async fn run_stdio(argv: &[String], ports: Arc<dyn Ports>) -> Result<(), String> {
    let mut args = parse_args(argv)?;
    args.topics_home.get_or_insert_with(topics_server_core::dirs::topics_home);
    Arc::new(Bridge::new(args, ports)).serve(tokio::io::stdin(), tokio::io::stdout()).await;
    Ok(())
}

pub(crate) fn fail<T>(message: impl Into<String>) -> Tool<T> {
    Err(ToolError::from(message.into()))
}
