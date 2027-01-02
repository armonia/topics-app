//! An MCP client (`mcp-client.ts`): Streamable HTTP and stdio, and only the
//! four methods the engine speaks.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use futures_util::future::{BoxFuture, FutureExt, Shared};
use futures_util::StreamExt;
use serde_json::{json, Map, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};
use topics_server_core::js;

use crate::access::truthy;
use crate::api::ToolImage;
use crate::ports::McpChildEnv;

const MCP_PROTOCOL_VERSION: &str = "2024-11-05";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const CALL_TIMEOUT: Duration = Duration::from_secs(120);

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Debug, Clone, PartialEq)]
pub struct McpToolDescriptor {
    pub name: String,
    pub description: Option<String>,
    pub input_schema: Option<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct McpToolCallResult {
    pub content: String,
    pub images: Option<Vec<ToolImage>>,
    pub is_error: bool,
}

#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum McpError {
    /// The server wants a sign-in; `challenge` is its `www-authenticate`.
    #[error("{method}: authorization required")]
    AuthorizationRequired { method: String, challenge: Option<String> },
    #[error("{0}")]
    Failed(String),
}

fn failed(text: impl Into<String>) -> McpError {
    McpError::Failed(text.into())
}

/// Where the progress of one call goes.
pub type Notices = mpsc::UnboundedSender<Value>;

/// The calls that asked for progress, by the token they carry.
#[derive(Default)]
struct Asked {
    next: AtomicU64,
    by_token: Mutex<HashMap<String, Notices>>,
}

impl Asked {
    /// The params of a `tools/call`: a server reports only to who asks, with the token the call carries.
    fn params(&self, name: &str, args: &Map<String, Value>, progress: Option<Notices>) -> (Value, Option<String>) {
        let mut params = json!({ "name": name, "arguments": args });
        let token = progress.map(|to| {
            let token = format!("topics-{}", self.next.fetch_add(1, Ordering::SeqCst) + 1);
            params["_meta"] = json!({ "progressToken": token });
            lock(&self.by_token).insert(token.clone(), to);
            token
        });
        (params, token)
    }

    fn forget(&self, token: Option<String>) {
        if let Some(token) = token {
            lock(&self.by_token).remove(&token);
        }
    }

    /// A message with no id: the progress of a call goes to who made it, the rest to nobody.
    fn noticed(&self, message: &Value) {
        if message.get("method").and_then(Value::as_str) != Some("notifications/progress") {
            return;
        }
        let params = &message["params"];
        if let Some(to) = params["progressToken"].as_str().and_then(|token| lock(&self.by_token).get(token).cloned()) {
            let _ = to.send(params.clone());
        }
    }
}

#[async_trait]
pub trait McpConnection: Send + Sync {
    /// `"http"` or `"stdio"`.
    fn transport(&self) -> &'static str;
    fn server_info(&self) -> Option<Value>;
    /// The server said its tool list can change while it runs.
    fn list_changed(&self) -> bool;
    async fn list_tools(&self) -> Result<Vec<McpToolDescriptor>, McpError>;
    /// Names of the prompts; empty when the server offers none or fails.
    async fn list_prompts(&self) -> Vec<String>;
    /// `progress` gets the `params` of every `notifications/progress` of this call; absent, the server is asked for none.
    async fn call_tool(&self, name: &str, args: &Map<String, Value>, progress: Option<Notices>) -> Result<McpToolCallResult, McpError>;
    fn close(&self);
}

/// The `Authorization` header of an http server that signs in.
#[async_trait]
pub trait McpAuthProvider: Send + Sync {
    async fn header(&self) -> Option<String>;
    /// Spends the refresh token.
    async fn refreshed(&self) -> Option<String>;
}

fn rpc_message(id: u64, method: &str, params: &Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
}

fn rpc_failure(error: &Value, method: &str) -> McpError {
    let message = error.get("message").and_then(Value::as_str).unwrap_or("unknown MCP error");
    let code = error.get("code").filter(|c| truthy(Some(c)));
    let code = code.map(|c| format!(" ({})", c.as_str().map_or_else(|| js::stringify(c), str::to_string)));
    failed(format!("{method}: {message}{}", code.unwrap_or_default()))
}

