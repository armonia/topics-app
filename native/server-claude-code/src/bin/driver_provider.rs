//! Drives the `provider` area from a test: one JSON request per line on stdin,
//! one JSON answer per line on stdout. A port asks its question as a
//! `{"port":..}` line and reads the answer as the next line, so Bun's own code
//! stands behind every port. The HTTP transport is plain HTTP/1.1.

use std::collections::BTreeMap;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use topics_server_claude_code::api::{Error, Sink, StreamEvent, StreamSink, Task};
use topics_server_claude_code::ports::provider::*;
use topics_server_claude_code::provider::claude_api::{self, ChatMessage, ClaudeApiProvider, CompletionOptions};
use topics_server_claude_code::provider::*;
use topics_server_core::Db;

fn read_line() -> Option<Value> {
    let mut line = String::new();
    if std::io::stdin().lock().read_line(&mut line).ok()? == 0 {
        return None;
    }
    serde_json::from_str(&line).ok()
}

fn say(value: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

/// Asks the test, which runs Bun's function.
fn ask(port: &str, args: Value) -> Value {
    static ONE: Mutex<()> = Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|p| p.into_inner());
    say(&json!({ "port": port, "args": args }));
    read_line().map(|v| v["value"].clone()).unwrap_or_default()
}

fn text(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_owned()
}

struct Bun {
    /// What `claude.ts` reads from the environment, handed over per request.
    base: Option<String>,
}

impl ClaudeHooks for Bun {
    fn topics_hooks(&self, path: &str) -> Value {
        ask("topicsHooks", json!([path]))
    }
    fn worktree_hooks(&self, path: &str) -> Value {
        ask("worktreeHooks", json!([path]))
    }
    fn live_checkout_guard_hooks(&self) -> Value {
        ask("liveGuard", json!([]))
    }
}

impl AgentEnv for Bun {
    fn agent_base_env(&self) -> BTreeMap<String, String> {
        serde_json::from_value(ask("agentBaseEnv", json!([]))).unwrap_or_default()
    }
    fn ask_transport_ceiling_ms(&self) -> u64 {
        ask("askCeiling", json!([])).as_u64().unwrap_or(0)
    }
}

impl McpFiles for Bun {
    fn config_dir(&self) -> PathBuf {
        text(&ask("mcpDir", json!([]))).into()
    }
    fn path_for_session(&self, key: &str) -> PathBuf {
        text(&ask("mcpPath", json!([key]))).into()
    }
    fn cleanup_for_session(&self, key: &str) {
        ask("mcpCleanup", json!([key]));
    }
}

impl ProviderHold for Bun {
    fn hold_for_api_down(&self, now_ms: i64) {
        ask("holdForApiDown", json!([now_ms]));
    }
    fn lift_api_down_hold(&self, now_ms: i64) {
        ask("liftApiDownHold", json!([now_ms]));
    }
}

fn credentials(v: Value) -> Result<Option<Value>, Error> {
    match v.get("error") {
        Some(e) => Err(Error(text(e))),
        None => Ok(Some(v["found"].clone()).filter(|v| !v.is_null())),
    }
}

impl Credentials for Bun {
    fn read_files(&self) -> Result<Option<Value>, Error> {
        credentials(ask("readFiles", json!([])))
    }
    fn read(&self) -> Task<'_, Result<Option<Value>, Error>> {
        Box::pin(async { credentials(ask("readAll", json!([]))) })
    }
}

impl ClaudeSettings for Bun {
    fn claude_model(&self) -> Option<String> {
        ask("claudeModel", json!([])).as_str().map(str::to_owned)
    }
    fn claude_max_tokens(&self) -> Option<f64> {
        let v = ask("claudeMaxTokens", json!([]));
        if v == "NaN" {
            Some(f64::NAN)
        } else {
            v.as_f64()
        }
    }
}

