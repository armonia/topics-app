//! One request to the API: its body, its headers, the wait for its headers and
//! its stream. Also the two one-off calls built the same way, the cache
//! keep-alive and the model probe.

use std::time::Duration;

use serde_json::{json, Map, Value};
use tokio::time::Instant;
use topics_server_core::js;

use super::long_window::{beta_header, explain_error, split_long_window};
use super::retry::{parse_retry_after, ApiError};
use super::sse::{block_from, RoundResult, Stream};
use super::text::head_units;
use super::wire;
use super::Engine;
use crate::api::{AbortSignal, AgentMessage, Content, StreamHandler, ToolSpec};

const API_VERSION: &str = "2023-06-01";
/// The first system block the OAuth token of Claude Code requires: without it, 401.
pub const CLAUDE_CODE_IDENTITY: &str = "You are Claude Code, Anthropic's official CLI for Claude.";
/// How long a round waits for the response headers before it drops the socket.
pub const API_HEADERS_TIMEOUT_MS: u64 = 90_000;
const KEEP_ALIVE_PROMPT: &str = "(prompt cache keep-alive, no answer needed)";
const KEEP_ALIVE_TIMEOUT_MS: u64 = 30_000;

/// What a request body is made of, apart from the history and the tools.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RoundSpec {
    pub model: String,
    pub effort: Option<String>,
    pub max_tokens: Option<u64>,
    pub system: Option<String>,
    /// `cacheMode: "oneShot"`.
    pub one_shot: bool,
}

/// The body of one round and whether it needs the long window beta. The history
/// is left as the body carries it: marking the last message turns a plain string
/// into a block, and the next rounds must send the same bytes.
pub fn build_round_request(
    engine: &Engine,
    spec: &RoundSpec,
    history: &mut [AgentMessage],
    tools: Vec<Value>,
) -> (Value, bool) {
    let (model, long_window) = split_long_window(&spec.model);
    let thinking = engine.host.thinking_config(model, spec.effort.as_deref());
    // A legacy budget must fit under the cap; the cap never exceeds the model's.
    let max_tokens = engine.host.model_max_output_tokens(model).min(
        spec.max_tokens.unwrap_or_else(|| engine.host.default_max_tokens()).max(thinking.min_max_tokens),
    );
    let mut system = vec![json!({ "type": "text", "text": CLAUDE_CODE_IDENTITY })];
    if let Some(extra) = spec.system.as_deref().filter(|s| !s.is_empty()) {
        system.push(json!({ "type": "text", "text": extra }));
    }
    let mut body = Map::new();
    body.insert("model".into(), model.into());
    body.insert("max_tokens".into(), max_tokens.into());
    body.insert("stream".into(), true.into());
    body.insert("messages".into(), wire::messages(history));
    body.insert("system".into(), system.into());
    if let Some(value) = thinking.thinking {
        body.insert("thinking".into(), value);
    }
    if let Some(value) = thinking.output_config {
        body.insert("output_config".into(), value);
    }
    if !tools.is_empty() {
        body.insert("tools".into(), tools.into());
    }
    let mut body = Value::Object(body);
    engine.host.apply_prompt_cache(&mut body, spec.one_shot);
    if let Some(last) = history.last_mut() {
        if let (Content::Text(_), Some(blocks)) = (&last.content, body["messages"].as_array().and_then(|m| m.last()?["content"].as_array())) {
            last.content = Content::Blocks(blocks.iter().filter_map(Value::as_object).map(block_from).collect());
        }
    }
    (body, long_window)
}

/// `new URL(url).host`.
fn host_of(url: &str) -> String {
    let Ok(url) = reqwest::Url::parse(url) else { return url.to_string() };
    let host = url.host_str().unwrap_or_default();
    url.port().map_or_else(|| host.to_string(), |port| format!("{host}:{port}"))
}

fn post(engine: &Engine, url: &str, token: &str, long_window: bool, workspace: Option<&str>, body: &Value) -> reqwest::RequestBuilder {
    let mut request = engine.client.post(url);
    for (name, value) in engine.deps.working_directory_header(workspace) {
        request = request.header(name, value);
    }
    request
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {token}"))
        .header("anthropic-version", API_VERSION)
        .header("anthropic-beta", beta_header(long_window))
        .header("user-agent", engine.deps.user_agent())
        .body(js::stringify(body))
}

/// What a `fetch` cut by the signal rejects with.
fn aborted_reason(signal: &AbortSignal) -> String {
    let cause = signal.cause().and_then(|c| serde_json::to_value(c).ok()?.as_str().map(str::to_owned));
    cause.unwrap_or_else(|| "The operation was aborted.".into())
}