/// Text blocks joined, images apart, any other block announced.
pub fn flatten_content(result: &Value) -> (String, Option<Vec<ToolImage>>) {
    let blocks = match result.get("content") {
        Some(Value::String(text)) => return (text.clone(), None),
        Some(Value::Array(blocks)) => blocks,
        _ => return (js::stringify(result), None),
    };
    let mut parts: Vec<String> = Vec::new();
    let mut images = Vec::new();
    for block in blocks {
        let field = |key: &str| block.get(key).and_then(Value::as_str);
        let kind = block.get("type").filter(|t| truthy(Some(t)));
        match (field("type"), field("text"), field("data"), field("mimeType")) {
            (Some("text"), Some(text), _, _) => parts.push(text.to_string()),
            (Some("image"), _, Some(data), Some(mime)) => {
                images.push(ToolImage { media_type: mime.to_string(), data: data.to_string(), label: String::new() })
            }
            _ => {
                if let Some(kind) = kind {
                    let kind = kind.as_str().map_or_else(|| js::stringify(kind), str::to_string);
                    parts.push(format!("[{kind} content]"));
                }
            }
        }
    }
    (parts.join("\n"), (!images.is_empty()).then_some(images))
}

fn tools_of(result: &Value) -> Vec<McpToolDescriptor> {
    let tools = result.get("tools").and_then(Value::as_array);
    tools
        .into_iter()
        .flatten()
        .map(|t| McpToolDescriptor {
            name: t.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
            description: t.get("description").and_then(Value::as_str).map(str::to_string),
            input_schema: t.get("inputSchema").cloned(),
        })
        .collect()
}

fn prompts_of(result: &Value) -> Vec<String> {
    let prompts = result.get("prompts").and_then(Value::as_array);
    prompts.into_iter().flatten().filter_map(|p| p.get("name").and_then(Value::as_str)).map(str::to_string).collect()
}

fn call_result(result: &Value) -> McpToolCallResult {
    let (content, images) = flatten_content(result);
    McpToolCallResult { content, images, is_error: truthy(result.get("isError")) }
}

#[derive(Default)]
struct Handshake {
    server_info: Option<Value>,
    capabilities: Value,
}

impl Handshake {
    fn read(result: &Value) -> Self {
        Self {
            server_info: result.get("serverInfo").filter(|v| !v.is_null()).cloned(),
            capabilities: result.get("capabilities").cloned().unwrap_or(Value::Null),
        }
    }

    fn list_changed(&self) -> bool {
        truthy(self.capabilities.get("tools").and_then(|t| t.get("listChanged")))
    }

    fn has_prompts(&self) -> bool {
        truthy(self.capabilities.get("prompts"))
    }
}

fn initialize_params() -> Value {
    json!({
        "protocolVersion": MCP_PROTOCOL_VERSION,
        "capabilities": {},
        "clientInfo": { "name": "topics-app", "version": "1.0.0" },
    })
}

// ---- HTTP (Streamable HTTP) ------------------------------------------------

/// The answer with our id out of an SSE body; reading stops there.
async fn read_sse(res: reqwest::Response, id: u64, asked: &Asked) -> Result<Value, McpError> {
    let mut stream = res.bytes_stream();
    let mut buffer: Vec<u8> = Vec::new();
    let mut held_cr = false;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| failed(e.without_url().to_string()))?;
        // CRLF and CR become LF; a trailing CR waits for the next chunk.
        for byte in chunk.iter() {
            if held_cr {
                held_cr = false;
                buffer.push(b'\n');
                if *byte == b'\n' {
                    continue;
                }
            }
            if *byte == b'\r' {
                held_cr = true;
            } else {
                buffer.push(*byte);
            }
        }
        while let Some(at) = buffer.windows(2).position(|w| w == b"\n\n") {
            let event: Vec<u8> = buffer.drain(..at + 2).collect();
            for line in String::from_utf8_lossy(&event).split('\n') {
                let Some(payload) = line.strip_prefix("data:").map(str::trim) else { continue };
                let Ok(message) = serde_json::from_str::<Value>(payload) else { continue };
                if message.get("id").and_then(Value::as_f64) == Some(id as f64) {
                    return Ok(message);
                }
                if message.get("id").is_none() {
                    asked.noticed(&message);
                }
            }
        }
    }
    Err(failed("SSE stream ended without a response"))
}