impl PromptShaping for Bun {
    fn apply_prompt_cache(&self, params: &mut Value, one_shot: bool) {
        *params = ask("applyPromptCache", json!([params, one_shot]));
    }
    fn normalize_alternating(&self, messages: &[ChatMessage]) -> Vec<ChatMessage> {
        serde_json::from_value(ask("normalizeAlternating", json!([messages]))).unwrap_or_default()
    }
    fn is_legacy_thinking(&self, model: &str) -> bool {
        ask("isLegacyThinking", json!([model])) == true
    }
}

struct PlainBody {
    stream: TcpStream,
    buffer: Vec<u8>,
    chunked: bool,
    left: Option<usize>,
    done: bool,
}

async fn fill(stream: &mut TcpStream, buffer: &mut Vec<u8>) -> Result<bool, HttpError> {
    let mut chunk = [0u8; 4096];
    let n = stream.read(&mut chunk).await.map_err(|e| HttpError::Network(e.to_string()))?;
    buffer.extend_from_slice(&chunk[..n]);
    Ok(n > 0)
}

impl HttpBody for PlainBody {
    fn chunk(&mut self) -> Task<'_, Result<Option<Vec<u8>>, HttpError>> {
        Box::pin(async {
            let lost = || HttpError::Network("The socket connection was closed unexpectedly".into());
            if self.done {
                return Ok(None);
            }
            if self.chunked {
                loop {
                    if let Some(at) = self.buffer.windows(2).position(|w| w == b"\r\n") {
                        let size = usize::from_str_radix(std::str::from_utf8(&self.buffer[..at]).unwrap_or("").trim(), 16).map_err(|_| lost())?;
                        if size == 0 {
                            self.done = true;
                            return Ok(None);
                        }
                        if self.buffer.len() >= at + 2 + size + 2 {
                            let data = self.buffer[at + 2..at + 2 + size].to_vec();
                            self.buffer.drain(..at + 4 + size);
                            return Ok(Some(data));
                        }
                    }
                    if !fill(&mut self.stream, &mut self.buffer).await? {
                        return Err(lost());
                    }
                }
            }
            if self.buffer.is_empty() && self.left != Some(0) && !fill(&mut self.stream, &mut self.buffer).await? {
                self.done = true;
                return if self.left.is_some() { Err(lost()) } else { Ok(None) };
            }
            let data = std::mem::take(&mut self.buffer);
            if let Some(left) = &mut self.left {
                *left = left.saturating_sub(data.len());
                self.done = *left == 0;
            }
            Ok(Some(data))
        })
    }
}

impl AnthropicHttp for Bun {
    fn send(&self, request: HttpRequest) -> Task<'_, Result<HttpResponse, HttpError>> {
        Box::pin(async move {
            let url = match &self.base {
                Some(base) => request.url.replace("https://api.anthropic.com", base),
                None => request.url.clone(),
            };
            let net = |e: std::io::Error| HttpError::Network(e.to_string());
            let rest = url.strip_prefix("http://").ok_or_else(|| HttpError::Network("plain HTTP only".into()))?;
            let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
            let call = async {
                let mut stream = TcpStream::connect(host).await.map_err(net)?;
                let body = request.body.clone().unwrap_or_default();
                let mut head = format!("{} /{path} HTTP/1.1\r\nhost: {host}\r\nconnection: close\r\ncontent-length: {}\r\n", request.method, body.len());
                for (name, value) in &request.headers {
                    head.push_str(&format!("{name}: {value}\r\n"));
                }
                head.push_str("\r\n");
                stream.write_all(format!("{head}{body}").as_bytes()).await.map_err(net)?;
                let mut buffer = Vec::new();
                let end = loop {
                    if let Some(at) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                        break at;
                    }
                    if !fill(&mut stream, &mut buffer).await? {
                        return Err(HttpError::Network("closed before the headers".into()));
                    }
                };
                let head = String::from_utf8_lossy(&buffer[..end]).into_owned();
                buffer.drain(..end + 4);
                let mut lines = head.split("\r\n");
                let status = lines.next().and_then(|l| l.split(' ').nth(1)).and_then(|s| s.parse().ok()).unwrap_or(0);
                let headers: Vec<(String, String)> =
                    lines.filter_map(|l| l.split_once(':')).map(|(k, v)| (k.to_ascii_lowercase(), v.trim().to_owned())).collect();
                let find = |name: &str| headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone());
                let chunked = find("transfer-encoding").is_some_and(|v| v.contains("chunked"));
                let left = find("content-length").and_then(|v| v.parse().ok());
                let done = !chunked && left == Some(0);
                Ok(HttpResponse { status, headers, body: Box::new(PlainBody { stream, buffer, chunked, left, done }) })
            };
            tokio::time::timeout(Duration::from_millis(request.timeout_ms), call).await.unwrap_or(Err(HttpError::Timeout))
        })
    }
}