/// Resolves when the person stops the turn; never without a signal.
async fn stopped(signal: Option<&AbortSignal>) -> String {
    match signal {
        Some(signal) => {
            signal.cancelled().await;
            aborted_reason(signal)
        }
        None => std::future::pending().await,
    }
}

fn causes(error: &dyn std::error::Error) -> String {
    let mut text = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        text = format!("{text}: {cause}");
        source = cause.source();
    }
    text
}

pub(crate) struct RoundCall<'a> {
    pub body: Value,
    pub long_window: bool,
    pub model: &'a str,
    pub workspace: &'a str,
    pub session_id: Option<&'a str>,
    pub signal: Option<&'a AbortSignal>,
    pub headers_timeout_ms: u64,
}

/// One request, with its stream read to the end.
pub(crate) async fn stream_once(
    engine: &Engine,
    token: &str,
    call: RoundCall<'_>,
    handler: &dyn StreamHandler,
) -> Result<RoundResult, ApiError> {
    let url = engine.deps.messages_url();
    let session = call.session_id.unwrap_or("unknown");
    let transport = |message: String, emitted: bool| ApiError::Transport { message, emitted, headers_timeout: false };
    let started_at = js::now_ms();
    if let Some(signal) = call.signal.filter(|s| s.aborted()) {
        return Err(transport(format!("API unreachable at {url}: {}", aborted_reason(signal)), false));
    }

    // A ceiling on the wait for headers, apart from the person's Stop: a socket
    // stuck in SYN_SENT once held a turn for 40 minutes. It is retried, and can
    // never read as a Stop.
    let send = post(engine, &url, token, call.long_window, Some(call.workspace), &call.body).send();
    tokio::pin!(send);
    let timeout = Duration::from_millis(call.headers_timeout_ms);
    let timer = tokio::time::sleep(timeout);
    tokio::pin!(timer);
    let mut asked = false;
    let response = loop {
        tokio::select! {
            biased;
            reason = stopped(call.signal) => {
                return Err(transport(format!("API unreachable at {url}: {reason}"), false));
            }
            response = &mut send => {
                break response.map_err(|e| transport(format!("API unreachable at {url}: {}", causes(&e)), false))?;
            }
            _ = &mut timer => {
                if !asked {
                    // Asked once: the account engine may be parking the request.
                    asked = true;
                    let until = engine.deps.engine_hold_until(started_at).await;
                    let left = until + call.headers_timeout_ms as i64 - js::now_ms();
                    if until > 0 && left > 0 {
                        eprintln!(
                            "[native] no response headers from {url} after {}ms: the account engine holds requests until {} (session_key={session}): waiting on the same socket",
                            js::now_ms() - started_at,
                            js::iso_time(until)
                        );
                        timer.as_mut().reset(Instant::now() + Duration::from_millis(left as u64));
                        continue;
                    }
                }
                let waited = js::now_ms() - started_at;
                eprintln!("[native] no response headers from {url} within {waited}ms (session_key={session}): dropping the socket and retrying");
                return Err(ApiError::Transport {
                    message: format!("API did not answer at {url}: no response headers within {}s", (waited + 500) / 1000),
                    emitted: false,
                    headers_timeout: true,
                });
            }
        }
    };

    let status = response.status().as_u16();
    if !response.status().is_success() {
        let answered_at = js::now_ms();
        let retry_after = response.headers().get("retry-after").and_then(|v| v.to_str().ok()).map(str::to_owned);
        let detail = tokio::select! {
            _ = stopped(call.signal) => String::new(),
            text = response.text() => text.unwrap_or_default(),
        };
        eprintln!("[native] API {status} from {}: {}", host_of(&url), head_units(&detail, 200));
        // The account engine held it to the end of its hold: no account freed up.
        if status == 429 && engine.deps.engine_just_gave_up(started_at, answered_at).await {
            return Err(ApiError::Other(format!(
                "The account engine held this request {}s and no account freed up: {}",
                (js::now_ms() - started_at + 500) / 1000,
                head_units(&detail, 300)
            )));
        }
        return Err(ApiError::Http {
            message: explain_error(status, &detail, call.model),
            status,
            retry_after_ms: parse_retry_after(retry_after.as_deref(), js::now_ms()),
            body: detail,
        });
    }

    let mut response = response;
    let mut stream = Stream::new(handler, engine.host.as_ref());
    let mut buffer: Vec<u8> = Vec::new();
    loop {
        let chunk = tokio::select! {
            biased;
            reason = stopped(call.signal) => return Err(transport(format!("stream dropped: {reason}"), stream.emitted)),
            chunk = response.chunk() => chunk,
        };
        let chunk = match chunk {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(e) => return Err(transport(format!("stream dropped: {}", causes(&e)), stream.emitted)),
        };
        buffer.extend_from_slice(&chunk);
        let mut start = 0;
        while let Some(end) = buffer.get(start..).and_then(|rest| rest.iter().position(|&b| b == b'\n')) {
            let line = String::from_utf8_lossy(buffer.get(start..start + end).unwrap_or_default());
            stream.line(&line)?;
            start += end + 1;
        }
        buffer.drain(..start);
    }
    Ok(stream.finish())
}