/// Does this answer say the server no longer knows our session?
async fn session_expired(res: reqwest::Response) -> Result<bool, reqwest::Response> {
    match res.status().as_u16() {
        404 => Ok(true),
        400 => {
            let body = res.text().await.unwrap_or_default().to_lowercase();
            Ok(body.contains("session") || body.contains("not initialized"))
        }
        _ => Err(res),
    }
}

type Renewing = Shared<BoxFuture<'static, Result<(), McpError>>>;

#[derive(Default)]
struct Session {
    id: Option<String>,
    /// A renewal handshake failed: the next call shakes hands first.
    owed: bool,
    renewing: Option<Renewing>,
    handshake: Handshake,
}

struct Http {
    url: String,
    headers: Vec<(String, String)>,
    auth: Option<Arc<dyn McpAuthProvider>>,
    client: reqwest::Client,
    next_id: AtomicU64,
    session: Mutex<Session>,
    asked: Asked,
}

impl Http {
    /// The headers as `fetch` sends the object `{ ...ours, ...configured }`:
    /// the same key replaces, the same name in another case is appended.
    fn request_headers(&self, auth: Option<&str>) -> Vec<(String, String)> {
        let mut object: Vec<(String, String)> = vec![
            ("content-type".into(), "application/json".into()),
            ("accept".into(), "application/json, text/event-stream".into()),
        ];
        if let Some(id) = lock(&self.session).id.clone() {
            object.push(("mcp-session-id".into(), id));
        }
        if let Some(auth) = auth {
            object.push(("authorization".into(), auth.into()));
        }
        for (key, value) in &self.headers {
            match object.iter_mut().find(|(k, _)| k == key) {
                Some(slot) => slot.1 = value.clone(),
                None => object.push((key.clone(), value.clone())),
            }
        }
        let mut merged: Vec<(String, String)> = Vec::new();
        for (key, value) in object {
            let key = key.to_ascii_lowercase();
            match merged.iter_mut().find(|(k, _)| *k == key) {
                Some(slot) => slot.1 = format!("{}, {value}", slot.1),
                None => merged.push((key, value)),
            }
        }
        merged
    }

    async fn post(&self, body: &Value, timeout: Duration, auth: Option<&str>) -> Result<reqwest::Response, McpError> {
        let mut request = self.client.post(&self.url).timeout(timeout).body(js::stringify(body));
        for (key, value) in self.request_headers(auth) {
            request = request.header(key, value);
        }
        // Without the URL: it may carry a key.
        request.send().await.map_err(|e| failed(e.without_url().to_string()))
    }

    /// One refresh and one retry on a 401: a second failure means the refresh
    /// token is spent too.
    async fn exchange(&self, body: &Value, timeout: Duration) -> Result<reqwest::Response, McpError> {
        let header = match &self.auth {
            Some(auth) => auth.header().await,
            None => None,
        };
        let res = self.post(body, timeout, header.as_deref()).await?;
        if res.status().as_u16() == 401 {
            if let Some(auth) = &self.auth {
                if let Some(refreshed) = auth.refreshed().await {
                    return self.post(body, timeout, Some(&refreshed)).await;
                }
            }
        }
        Ok(res)
    }