struct Recorder {
    events: Mutex<Vec<Value>>,
    abort_after: Option<usize>,
    provider: OnceLock<Arc<ClaudeApiProvider>>,
}

impl StreamSink for Recorder {
    fn emit(&self, event: StreamEvent) {
        let count = {
            let mut events = self.events.lock().unwrap_or_else(|p| p.into_inner());
            events.push(json!([event.method, event.args]));
            events.len()
        };
        if self.abort_after == Some(count) {
            if let Some(provider) = self.provider.get() {
                provider.abort("s", None);
            }
        }
    }
}

fn all_events(e: &Value) -> Value {
    use events::*;
    let line = classify_stream_line(e);
    json!({
        "classify": line,
        "rateLimit": read_rate_limit_usage(e),
        "apiRetry": read_api_retry(e),
        "commands": read_cli_command_list(e),
        "outcome": read_command_outcome(e),
        "synthetic": read_synthetic_text(e),
        "answer": is_command_answer(true, e),
        "parent": read_parent_tool_use_id(e),
        "tasks": read_background_tasks(e),
        "content": read_event_content(e),
        "callUsage": read_assistant_call_usage(e),
        "split": read_assistant_call_usage(e).map(|u| split_call_usage(&u, 3.0)),
        "messageId": read_assistant_message_id(e),
        "context": read_assistant_context_tokens(e),
        "result": read_result_usage(e),
        "resultError": read_result_error_text(e),
        "partial": decode_partial_stream_event(e),
        "compact": compaction::parse_compact_boundary(e),
    })
}

fn field<T: for<'de> Deserialize<'de> + Default>(v: &Value) -> T {
    T::deserialize(v).unwrap_or_default()
}