/// Reads a waiting session's prefix through the prompt cache so it does not
/// expire: the loop's own body plus one short line, dropped at `message_start`.
/// `tools` are the ones the caller offers; the history is not touched.
/// Returns `(input, cache_read, cache_write)`.
pub async fn ping_prompt_cache(
    engine: &Engine,
    spec: &RoundSpec,
    history: &[AgentMessage],
    tools: Option<Vec<ToolSpec>>,
    token: &str,
    workspace: Option<&str>,
) -> Result<(u64, u64, u64), ApiError> {
    let mut history = history.to_vec();
    // Deferred as the turn sends them: another prefix is a write, not a read.
    let tools = engine.deps.with_deferred_mcp(tools.unwrap_or_else(|| engine.deps.coding_tools()), &history);
    // `max_tokens` is not part of the cache key.
    let spec = RoundSpec { max_tokens: Some(1), ..spec.clone() };
    let (mut body, long_window) = build_round_request(engine, &spec, &mut history, tools);
    if let Some(messages) = body["messages"].as_array_mut() {
        messages.push(json!({ "role": "user", "content": KEEP_ALIVE_PROMPT }));
    }
    let url = engine.deps.messages_url();
    let ping = async {
        let failed = |e: reqwest::Error| ApiError::Other(causes(&e));
        let mut response = post(engine, &url, token, long_window, workspace, &body).send().await.map_err(failed)?;
        if !response.status().is_success() {
            let status = response.status().as_u16();
            let text = response.text().await.unwrap_or_default();
            return Err(ApiError::Other(format!("keep-alive answered {status} from {}: {}", host_of(&url), head_units(&text, 300))));
        }
        let mut buffer: Vec<u8> = Vec::new();
        loop {
            let Some(chunk) = response.chunk().await.map_err(failed)? else {
                return Err(ApiError::Other("keep-alive stream ended before message_start".into()));
            };
            buffer.extend_from_slice(&chunk);
            while let Some(end) = buffer.iter().position(|&b| b == b'\n') {
                let line = String::from_utf8_lossy(&buffer.drain(..=end).collect::<Vec<_>>()).into_owned();
                let line = line.trim_end_matches('\n');
                let Some(data) = line.strip_prefix("data:").filter(|_| line.contains("message_start")) else { continue };
                let event: Value = serde_json::from_str(data).map_err(|e| ApiError::Other(e.to_string()))?;
                let count = |key: &str| event["message"]["usage"][key].as_u64().unwrap_or(0);
                return Ok((count("input_tokens"), count("cache_read_input_tokens"), count("cache_creation_input_tokens")));
            }
        }
    };
    tokio::time::timeout(Duration::from_millis(KEEP_ALIVE_TIMEOUT_MS), ping)
        .await
        .unwrap_or_else(|_| Err(ApiError::Other("The operation was aborted.".into())))
}

/// One 1-token request, the proof a model answers on this account. The HTTP
/// status, 0 when there is no token or no answer.
pub async fn probe_model(engine: &Engine, model: &str, timeout_ms: u64) -> u16 {
    let Ok(Some(token)) = engine.deps.get_access_token().await else { return 0 };
    if token.is_empty() {
        return 0;
    }
    let spec = RoundSpec { model: model.to_string(), max_tokens: Some(1), ..RoundSpec::default() };
    let mut history = [AgentMessage { role: crate::api::ChatRole::User, content: Content::Text("ping".into()) }];
    let tools = engine.deps.coding_tools().iter().filter_map(|t| serde_json::to_value(t).ok()).collect();
    let (body, long_window) = build_round_request(engine, &spec, &mut history, tools);
    let url = engine.deps.messages_url();
    let request = post(engine, &url, &token, long_window, None, &body).send();
    match tokio::time::timeout(Duration::from_millis(timeout_ms), request).await {
        Ok(Ok(response)) => response.status().as_u16(),
        _ => 0,
    }
}