    async fn answer(&self, res: reqwest::Response, id: u64, method: &str) -> Result<Value, McpError> {
        if let Some(sid) = res.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()).filter(|s| !s.is_empty()) {
            lock(&self.session).id = Some(sid.to_string());
        }
        let status = res.status();
        if status.as_u16() == 401 {
            let challenge = res.headers().get("www-authenticate").and_then(|v| v.to_str().ok()).map(str::to_string);
            return Err(McpError::AuthorizationRequired { method: method.to_string(), challenge });
        }
        if !status.is_success() {
            return Err(failed(format!("{method}: HTTP {}", status.as_u16())));
        }
        let content_type = res.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("");
        let answer = if content_type.contains("text/event-stream") {
            read_sse(res, id, &self.asked).await?
        } else {
            res.json::<Value>().await.map_err(|e| failed(e.without_url().to_string()))?
        };
        if let Some(error) = answer.get("error").filter(|e| truthy(Some(e))) {
            return Err(rpc_failure(error, method));
        }
        Ok(answer.get("result").cloned().unwrap_or(Value::Null))
    }

    async fn connect(&self) -> Result<(), McpError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let body = rpc_message(id, "initialize", &initialize_params());
        let res = self.exchange(&body, CONNECT_TIMEOUT).await?;
        let result = self.answer(res, id, "initialize").await?;
        lock(&self.session).handshake = Handshake::read(&result);
        self.notify("notifications/initialized").await;
        Ok(())
    }

    /// No id, no answer; a server that refuses it is still usable.
    async fn notify(&self, method: &str) {
        let header = match &self.auth {
            Some(auth) => auth.header().await,
            None => None,
        };
        let body = json!({ "jsonrpc": "2.0", "method": method });
        let _ = self.post(&body, Duration::from_secs(5), header.as_deref()).await;
    }

    /// A new handshake after the server forgot our session, one for everybody,
    /// in its own task so a cancelled caller does not abandon it.
    fn renew(self: &Arc<Self>) -> Renewing {
        let mut session = lock(&self.session);
        if let Some(running) = &session.renewing {
            return running.clone();
        }
        session.id = None;
        let http = self.clone();
        let task = tokio::spawn(async move {
            let result = http.connect().await;
            let mut session = lock(&http.session);
            session.owed = result.is_err();
            session.renewing = None;
            result
        });
        let renewing = async move { task.await.unwrap_or_else(|e| Err(failed(e.to_string()))) }.boxed().shared();
        session.renewing = Some(renewing.clone());
        renewing
    }

    async fn send(self: &Arc<Self>, method: &str, params: Value, timeout: Duration) -> Result<Value, McpError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let owes = {
            let session = lock(&self.session);
            session.renewing.is_some() || session.owed
        };
        if owes {
            self.renew().await?;
        }
        let sent_with = lock(&self.session).id.clone();
        let body = rpc_message(id, method, &params);
        let mut res = self.exchange(&body, timeout).await?;
        // A restarted server forgot our session: one handshake, one retry.
        if sent_with.is_some() {
            let status = res.status().as_u16();
            match session_expired(res).await {
                Ok(true) => {
                    let current = lock(&self.session).id.clone();
                    if current == sent_with || current.is_none() {
                        self.renew().await?;
                    }
                    res = self.exchange(&body, timeout).await?;
                }
                Ok(false) => return Err(failed(format!("{method}: HTTP {status}"))),
                Err(untouched) => res = untouched,
            }
        }
        self.answer(res, id, method).await
    }
}

struct HttpConnection(Arc<Http>);

#[async_trait]
impl McpConnection for HttpConnection {
    fn transport(&self) -> &'static str {
        "http"
    }

    fn server_info(&self) -> Option<Value> {
        lock(&self.0.session).handshake.server_info.clone()
    }

    fn list_changed(&self) -> bool {
        lock(&self.0.session).handshake.list_changed()
    }

    async fn list_tools(&self) -> Result<Vec<McpToolDescriptor>, McpError> {
        Ok(tools_of(&self.0.send("tools/list", json!({}), CONNECT_TIMEOUT).await?))
    }

    async fn list_prompts(&self) -> Vec<String> {
        if !lock(&self.0.session).handshake.has_prompts() {
            return Vec::new();
        }
        self.0.send("prompts/list", json!({}), CONNECT_TIMEOUT).await.map(|r| prompts_of(&r)).unwrap_or_default()
    }

    async fn call_tool(&self, name: &str, args: &Map<String, Value>, progress: Option<Notices>) -> Result<McpToolCallResult, McpError> {
        let (params, token) = self.0.asked.params(name, args, progress);
        let answer = self.0.send("tools/call", params, CALL_TIMEOUT).await;
        self.0.asked.forget(token);
        Ok(call_result(&answer?))
    }

    /// Nothing is held between calls.
    fn close(&self) {}
}

// ---- stdio -------------------------------------------------------------------

type Waiters = Arc<Mutex<Option<HashMap<u64, oneshot::Sender<Result<Value, McpError>>>>>>;