async fn api(a: &Value) -> Value {
    let port = Arc::new(Bun { base: a["redirect"].as_str().map(str::to_owned) });
    let env = claude_api::SdkEnv {
        base_url: a["env"]["baseUrl"].as_str().map(str::to_owned),
        api_key: a["env"]["apiKey"].as_str().map(str::to_owned),
        auth_token: a["env"]["authToken"].as_str().map(str::to_owned),
    };
    let deps = claude_api::ApiDeps { http: port.clone(), settings: port.clone(), shaping: port, env };
    let provider = Arc::new(ClaudeApiProvider::new(field(&a["config"]), deps));
    if a["start"] != false {
        provider.start();
    }
    let messages: Vec<ChatMessage> = field(&a["messages"]);
    let options: CompletionOptions = field(&a["options"]);
    match a["method"].as_str().unwrap_or_default() {
        "sendChat" => {
            let recorder = Arc::new(Recorder {
                events: Mutex::default(),
                abort_after: a["abortAfter"].as_u64().map(|n| n as usize),
                provider: OnceLock::new(),
            });
            let _ = recorder.provider.set(provider.clone());
            let sink: Sink = recorder.clone();
            let abort_later = a["abortAfterMs"].as_u64().map(|ms| {
                let provider = provider.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(ms)).await;
                    provider.abort("s", None);
                })
            });
            let done = provider.send_chat("s", &text(&a["message"]), &sink, field(&a["options"])).await;
            drop(abort_later);
            let events = recorder.events.lock().unwrap_or_else(|p| p.into_inner()).clone();
            match done {
                Ok(_) => json!({ "events": events }),
                Err(e) => json!({ "throws": e.0 }),
            }
        }
        "streamHTTP" => {
            let (stop, signal) = tokio::sync::watch::channel(false);
            let abort_later = a["abortAfterMs"].as_u64().map(Duration::from_millis);
            match provider.stream_http(&messages, Some(signal)) {
                Ok(mut lines) => {
                    let timer = tokio::spawn(async move {
                        match abort_later {
                            Some(after) => {
                                tokio::time::sleep(after).await;
                                stop.send_replace(true);
                                std::future::pending::<()>().await;
                            }
                            None => {
                                let _keep = stop;
                                std::future::pending::<()>().await;
                            }
                        }
                    });
                    let mut body = String::new();
                    while let Some(line) = lines.recv().await {
                        body.push_str(&line);
                    }
                    timer.abort();
                    json!({ "body": body })
                }
                Err(e) => json!({ "throws": e.0 }),
            }
        }
        "complete" => match provider.complete(&messages, &options).await {
            Ok(r) => json!({ "result": r }),
            Err(e) => json!({ "throws": e.0 }),
        },
        "diagnose" => json!({ "result": provider.diagnose().await }),
        "listModels" => json!({ "result": provider.list_models().await }),
        "info" => json!({
            "connected": provider.connected(),
            "defaultModel": provider.default_model(),
            "completionModel": provider.completion_model(&options),
        }),
        other => json!({ "throws": format!("unknown method {other}") }),
    }
}