struct Stdio {
    next_id: AtomicU64,
    lines: mpsc::UnboundedSender<String>,
    /// `None` once the server is gone.
    waiters: Waiters,
    asked: Arc<Asked>,
    pid: Option<u32>,
    gone: Arc<AtomicBool>,
    handshake: Mutex<Handshake>,
}

fn die(waiters: &Waiters, why: &str) {
    for (_, waiter) in lock(waiters).take().into_iter().flatten() {
        let _ = waiter.send(Err(failed(why)));
    }
}

fn on_line(waiters: &Waiters, asked: &Asked, line: &str) {
    // Servers that print noise to stdout are common.
    let Ok(message) = serde_json::from_str::<Value>(line.trim()) else { return };
    let Some(id) = message.get("id").and_then(Value::as_u64) else { return asked.noticed(&message) };
    let Some(waiter) = lock(waiters).as_mut().and_then(|w| w.remove(&id)) else { return };
    let answer = match message.get("error").filter(|e| truthy(Some(e))) {
        Some(error) => Err(rpc_failure(error, &format!("id {id}"))),
        None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
    };
    let _ = waiter.send(answer);
}

impl Stdio {
    fn spawn(command: &str, args: &[String], env: &[(String, String)], base: &dyn McpChildEnv) -> Result<Self, McpError> {
        let mut spawn = tokio::process::Command::new(command);
        spawn
            .args(args)
            .env_clear()
            .envs(base.vars())
            .envs(env.iter().map(|(k, v)| (k, v)))
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let mut child = spawn.spawn().map_err(|e| failed(format!("MCP server failed to start: {e}")))?;
        let waiters: Waiters = Arc::new(Mutex::new(Some(HashMap::new())));
        let gone = Arc::new(AtomicBool::new(false));
        let asked = Arc::new(Asked::default());
        let (lines, mut outgoing) = mpsc::unbounded_channel::<String>();
        if let Some(mut stdin) = child.stdin.take() {
            tokio::spawn(async move {
                while let Some(line) = outgoing.recv().await {
                    if stdin.write_all(line.as_bytes()).await.is_err() {
                        break;
                    }
                }
            });
        }
        // Drained and dropped: a full pipe would block the server.
        if let Some(mut stderr) = child.stderr.take() {
            tokio::spawn(async move {
                let mut sink = [0u8; 4096];
                while matches!(stderr.read(&mut sink).await, Ok(n) if n > 0) {}
            });
        }
        let reader = child.stdout.take().map(|stdout| {
            let (waiters, asked) = (waiters.clone(), asked.clone());
            tokio::spawn(async move {
                let mut stdout = BufReader::new(stdout);
                let mut line = Vec::new();
                while matches!(stdout.read_until(b'\n', &mut line).await, Ok(n) if n > 0) {
                    if line.ends_with(b"\n") {
                        on_line(&waiters, &asked, &String::from_utf8_lossy(&line));
                    }
                    line.clear();
                }
            })
        });
        let pid = child.id();
        let (dead, exited) = (waiters.clone(), gone.clone());
        tokio::spawn(async move {
            let status = child.wait().await;
            exited.store(true, Ordering::SeqCst);
            // A grandchild may hold the pipe: the answers already there, no more.
            if let Some(reader) = reader {
                let _ = tokio::time::timeout(Duration::from_millis(200), reader).await;
            }
            let code = status.ok().and_then(|s| s.code()).map_or_else(|| "null".to_string(), |c| c.to_string());
            die(&dead, &format!("MCP server exited (code {code})"));
        });
        Ok(Self { next_id: AtomicU64::new(1), lines, waiters, asked, pid, gone, handshake: Mutex::default() })
    }