async fn run(op: &str, a: &Value, catalog: &models::ModelCatalog, plan: &subscription::SubscriptionReader) -> Value {
    let port = Bun { base: None };
    match op {
        "events" => Value::Array(a["events"].as_array().into_iter().flatten().map(all_events).collect()),
        "invoked" => json!(events::invoked_command_name(a["text"].as_str().unwrap_or_default())),
        "toolBuffer" => json!(events::parse_tool_input_buffer(a["buffer"].as_str().unwrap_or_default())),
        "rowTurns" => {
            let mut turns = None;
            for line in a["lines"].as_array().into_iter().flatten() {
                row_turn::fold_row_turns(&mut turns, &line["event"], line["end"].as_f64().unwrap_or(0.0));
            }
            let marks: Vec<Value> = a["lines"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|l| {
                    let e = &l["event"];
                    json!([row_turn::is_delivery_mark(e), row_turn::is_wake_mark(e), row_turn::is_notification_turn_end(e)])
                })
                .collect();
            let rows: Vec<Value> =
                a["rowIds"].as_array().into_iter().flatten().map(|id| json!(row_turn::row_turn(turns.as_ref(), id.as_str()))).collect();
            json!({ "turns": turns, "rows": rows, "marks": marks, "wake": row_turn::wake_mark("row", 12) })
        }
        "userTurn" => user_turn::build_user_turn_content(&text(&a["message"]), a["prologue"].as_str(), a["slashContext"].as_str()),
        "skillBody" => json!(user_event_text::skill_body_from_injected_text(&text(&a["text"]))),
        "compat" => json!(cli_compat::check_claude_cli_compat(a["version"].as_str())),
        "usageLimit" => json!(a["cases"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|c| usage_limit::parse_claude_usage_limit(c[0].as_str().unwrap_or_default(), c[1].as_i64().unwrap_or(0)))
            .collect::<Vec<_>>()),
        "apiHealth" => {
            let kind = field_kind(&a["kind"]);
            json!(api_outage::note_api_health(kind, &a["event"], a["now"].as_i64().unwrap_or(0), &port))
        }
        "silentEnd" => {
            let retry = a["retry"].as_object().map(|r| (r["at"].as_i64().unwrap_or(0), r["outage"] == true));
            json!(api_outage::silent_turn_end(retry, a["last"].as_i64().unwrap_or(0), &text(&a["detail"]), a["now"].as_i64().unwrap_or(0), &port))
        }
        "subscriptionRead" => json!(plan.read(&port)),
        "subscriptionRefresh" => {
            plan.refresh(&port).await;
            json!(plan.read(&port))
        }
        "scan" => json!(models::scan_cli(Path::new(&text(&a["path"])))),
        "discover" => {
            let live: Vec<String> = field(&a["live"]);
            json!(catalog.discover(&text(&a["cliPath"]), &text(&a["path"]), &live).await)
        }
        "catalog" => {
            let ids: Vec<String> = field(&a["ids"]);
            let families = ["opus", "sonnet", "haiku", "fable", "nope"];
            json!({
                "newest": families.map(|f| models::newest_of_family(f, &ids, false)),
                "newestLong": families.map(|f| models::newest_of_family(f, &ids, true)),
                "long": ids.iter().map(|id| models::long_variant_of(id, &ids)).collect::<Vec<_>>(),
                "family": ids.iter().map(|id| models::family_of(id)).collect::<Vec<_>>(),
                "generations": models::claude_model_generations(&ids),
                "cached": catalog.cached(),
                "defaultChat": catalog.default_chat_model(),
            })
        }
        "args" => {
            let opts: args::SpawnArgs = field(&a["opts"]);
            json!(args::build_claude_args(&opts, &port))
        }
        "oneshotArgs" => json!(args::build_claude_oneshot_args(&field(&a["opts"]))),
        "levers" => json!({
            "trim": args::resolve_tool_trim(a["dispatched"] == true, a["env"].as_str()),
            "window": args::autonomous_compact_window(a["dispatched"] == true, a["env"].as_str()),
        }),
        "cliPath" => json!(cli_launch::resolve_cli_path_from(a["override"].as_str(), &text(&a["home"]))),
        "safeEnv" => {
            let mut env = cli_launch::build_safe_env(&port);
            cli_launch::apply_ai_memory_opt_out(&mut env, a["cwd"].as_str());
            json!(env)
        }
        "oneshot" => {
            std::env::set_var("TOPICS_CLAUDE_CLI_PATH", text(&a["cli"]));
            let resolved = cli_launch::Resolved {
                model: text(&a["resolved"]["model"]),
                permission_mode: text(&a["resolved"]["permissionMode"]),
                workspace: text(&a["resolved"]["workspace"]),
            };
            let messages: Vec<ChatMessage> = field(&a["messages"]);
            match cli_launch::run_oneshot_completion(&messages, &field(&a["options"]), &resolved, &port, &port).await {
                Ok(r) => json!({ "result": r }),
                Err(e) => json!({ "throws": e.0 }),
            }
        }
        "history" => {
            let db = a["db"].as_str().map(|p| Db::new(Some(p.into()), Vec::new()));
            let key = text(&a["session"]);
            let turns = history_replay::load_active_branch_for_replay(db.as_ref(), &key).unwrap_or_default();
            json!({
                "turns": turns,
                "prior": history_replay::has_prior_messages_in_db(db.as_ref(), &key).unwrap_or_default(),
                "prologue": history_replay::render_replay_prologue(&turns),
                "recap": history_replay::render_recap_prologue("handoff text"),
            })
        }
        "replayPrologue" => json!(history_replay::render_replay_prologue(&field::<Vec<_>>(&a["turns"]))),
        "api" => api(a).await,
        other => json!({ "unknownOp": other }),
    }
}

fn field_kind(v: &Value) -> events::StreamLineKind {
    events::StreamLineKind::deserialize(v).unwrap_or(events::StreamLineKind::Unknown)
}

fn main() {
    let Ok(runtime) = tokio::runtime::Builder::new_multi_thread().enable_all().build() else { return };
    let catalog = models::ModelCatalog::default();
    let plan = subscription::SubscriptionReader::default();
    while let Some(line) = read_line() {
        let answer = runtime.block_on(run(line["op"].as_str().unwrap_or_default(), &line["args"], &catalog, &plan));
        say(&json!({ "ok": answer }));
    }
}