    async fn send(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, McpError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        match lock(&self.waiters).as_mut() {
            Some(waiters) => waiters.insert(id, tx),
            None => return Err(failed(format!("{method}: server is not running"))),
        };
        let _ = self.lines.send(format!("{}\n", js::stringify(&rpc_message(id, method, &params))));
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(answer)) => answer,
            Ok(Err(_)) => Err(failed(format!("{method}: server is not running"))),
            Err(_) => {
                if let Some(waiters) = lock(&self.waiters).as_mut() {
                    waiters.remove(&id);
                }
                Err(failed(format!("{method}: timed out after {}ms", timeout.as_millis())))
            }
        }
    }

    async fn connect(&self) -> Result<(), McpError> {
        let result = self.send("initialize", initialize_params(), CONNECT_TIMEOUT).await?;
        *lock(&self.handshake) = Handshake::read(&result);
        let _ = self.lines.send("{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n".to_string());
        Ok(())
    }

    /// SIGTERM, as `child.kill()`.
    fn kill(&self) {
        if self.gone.swap(true, Ordering::SeqCst) {
            return;
        }
        #[cfg(unix)]
        if let Some(pid) = self.pid.and_then(|p| i32::try_from(p).ok()).filter(|p| *p > 0) {
            // SAFETY: signalling our own child, which has not been reaped as gone.
            unsafe { libc::kill(pid, libc::SIGTERM) };
        }
    }
}

impl Drop for Stdio {
    fn drop(&mut self) {
        self.kill();
    }
}

#[async_trait]
impl McpConnection for Stdio {
    fn transport(&self) -> &'static str {
        "stdio"
    }

    fn server_info(&self) -> Option<Value> {
        lock(&self.handshake).server_info.clone()
    }

    fn list_changed(&self) -> bool {
        lock(&self.handshake).list_changed()
    }

    async fn list_tools(&self) -> Result<Vec<McpToolDescriptor>, McpError> {
        Ok(tools_of(&self.send("tools/list", json!({}), CONNECT_TIMEOUT).await?))
    }

    async fn list_prompts(&self) -> Vec<String> {
        if !lock(&self.handshake).has_prompts() {
            return Vec::new();
        }
        self.send("prompts/list", json!({}), CONNECT_TIMEOUT).await.map(|r| prompts_of(&r)).unwrap_or_default()
    }

    async fn call_tool(&self, name: &str, args: &Map<String, Value>, progress: Option<Notices>) -> Result<McpToolCallResult, McpError> {
        let (params, token) = self.asked.params(name, args, progress);
        let answer = self.send("tools/call", params, CALL_TIMEOUT).await;
        self.asked.forget(token);
        Ok(call_result(&answer?))
    }

    fn close(&self) {
        self.kill();
    }
}

fn text_of(value: &Value) -> String {
    value.as_str().map_or_else(|| js::stringify(value), str::to_string)
}

fn string_pairs(value: Option<&Value>) -> Vec<(String, String)> {
    value.and_then(Value::as_object).map(|m| m.iter().map(|(k, v)| (k.clone(), text_of(v))).collect()).unwrap_or_default()
}

/// Opens a connection to one configured server, handshake included. The error
/// is what the panel shows next to a server that is not there.
pub async fn connect_mcp_server(
    name: &str,
    def: &Value,
    auth: Option<Arc<dyn McpAuthProvider>>,
    child_env: &dyn McpChildEnv,
) -> Result<Arc<dyn McpConnection>, McpError> {
    let text = |key: &str| def.get(key).and_then(Value::as_str).filter(|s| !s.is_empty());
    let kind = text("type").unwrap_or(if text("url").is_some() { "http" } else { "stdio" });
    match kind {
        "http" | "sse" => {
            let Some(url) = text("url") else { return Err(failed(format!("server '{name}': type '{kind}' without a url"))) };
            let http = Arc::new(Http {
                url: url.to_string(),
                headers: string_pairs(def.get("headers")),
                auth,
                client: crate::access::auth::http_client(url),
                next_id: AtomicU64::new(1),
                session: Mutex::default(),
                asked: Asked::default(),
            });
            http.connect().await?;
            Ok(Arc::new(HttpConnection(http)))
        }
        "stdio" => {
            let Some(command) = text("command") else {
                return Err(failed(format!("server '{name}': type 'stdio' without a command")));
            };
            let args: Vec<String> = def.get("args").and_then(Value::as_array).into_iter().flatten().map(text_of).collect();
            let stdio = Stdio::spawn(command, &args, &string_pairs(def.get("env")), child_env)?;
            // Dropping `stdio` on the way out kills the child.
            stdio.connect().await?;
            Ok(Arc::new(stdio))
        }
        other => Err(failed(format!("server '{name}': unsupported transport '{other}'"))),
    }
}
