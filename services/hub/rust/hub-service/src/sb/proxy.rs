//! The message proxy (handleProxyRequest of dashboard.mjs): picks the account, forwards to Anthropic with that
//! account's token, streams the answer back untouched, and on 429/401/403/400/5xx moves to the next account.
//! Fail-open as in switchboard: proxy disabled, circuit open, no account or every strategy spent, the request goes
//! straight upstream with the caller's own credentials.
use super::acct::{self, Account, Headers, now_ms, num};
use super::usage::{RecentUsage, UsageExtractor};
use super::{CIRCUIT_400_THRESHOLD, CIRCUIT_OPEN_THRESHOLD, Sb, update_persisted};
use axum::body::Body;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, Response, StatusCode};
use bytes::Bytes;
use futures_util::StreamExt;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

// Total ceiling per forwarded request, body included: a long streamed answer must not be cut at 5 minutes.
const PROXY_TIMEOUT: Duration = Duration::from_secs(1800);

/// The whole cause chain of an error: reqwest prints only "error sending request for url (...)" and hides whether it
/// was a reset, a closed pooled connection, TLS or DNS, which is the one fact needed to cure a silence.
pub(crate) fn error_chain(e: &dyn std::error::Error) -> String {
    let mut out = e.to_string();
    let mut cur = e.source();
    while let Some(c) = cur {
        out.push_str(": ");
        out.push_str(&c.to_string());
        cur = c.source();
    }
    out
}

/// 503 di rete irraggiungibile con `retry-after` pari all'attesa del freno (almeno 1 s).
fn unreachable_503(wait_ms: f64) -> Response<Body> {
    let mut r = err(503, "api_error", "Upstream temporarily unreachable; retry through Switchboard.");
    let secs = ((wait_ms / 1000.0).ceil() as u64).max(1);
    if let Ok(v) = HeaderValue::from_str(&secs.to_string()) {
        r.headers_mut().insert("retry-after", v);
    }
    r
}
const REQUEST_DEADLINE_MS: f64 = 45_000.0;
const MAX_BODY_SIZE: usize = 50 * 1024 * 1024;
const SESSION_BODY_MAX: usize = 2 * 1024 * 1024;
const INBAND_PEEK_TIMEOUT: Duration = Duration::from_secs(20);
const BILLING_COOLDOWN_SEC: f64 = 300.0;
const PERMISSION_BLOCK_SEC: f64 = 6.0 * 3600.0;
/// Bodies under this size are not worth compressing.
const GZIP_MIN_BODY: usize = 1024;

/// Whether a request body goes upstream gzipped. Every agent turn re-sends the whole conversation (often 0.5-1 MB),
/// and with many agents at once the home uplink saturates. api.anthropic.com accepts `Content-Encoding: gzip` on
/// /v1/messages (only gzip: zstd and br get 400/415). A body the caller already encoded passes as is.
/// HUB_NO_GZIP=1 turns it off without a rebuild.
pub fn should_gzip(upstream: &str, url: &str, headers: &[(String, String)], body: &[u8]) -> bool {
    body.len() >= GZIP_MIN_BODY
        && upstream.contains("anthropic.com")
        && url.starts_with("/v1/messages")
        && !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-encoding"))
        && std::env::var("HUB_NO_GZIP").map_or(true, |v| v.is_empty() || v == "0")
}

/// Level 3: the service runs on a single thread, so a fast level keeps a 1 MB body at a few ms.
pub fn gzip_body(body: &[u8]) -> Option<Bytes> {
    use std::io::Write;
    let mut enc = flate2::write::GzEncoder::new(Vec::with_capacity(body.len() / 3), flate2::Compression::new(3));
    enc.write_all(body).ok()?;
    enc.finish().ok().map(Bytes::from)
}
pub const CLAUDE_CODE_SYSTEM_PROMPT: &str = "You are Claude Code, Anthropic's official CLI for Claude.";

pub type HeaderVec = Vec<(String, String)>;

const HOP_BY_HOP: [&str; 13] = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length", "accept-encoding", "x-api-key", TOPICS_CWD_HEADER];

/// The folder a Topics engine request works in, percent-encoded (`agent-loop.ts`). It is ours: it stops here and
/// never reaches Anthropic.
pub const TOPICS_CWD_HEADER: &str = "x-topics-cwd";

/// Request headers as Node sees them: lowercase names, repeated values joined with ", ".
pub fn header_map_to_headers(h: &HeaderMap) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for (k, v) in h.iter() {
        let name = k.as_str().to_ascii_lowercase();
        let val = String::from_utf8_lossy(v.as_bytes()).into_owned();
        match out.iter_mut().find(|(n, _)| *n == name) {
            Some((_, old)) => {
                old.push_str(", ");
                old.push_str(&val);
            }
            None => out.push((name, val)),
        }
    }
    out
}

/// stripHopByHopHeaders of lib.mjs, including the names listed in Connection.
pub fn strip_hop_by_hop(h: &[(String, String)]) -> Vec<(String, String)> {
    let conn = h.iter().find(|(k, _)| k == "connection").map(|(_, v)| v.clone()).unwrap_or_default();
    let extra: HashSet<String> = conn.split(',').map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()).collect();
    h.iter().filter(|(k, _)| !HOP_BY_HOP.contains(&k.as_str()) && !extra.contains(k)).cloned().collect()
}

fn set(h: &mut Vec<(String, String)>, k: &str, v: String) {
    match h.iter_mut().find(|(n, _)| n == k) {
        Some((_, old)) => *old = v,
        None => h.push((k.to_string(), v)),
    }
}

fn get<'a>(h: &'a [(String, String)], k: &str) -> Option<&'a str> {
    h.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str())
}

fn with_oauth_beta(h: &mut Vec<(String, String)>) {
    let mut betas: Vec<String> = get(h, "anthropic-beta").unwrap_or("").split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
    if !betas.iter().any(|b| b == "oauth-2025-04-20") {
        betas.push("oauth-2025-04-20".into());
    }
    set(h, "anthropic-beta", betas.join(","));
}

/// buildForwardHeaders of lib.mjs.
pub fn build_forward_headers(orig: &[(String, String)], token: &str) -> Vec<(String, String)> {
    let mut f = strip_hop_by_hop(orig);
    set(&mut f, "authorization", format!("Bearer {token}"));
    set(&mut f, "host", "api.anthropic.com".into());
    with_oauth_beta(&mut f);
    f
}

/// The forward for the passthrough: the caller's own authorization stays.
pub fn passthrough_headers(orig: &[(String, String)]) -> Vec<(String, String)> {
    let mut f = strip_hop_by_hop(orig);
    set(&mut f, "host", "api.anthropic.com".into());
    with_oauth_beta(&mut f);
    f
}

/// Prefix of the billing block Claude Code puts first in `system`. Toward api.anthropic.com it carries a per-request
/// hash (`cch=…`, `cc_prompt_id`, `cc_turn_index`), and the API leaves it out of the cache prefix only while it is the
/// FIRST block.
const BILLING_HEADER_PREFIX: &str = "x-anthropic-billing-header:";

/// ensureClaudeCodeIdentity: the Claude Code identity as its own system block, byte-identical. First, or right after
/// the billing block: pushed to second place, the billing block became part of the cached prefix and changed it on
/// every request (20/11: the desktop app behind the Topics proxy read 0% from the cache, 30M tokens rewritten in an hour).
pub fn ensure_identity(url: &str, body: Bytes) -> Bytes {
    if !url.contains("/v1/messages") || body.is_empty() {
        return body;
    }
    let Ok(Value::Object(mut parsed)) = serde_json::from_slice::<Value>(&body) else { return body };
    if !parsed.get("messages").is_some_and(|m| m.is_array()) {
        return body;
    }
    let mut blocks: Vec<Value> = match parsed.get("system") {
        Some(Value::Array(a)) => a.clone(),
        Some(Value::String(s)) if !s.is_empty() => vec![json!({"type": "text", "text": s})],
        Some(Value::String(_)) | Some(Value::Null) | None => vec![],
        _ => return body,
    };
    let text_at = |i: usize| blocks.get(i).and_then(|b| b.get("text")).and_then(|t| t.as_str());
    let at = usize::from(text_at(0).is_some_and(|t| t.starts_with(BILLING_HEADER_PREFIX)));
    if text_at(at) == Some(CLAUDE_CODE_SYSTEM_PROMPT) {
        return body;
    }
    blocks.insert(at, json!({"type": "text", "text": CLAUDE_CODE_SYSTEM_PROMPT}));
    parsed.insert("system".into(), Value::Array(blocks));
    Bytes::from(serde_json::to_vec(&Value::Object(parsed)).unwrap_or_default())
}

/// appendSessionNotice of lib.mjs.
fn append_session_notice(parsed: &Value, text: &str) -> Option<Value> {
    let msgs = parsed.get("messages")?.as_array()?;
    let at = msgs.iter().rposition(|m| m.get("role").and_then(|r| r.as_str()) == Some("user"))?;
    let last = &msgs[at];
    let blocks = match last.get("content") {
        Some(Value::String(s)) => vec![json!({"type": "text", "text": s})],
        Some(Value::Array(a)) => a.clone(),
        _ => return None,
    };
    let mut blocks = blocks;
    blocks.push(json!({"type": "text", "text": format!("<system-reminder>{text}</system-reminder>")}));
    let mut out = parsed.clone();
    let mut m = last.clone();
    m["content"] = Value::Array(blocks);
    out["messages"][at] = m;
    Some(out)
}

fn texts_of(c: &Value) -> Vec<String> {
    match c {
        Value::String(s) => vec![s.clone()],
        Value::Array(a) => a.iter().map(|b| b.as_str().map(String::from).unwrap_or_else(|| b.get("text").and_then(|t| t.as_str()).unwrap_or("").to_string())).collect(),
        _ => vec![],
    }
}

fn cwd_after(text: &str, marker: &str) -> Option<String> {
    let lower = text.to_ascii_lowercase();
    let at = lower.find(marker)? + marker.len();
    let rest = text[at..].trim_start();
    let end = rest.find(['\\', '\n', '"']).unwrap_or(rest.len());
    let v = rest[..end].trim();
    (!v.is_empty()).then(|| v.to_string())
}

/// callerCwdOf: the working directory the caller declares in its system prompt.
pub fn caller_cwd(body: &[u8]) -> Option<String> {
    if body.is_empty() {
        return None;
    }
    if body.len() > SESSION_BODY_MAX {
        let head = String::from_utf8_lossy(body);
        for marker in ["rimary working directory:", "orking directory:"] {
            if let Some(at) = head.find(marker) {
                let from = at + marker.len();
                let slice: String = head[from..].chars().take(1024).collect();
                let rest = slice.trim_start();
                let end = rest.find(['\\', '\n', '"']).unwrap_or(rest.len());
                if end > 0 {
                    return Some(rest[..end].trim().to_string());
                }
            }
        }
        return None;
    }
    let o: Value = serde_json::from_slice(body).ok()?;
    let mut parts = texts_of(o.get("system").unwrap_or(&Value::Null));
    for m in o.get("messages").and_then(|m| m.as_array()).into_iter().flatten() {
        if m.get("role").and_then(|r| r.as_str()) == Some("system") {
            parts.extend(texts_of(m.get("content").unwrap_or(&Value::Null)));
        }
    }
    let text = parts.join("\n");
    cwd_after(&text, "primary working directory:").or_else(|| cwd_after(&text, "working directory:"))
}

/// Who is calling and from which folder: the Topics engine says it in its header (`via = topics`), anyone else
/// (Claude Code) in its system prompt. The header wins: the prompt of an engine turn can quote another folder.
pub fn caller_of(headers: &[(String, String)], body: &[u8]) -> (Option<String>, Option<String>) {
    if let Some(v) = get(headers, TOPICS_CWD_HEADER) {
        let cwd = super::api::percent_decode(v.trim());
        if !cwd.is_empty() {
            return (Some(cwd), Some("topics".into()));
        }
    }
    (caller_cwd(body), None)
}

fn request_has_reserved_tool(body: &[u8]) -> bool {
    let Ok(r) = serde_json::from_slice::<Value>(body) else { return false };
    let reserved = |v: Option<&Value>| v.and_then(|n| n.as_str()).is_some_and(acct::is_reserved_tool_name);
    if r.get("tools").and_then(|t| t.as_array()).is_some_and(|t| t.iter().any(|x| reserved(x.get("name")))) {
        return true;
    }
    if reserved(r.get("tool_choice").and_then(|t| t.get("name"))) {
        return true;
    }
    r.get("messages").and_then(|m| m.as_array()).is_some_and(|ms| {
        ms.iter().any(|m| m.get("content").and_then(|c| c.as_array()).is_some_and(|c| c.iter().any(|b| b.get("type").and_then(|t| t.as_str()) == Some("tool_use") && reserved(b.get("name")))))
    })
}

/// A request from an always-on agent: its working directory holds one of the configured markers
/// (`proxy.agentCwdMarkers`). With no marker no request is an agent's.
fn is_agent_request(body: &[u8], markers: &[String]) -> bool {
    let Ok(r) = serde_json::from_slice::<Value>(body) else { return false };
    let text = texts_of(r.get("system").unwrap_or(&Value::Null)).join("\n");
    let cwd = cwd_after(&text, "working directory:").unwrap_or_default();
    markers.iter().any(|m| cwd.contains(m.as_str()))
}

fn extra_usage_msg(m: &str) -> bool {
    m.to_ascii_lowercase().contains("extra usage")
}

fn is_billing_error(m: &str) -> bool {
    let l = m.to_ascii_lowercase();
    let has_in_order = |a: &str, b: &str| l.find(a).is_some_and(|i| l[i + a.len()..].contains(b));
    l.contains("credit balance") || has_in_order("billing", "issue") || has_in_order("payment", "required") || l.contains("extra usage")
}

/// Sul corpo di un 400 la regola è solo «credit balance»: è la frase del credito finito, le altre di is_billing_error
/// (extra usage, payment required) restano 400 veri e li gestisce il ciclo degli account.
fn is_billing_error_body(body: &[u8]) -> bool {
    String::from_utf8_lossy(body).to_ascii_lowercase().contains("credit balance")
}

const CREDIT_GUARD_MAX_BODY: usize = 1024 * 1024;

fn looks_like_auth_message(m: &str) -> bool {
    let l = m.to_ascii_lowercase();
    l.contains("status code") || l.contains("no body") || l.contains("unauthorized") || l.find("invalid").is_some_and(|i| l[i..].contains("token"))
}

pub fn json_response(status: u16, v: Value) -> Response<Body> {
    let mut r = Response::new(Body::from(v.to_string()));
    *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    r.headers_mut().insert("content-type", HeaderValue::from_static("application/json"));
    r
}

fn err(status: u16, kind: &str, msg: &str) -> Response<Body> {
    json_response(status, json!({"type": "error", "error": {"type": kind, "message": msg}}))
}

/// Il ramo di proxy_core da cui esce una risposta, portato come estensione: serve solo a dire nel log da dove è
/// uscito un 400 di credito prima che la guardia lo trasformi in 429 (21/11: 183 di quei 400 senza una riga di log).
#[derive(Clone)]
struct Branch(String);

fn tag(mut r: Response<Body>, branch: &str) -> Response<Body> {
    r.extensions_mut().insert(Branch(branch.to_string()));
    r
}

fn copy_headers(src: &reqwest::header::HeaderMap, dst: &mut HeaderMap, drop_len: bool) {
    for (k, v) in src.iter() {
        let n = k.as_str();
        if matches!(n, "connection" | "keep-alive" | "transfer-encoding" | "upgrade" | "proxy-connection") || (drop_len && n == "content-length") {
            continue;
        }
        if let (Ok(name), Ok(val)) = (HeaderName::from_bytes(n.as_bytes()), HeaderValue::from_bytes(v.as_bytes())) {
            dst.append(name, val);
        }
    }
}

fn buffered(status: u16, headers: &reqwest::header::HeaderMap, body: Bytes) -> Response<Body> {
    let mut r = Response::new(Body::from(body));
    *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    copy_headers(headers, r.headers_mut(), true);
    r
}

pub fn lower_headers(h: &reqwest::header::HeaderMap) -> Headers {
    let mut out = Headers::new();
    for (k, v) in h.iter() {
        out.entry(k.as_str().to_string()).or_insert_with(|| String::from_utf8_lossy(v.as_bytes()).into_owned());
    }
    out
}

/// drainResponse: the whole body, cut at 5 s like in Node.
async fn drain(res: reqwest::Response) -> Bytes {
    let fut = async {
        let mut buf = Vec::new();
        let mut s = res.bytes_stream();
        while let Some(Ok(c)) = s.next().await {
            buf.extend_from_slice(&c);
        }
        buf
    };
    match tokio::time::timeout(Duration::from_secs(5), fut).await {
        Ok(b) => Bytes::from(b),
        Err(_) => Bytes::new(),
    }
}

struct Req {
    method: Method,
    url: String,
    headers: Vec<(String, String)>,
}

type ByteStream = Box<dyn futures_util::Stream<Item = reqwest::Result<Bytes>> + Send + Unpin>;

enum Peek {
    Retry(String, Vec<Bytes>, ByteStream),
    Pass(Vec<Bytes>, Option<ByteStream>),
}

/// peekStreamHead: read the first SSE event of a 200 stream; an overloaded_error/api_error there is retryable.
async fn peek_stream_head(res: reqwest::Response) -> Peek {
    let mut s: ByteStream = Box::new(res.bytes_stream());
    let mut chunks = Vec::new();
    let mut buf = String::new();
    let deadline = tokio::time::Instant::now() + INBAND_PEEK_TIMEOUT;
    loop {
        let next = tokio::time::timeout_at(deadline, s.next()).await;
        let chunk = match next {
            Err(_) => return Peek::Pass(chunks, Some(s)),
            Ok(None) | Ok(Some(Err(_))) => return Peek::Pass(chunks, None),
            Ok(Some(Ok(c))) => c,
        };
        buf.push_str(&String::from_utf8_lossy(&chunk));
        chunks.push(chunk);
        while let Some(i) = buf.find("\n\n") {
            let ev: String = buf[..i].to_string();
            buf = buf[i + 2..].to_string();
            let Some(data) = ev.lines().find(|l| l.starts_with("data:")) else { continue };
            let Ok(e) = serde_json::from_str::<Value>(data[5..].trim()) else { continue };
            match e.get("type").and_then(|t| t.as_str()) {
                Some("ping") => continue,
                Some("error") => {
                    let t = e.pointer("/error/type").and_then(|t| t.as_str()).unwrap_or("unknown").to_string();
                    if t == "overloaded_error" || t == "api_error" {
                        return Peek::Retry(t, chunks, s);
                    }
                    return Peek::Pass(chunks, Some(s));
                }
                _ => return Peek::Pass(chunks, Some(s)),
            }
        }
    }
}

/// Records the usage of a streamed answer when the stream ends or the client leaves (Drop), like the extractor
/// piped in front of the client in Node.
struct UsageTap {
    sb: Arc<Sb>,
    x: UsageExtractor,
    account: String,
    cwd: Option<String>,
    via: Option<String>,
    /// The request body, for the session monitor (only when it is on and the body is under 2 MB).
    body: Option<Bytes>,
}

impl Drop for UsageTap {
    fn drop(&mut self) {
        if let Some(b) = self.body.take() {
            self.sb.monitor_record(&b, self.cwd.as_deref(), &self.account, self.x.input + self.x.cache_read + self.x.cache_creation, self.x.output);
        }
        let x = &self.x;
        let billable = x.input + x.output + x.cache_read + x.cache_creation;
        if billable == 0.0 {
            return;
        }
        let row = RecentUsage {
            ts: now_ms(),
            input: x.input,
            output: x.output,
            cache_read: x.cache_read,
            cache_creation: x.cache_creation,
            model: x.model.clone(),
            account: self.account.clone(),
            cwd: self.cwd.take(),
            via: self.via.take(),
            claimed: false,
        };
        // Una risposta finita dopo il passaggio del posto: il consumo lo attribuisce il successore.
        if crate::handover::frozen() {
            self.sb.leave_usage(&row);
            return;
        }
        let mut g = self.sb.lock();
        g.recent_usage.push(row);
        let over = g.recent_usage.len().saturating_sub(super::usage::RECENT_USAGE_MAX);
        g.recent_usage.drain(..over);
    }
}

/// (account, caller cwd, who declared it, body for the monitor).
type Tap = (String, Option<String>, Option<String>, Option<Bytes>);

fn stream_response(sb: &Arc<Sb>, status: u16, headers: &reqwest::header::HeaderMap, head: Vec<Bytes>, rest: Option<ByteStream>, tap: Option<Tap>) -> Response<Body> {
    let tap = tap.map(|(account, cwd, via, body)| Arc::new(Mutex::new(UsageTap { sb: sb.clone(), x: UsageExtractor::default(), account, cwd, via, body })));
    let head_stream = futures_util::stream::iter(head.into_iter().map(Ok::<Bytes, reqwest::Error>));
    let body_stream: ByteStream = match rest {
        Some(r) => Box::new(head_stream.chain(r)),
        None => Box::new(head_stream),
    };
    let mapped = body_stream.map(move |c| {
        if let (Ok(b), Some(t)) = (&c, &tap) {
            if let Ok(mut t) = t.lock() {
                t.x.feed(b);
            }
        }
        c
    });
    let mut r = Response::new(Body::from_stream(mapped));
    *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    copy_headers(headers, r.headers_mut(), false);
    r
}

pub fn buffered_pub(status: u16, headers: &reqwest::header::HeaderMap, body: Bytes) -> Response<Body> {
    buffered(status, headers, body)
}

/// An upstream answer streamed back as it is, no usage tap.
pub fn stream_plain(status: u16, headers: &reqwest::header::HeaderMap, res: reqwest::Response) -> Response<Body> {
    let mut r = Response::new(Body::from_stream(res.bytes_stream()));
    *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    copy_headers(headers, r.headers_mut(), false);
    r
}

/// Releases the balance slot when the answer has been streamed (or the client left).
struct SlotGuard {
    sb: Arc<Sb>,
    name: String,
}

impl Drop for SlotGuard {
    fn drop(&mut self) {
        self.sb.balance.release(&self.name);
    }
}

fn with_guard(r: Response<Body>, guard: SlotGuard) -> Response<Body> {
    let (parts, body) = r.into_parts();
    let s = body.into_data_stream().map(move |c| {
        let _keep = &guard;
        c
    });
    Response::from_parts(parts, Body::from_stream(s))
}

/// The answer of a translated OpenAI request, translated back: SSE frame by frame, JSON whole.
async fn openai_back(r: Response<Body>, stream: bool, model: Value) -> Response<Body> {
    if !r.status().is_success() {
        return r;
    }
    let (mut parts, body) = r.into_parts();
    parts.headers.remove("content-length");
    parts.headers.remove("content-encoding");
    if stream {
        let mut t = super::openai::SseTranslator::new(model);
        let s = body.into_data_stream().map(move |c| c.map(|b| Bytes::from(t.feed(&b))));
        parts.headers.insert("content-type", HeaderValue::from_static("text/event-stream"));
        return Response::from_parts(parts, Body::from_stream(s));
    }
    let b = axum::body::to_bytes(body, MAX_BODY_SIZE).await.unwrap_or_default();
    let out = match serde_json::from_slice::<Value>(&b) {
        Ok(v) => Bytes::from(super::openai::messages_to_openai(&v).to_string()),
        Err(_) => b,
    };
    parts.headers.insert("content-type", HeaderValue::from_static("application/json"));
    Response::from_parts(parts, Body::from(out))
}

fn is_sse(h: &reqwest::header::HeaderMap) -> bool {
    h.get("content-type").and_then(|v| v.to_str().ok()).is_some_and(|v| v.contains("text/event-stream"))
}

impl Sb {
    pub async fn forward_raw(&self, method: &Method, url: &str, headers: &[(String, String)], body: &Bytes) -> reqwest::Result<reqwest::Response> {
        self.forward(method, url, headers, body, PROXY_TIMEOUT).await
    }

    /// The session monitor: one completed request, when `sessionMonitor` is on.
    pub fn monitor_record(&self, body: &Bytes, cwd: Option<&str>, account: &str, input: f64, output: f64) {
        if !self.setting_bool("sessionMonitor") || body.len() > SESSION_BODY_MAX {
            return;
        }
        let Ok(v) = serde_json::from_slice::<Value>(body) else { return };
        // extractCwd: without a declared directory the session is named after the first 200 chars of the system
        // prompt, and has no repo or branch.
        let (cwd, real) = match cwd {
            Some(c) => (c.to_string(), true),
            None => {
                let units: Vec<u16> = texts_of(v.get("system").unwrap_or(&Value::Null)).join(" ").encode_utf16().take(200).collect();
                let sys = String::from_utf16_lossy(&units);
                (format!("_sys_{}", super::monitor::fnv1a(&sys)), false)
            }
        };
        let repo = if real { cwd.rsplit('/').find(|x| !x.is_empty()).unwrap_or("").to_string() } else { String::new() };
        let branch = if !real || cwd.is_empty() || cwd.contains(['"', '$', '`', '\\']) {
            String::new()
        } else {
            std::process::Command::new("git").args(["-C", &cwd, "rev-parse", "--abbrev-ref", "HEAD"]).output().ok().filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default()
        };
        let evicted = self.lock().monitor.record(&v, &cwd, account, &repo, &branch, input, output, now_ms());
        if evicted {
            self.save_session_history();
        }
    }

    /// Tokens of the accounts whose allowance for this model is paused; one request every 10 minutes is let
    /// through to test a paused account (a 2xx for that model lifts the pause).
    fn blocked_for_model(&self, accounts: &[Account], key: &str) -> HashSet<String> {
        let now = now_ms();
        let mut out = HashSet::new();
        if key.is_empty() {
            return out;
        }
        let mut probes = Vec::new();
        {
            let mut g = self.lock();
            let names = g.model_blocks.blocked_names(key, now);
            for a in accounts.iter().filter(|a| names.contains(&a.name)) {
                if g.model_blocks.probe_due(&a.name, key, now) {
                    g.model_blocks.mark_probe(&a.name, key, now);
                    probes.push(a.display().to_string());
                    continue;
                }
                out.insert(a.token.clone());
            }
        }
        for p in probes {
            self.log("model", &format!("{p}: trying {key} again"));
        }
        out
    }

    fn lift_model_limit(&self, name: &str, label: &str, key: &str) {
        if key.is_empty() || !self.lock().model_blocks.clear(name, key) {
            return;
        }
        self.save_model_blocks();
        self.log_event("model-recovered", json!({"account": label, "model": key}));
        self.log("model", &format!("{label}: {key} answered again - pause lifted"));
    }

    async fn forward(&self, method: &Method, url: &str, headers: &[(String, String)], body: &Bytes, timeout: Duration) -> reqwest::Result<reqwest::Response> {
        let full = format!("{}{}", self.cfg.upstream.trim_end_matches('/'), url);
        let m = reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::POST);
        let gz: Option<Bytes> = should_gzip(&self.cfg.upstream, url, headers, body).then(|| gzip_body(body)).flatten().map(Into::into);
        let build = |client: &reqwest::Client| {
            let mut rb = client.request(m.clone(), full.as_str()).timeout(timeout);
            for (k, v) in headers {
                if k == "content-length" {
                    continue;
                }
                rb = rb.header(k.as_str(), v.as_str());
            }
            match &gz {
                _ if body.is_empty() => rb,
                Some(gz) => rb.header("content-encoding", "gzip").body(gz.clone()),
                None => rb.body(body.clone()),
            }
        };
        let (res, switched) = self.route.send(build).await;
        if switched == super::route::Switched::ToAlt {
            self.log("network", "Direct way to Anthropic does not open: going through the fallback proxy");
        }
        res
    }

    /// updateAccountState of dashboard.mjs: in-memory reading, persisted reading, history.
    pub fn update_account_state(&self, token: &str, name: &str, h: &Headers, raw: Option<&Headers>, preserve: bool) {
        let now = now_ms();
        let fp = acct::fingerprint(token);
        let mut g = self.lock();
        g.sm.update(token, name, h, raw, preserve, None, now);
        if acct::LIMIT_HEADERS.iter().any(|k| h.contains_key(*k)) {
            g.rate_headers.insert(token.to_string(), (h.iter().filter(|(k, _)| k.starts_with("anthropic-ratelimit-unified")).map(|(k, v)| (k.clone(), v.clone())).collect(), now));
        }
        let keys = ["anthropic-ratelimit-unified-5h-utilization", "anthropic-ratelimit-unified-7d-utilization", "anthropic-ratelimit-unified-5h-reset", "anthropic-ratelimit-unified-7d-reset"];
        if !keys.iter().any(|k| h.contains_key(*k)) {
            return;
        }
        let known = g.persisted.get(&fp).cloned().unwrap_or(json!({}));
        let kf = |k: &str| known.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0);
        let keep = |key: &str, prev: f64| h.get(key).map(|v| v.trim().parse::<f64>().unwrap_or(0.0)).unwrap_or(prev);
        let no_five = g.sm.get(token).is_some_and(|s| s.no_five_hour);
        let u5h = if no_five { 0.0 } else { keep(keys[0], kf("utilization5h")) };
        let u7d = keep(keys[1], kf("utilization7d"));
        let r7 = keep(keys[3], kf("resetAt7d"));
        let r5 = if no_five { 0.0 } else { keep(keys[2], kf("resetAt")) };
        let jump = 3600.0;
        let prev5 = kf("resetAt");
        let last5 = g.hist5.get(&fp).last().map(|s| s.u5h).unwrap_or(u5h);
        if r5 > prev5 + jump && prev5 > 0.0 && u5h < last5 {
            g.hist5.load(&fp, vec![], now);
        }
        let prev7 = kf("resetAt7d");
        let last7 = g.hist7.get(&fp).last().map(|s| s.u7d).unwrap_or(u7d);
        if r7 > prev7 + jump && prev7 > 0.0 && u7d < last7 {
            g.hist7.load(&fp, vec![], now);
        }
        g.hist5.record(&fp, u5h, u7d, now);
        g.hist7.record(&fp, u5h, u7d, now);
        let st = g.sm.get(token).cloned().unwrap_or_default();
        let read_at = if acct::is_reading(h) { now } else { kf("updatedAt") };
        update_persisted(
            &mut g,
            &fp,
            &json!({"updatedAt": num(read_at), "utilization5h": num(u5h), "utilization7d": num(u7d), "resetAt": num(r5), "resetAt7d": num(r7), "noFiveHour": no_five,
                    "limited": st.limited, "retryAfter": num(st.retry_after), "blockKind": st.block_kind}),
        );
        drop(g);
        self.save_persisted();
        self.save_history();
    }

    pub(super) fn mark_limited(&self, token: &str, name: &str, retry_sec: f64, kind: &str) {
        let now = now_ms();
        let mut g = self.lock();
        g.sm.mark_limited(token, name, retry_sec, Some(kind), now);
        let st = g.sm.get(token).cloned().unwrap_or_default();
        let fp = acct::fingerprint(token);
        update_persisted(&mut g, &fp, &json!({"limited": true, "retryAfter": num(st.retry_after), "blockKind": st.block_kind}));
        drop(g);
        self.save_persisted();
    }

    /// The first moment any account frees up again (epoch seconds), from the live state and, failing that, the
    /// persisted one. `None` when nothing publishes a reset.
    pub fn earliest_reset_secs(&self) -> Option<f64> {
        let now = now_ms();
        let g = self.lock();
        if let Some(e) = acct::earliest_reset(&g.sm, now) {
            return Some(e);
        }
        let now_sec = (now / 1000.0).floor();
        let mut earliest = f64::INFINITY;
        for ps in g.persisted.values() {
            for k in ["resetAt", "resetAt7d"] {
                let r = ps.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0);
                if r != 0.0 && r > now_sec && r < earliest {
                    earliest = r;
                }
            }
        }
        earliest.is_finite().then_some(earliest)
    }

    pub fn earliest_reset_text(&self) -> String {
        self.earliest_reset_secs().map(acct::hhmm_local).unwrap_or_else(|| "unknown".into())
    }

    fn pick_next(&self, tried: &HashSet<String>, any_untried: bool) -> Option<Account> {
        let accounts = self.accounts();
        let now = now_ms();
        let g = self.lock();
        let best = acct::pick_best(&accounts, &g.sm, tried, now);
        if best.is_some() || !any_untried {
            return best;
        }
        let failures = &g.refresh_failures;
        let alive: Vec<Account> = accounts
            .into_iter()
            .filter(|a| !failures.get(&a.name).is_some_and(|f| f.get("invalidGrant").and_then(|x| x.as_bool()).unwrap_or(false) && a.expires_at != 0.0 && a.expires_at <= now))
            .collect();
        acct::pick_any_untried(&alive, tried, Some(&g.sm), now)
    }

    /// No subscription is left for this request: API key, then the reserve, then the 429 that carries the reset time.
    async fn exhausted(self: &Arc<Self>, req: &Req, api_body: &Bytes, compat: bool, total: usize) -> Response<Body> {
        // Il giro sugli abbonamenti è finito tutto in 429 (succede quando un account sembrava libero, per
        // esempio subito dopo il rinnovo del token): prima del 429 si provano le chiavi API, come quando
        // nessun account è selezionabile. Senza questo le chat di Topics morivano in 429 col credito ancora lì (09/12).
        if !compat {
            if let Some(r) = self.api_fallback(&req.method, &req.url, &req.headers, api_body).await {
                return tag(r, "api-fallback-after-429");
            }
        }
        // The accounts tried were the free ones: if one is held back only by our cap, ask for it (reserve.rs).
        if self.reserve_confirmed_until() == 0.0 {
            let reserve = self.reserve_accounts(&self.accounts());
            if !reserve.is_empty() {
                return self.reserve_stop(&reserve);
            }
        }
        err(429, "rate_limit_error", &format!("All {total} accounts rate limited. Earliest reset: {}", self.earliest_reset_text()))
    }

    /// Another account is only waiting for its usage window: the request is out of quota, whatever this one answered.
    fn others_wait_for_quota(&self, token: &str) -> bool {
        let accounts = self.accounts();
        let now = now_ms();
        let g = self.lock();
        accounts.iter().filter(|a| a.token != token).any(|a| {
            g.sm.get(&a.token).is_some_and(|s| s.limited && s.retry_after > now && !matches!(s.block_kind.as_deref(), Some("billing" | "permission")))
        })
    }

    /// An automatic switch. The request goes out with the chosen account either way; the active login is left alone
    /// while a failed write is still recent.
    fn switch_to(&self, a: &Account, why: &str) {
        if self.login.held_off() {
            return;
        }
        if let Err(e) = self.write_active(&a.creds) {
            self.log("warn", &format!("Active credentials write failed during {why} switch: {e}"));
        }
        self.invalidate_accounts();
    }

    /// _smartPassthrough / _passthroughFallback: forward with the caller's own credentials. An empty-body 400 is tried
    /// once with the freshest active token, then turned into a 401 so the client re-authenticates.
    async fn passthrough(&self, req: &Req, body: &Bytes, reason: &str, fallback: bool) -> Option<Response<Body>> {
        let fwd = passthrough_headers(&req.headers);
        if fallback {
            self.log("fallback", &format!("Proxy recovery exhausted ({reason}) - passthrough with original auth"));
        }
        let timeout = if fallback { Duration::from_secs(15) } else { PROXY_TIMEOUT };
        let res = match self.forward(&req.method, &req.url, &fwd, body, timeout).await {
            Ok(r) => r,
            Err(e) => {
                self.log("error", &format!("Passthrough failed ({reason}): {e}"));
                if fallback {
                    let n = {
                        let mut g = self.lock();
                        g.consecutive_exhausted += 1;
                        g.consecutive_exhausted
                    };
                    if n >= CIRCUIT_OPEN_THRESHOLD {
                        self.open_circuit(&format!("{n} consecutive failures"));
                    }
                    return None;
                }
                return Some(err(502, "proxy_error", &format!("Passthrough error: {e}")));
            }
        };
        let status = res.status().as_u16();
        let headers = res.headers().clone();
        let buf = drain(res).await;
        if status == 400 && buf.is_empty() {
            self.login.expire();
            let fresh = self.active_token();
            let current = get(&fwd, "authorization").map(|a| a.trim_start_matches("Bearer ").trim_start_matches("bearer ").to_string());
            if let Some(fresh) = fresh.filter(|f| Some(f) != current.as_ref()) {
                let mut retry = fwd.clone();
                set(&mut retry, "authorization", format!("Bearer {fresh}"));
                if let Ok(r2) = self.forward(&req.method, &req.url, &retry, body, Duration::from_secs(15)).await {
                    let st2 = r2.status().as_u16();
                    let h2 = r2.headers().clone();
                    let b2 = drain(r2).await;
                    if !(st2 == 400 && b2.is_empty()) {
                        self.note_passthrough_ok(st2);
                        return Some(tag(buffered(st2, &h2, b2), &format!("passthrough:{reason}:retry")));
                    }
                }
            }
            self.lock().consecutive_exhausted = 0;
            return Some(err(401, "authentication_error", "Token expired (proxy: empty-body 400 converted to 401)"));
        }
        self.note_passthrough_ok(status);
        Some(tag(buffered(status, &headers, buf), &format!("passthrough:{reason}")))
    }

    fn note_passthrough_ok(&self, status: u16) {
        let mut g = self.lock();
        g.consecutive_exhausted = 0;
        if status < 400 {
            g.consecutive_400s = 0;
        }
    }

    fn with_reserve_notice(&self, url: &str, body: Bytes, accounts: &[Account]) -> Bytes {
        let reserve: Vec<&Account> = accounts.iter().filter(|a| a.cap_softened).collect();
        if reserve.is_empty() || !url.contains("/v1/messages") || body.is_empty() {
            return body;
        }
        let Ok(parsed) = serde_json::from_slice::<Value>(&body) else { return body };
        let Some(session) = parsed.pointer("/metadata/user_id").and_then(|s| s.as_str()).map(String::from) else { return body };
        if !parsed.get("tools").and_then(|t| t.as_array()).is_some_and(|t| !t.is_empty()) {
            return body;
        }
        static SENT: Mutex<Option<HashSet<String>>> = Mutex::new(None);
        let mut sent = SENT.lock().unwrap_or_else(|p| p.into_inner());
        let set = sent.get_or_insert_with(HashSet::new);
        if set.contains(&session) {
            return body;
        }
        let names = reserve.iter().map(|a| a.display().to_string()).collect::<Vec<_>>().join(", ");
        // allow-italian: the notice text is switchboard's own, sent to the model verbatim
        let text = format!("Quota Claude: gli altri account sono fermi, si lavora sulla riserva di {names}. Il primo azzeramento noto: {}. Se questo lavoro non è urgente, rallenta o rimandalo; altrimenti continua.", self.earliest_reset_text());
        let Some(n) = append_session_notice(&parsed, &text) else { return body };
        set.insert(session);
        Bytes::from(serde_json::to_vec(&n).unwrap_or_default())
    }

    pub async fn handle_proxy(self: &Arc<Sb>, method: Method, url: String, headers: HeaderMap, body: Body) -> Response<Body> {
        if method == Method::GET && url == "/health" {
            let open = self.is_circuit_open();
            let n = self.accounts().len();
            let active = self.active_token().is_some();
            let ex = self.lock().consecutive_exhausted;
            return json_response(200, json!({"status": if open { "passthrough" } else { "ok" }, "accounts": n, "activeToken": if active { "present" } else { "missing" }, "circuitBreaker": if open { "open" } else { "closed" }, "consecutiveExhausted": ex}));
        }
        let body = match axum::body::to_bytes(body, MAX_BODY_SIZE).await {
            Ok(b) => b,
            Err(_) => return json_response(413, json!({"error": format!("Request body too large (max {}MB)", MAX_BODY_SIZE / 1024 / 1024)})),
        };
        let mut req = Req { method, url, headers: header_map_to_headers(&headers) };
        let mut body = body;
        // An OpenAI caller cannot carry the Claude Code identity: onto the Messages wire, and back on the way out.
        let mut compat: Option<(bool, Value)> = None;
        if super::openai::is_openai_route(&req.url) && !body.is_empty() {
            if let Some(t) = serde_json::from_slice::<Value>(&body).ok().and_then(|p| super::openai::openai_to_messages(&p)) {
                compat = Some((t.get("stream").and_then(|s| s.as_bool()).unwrap_or(false), t.get("model").cloned().unwrap_or(Value::Null)));
                body = Bytes::from(t.to_string());
                req.url = "/v1/messages".into();
                if get(&req.headers, "anthropic-version").is_none() {
                    req.headers.push(("anthropic-version".into(), "2023-06-01".into()));
                }
            }
        }
        let balance = self.setting_str("rotationStrategy") == "balance";
        let serial = !balance && self.setting_bool("serializeRequests");
        let delay = Duration::from_millis(self.setting_num("serializeDelayMs").max(0.0) as u64);
        let Ok(ticket) = self.serial.enter(serial, delay).await else {
            return err(503, "overloaded_error", "Switchboard queue timeout (120s)");
        };
        {
            self.lock().inflight += 1;
        }
        let (out, slot) = self.proxy_inner(&req, body, compat.is_some()).await;
        {
            self.lock().inflight -= 1;
        }
        drop(ticket);
        let out = match slot {
            Some(name) => with_guard(out, SlotGuard { sb: self.clone(), name }),
            None => out,
        };
        match compat {
            Some((stream, model)) => openai_back(out, stream, model).await,
            None => out,
        }
    }

    /// The response, and the balance slot it holds (released when the answer has been streamed).
    async fn proxy_inner(self: &Arc<Sb>, req: &Req, body: Bytes, compat: bool) -> (Response<Body>, Option<String>) {
        let mut slot: Option<String> = None;
        let r = self.proxy_core(req, body, compat, &mut slot).await;
        let r = self.credit_400_to_429(req, r).await;
        (r, slot)
    }

    /// L'unica uscita di ogni risposta dell'API: un 400 «credit balance» non arriva mai al client, che lo legge come
    /// richiesta sbagliata e fa morire il turno (card 072acb1b; b77840ee curava solo due rami e il 21/11 ne uscivano
    /// ancora da altri, senza log). Diventa il 429 degli abbonamenti, col reset, che il client sa aspettare.
    async fn credit_400_to_429(&self, req: &Req, r: Response<Body>) -> Response<Body> {
        if r.status() != StatusCode::BAD_REQUEST || !super::apikey::is_api_route(&req.url) {
            return r;
        }
        let (parts, body) = r.into_parts();
        let Ok(bytes) = axum::body::to_bytes(body, CREDIT_GUARD_MAX_BODY).await else {
            // un 400 oltre il limite non è un messaggio di credito, ma il corpo è già consumato
            return err(400, "invalid_request_error", "Upstream 400 with an oversized body");
        };
        if !is_billing_error_body(&bytes) {
            return Response::from_parts(parts, Body::from(bytes));
        }
        let branch = parts.extensions.get::<Branch>().map(|b| b.0.as_str()).unwrap_or("untagged").to_string();
        let secs = self.earliest_reset_secs().map(|e| (e - now_ms() / 1000.0).ceil().max(1.0) as u64).unwrap_or(60);
        let msg = format!("Subscriptions and API credit are exhausted. Service resumes at {}.", self.earliest_reset_text());
        self.log("credit", &format!("400 credit-balance converted to 429 (branch {branch}, retry-after {secs}s)"));
        self.log_event("credit-400-to-429", json!({"branch": branch}));
        let mut out = err(429, "rate_limit_error", &msg);
        if let Ok(v) = HeaderValue::from_str(&secs.to_string()) {
            out.headers_mut().insert("retry-after", v);
        }
        out
    }

    async fn proxy_core(self: &Arc<Sb>, req: &Req, body: Bytes, compat: bool, slot: &mut Option<String>) -> Response<Body> {
        if !self.setting_bool("proxyEnabled") {
            return self.passthrough(req, &body, "proxy-disabled", false).await.unwrap_or_else(|| err(502, "proxy_error", "Passthrough error"));
        }
        if self.is_circuit_open() {
            self.log("circuit", "Circuit breaker open - smart passthrough");
            return self.passthrough(req, &body, "circuit-breaker", false).await.unwrap_or_else(|| err(502, "proxy_error", "Passthrough error"));
        }
        let api_body = body.clone();
        // Card di Topics prima sui crediti API (file `topics-api-first` nella cartella di stato, 09/12): gli
        // abbonamenti restano a chi lavora a mano. Se nessuna chiave serve, si torna al percorso normale.
        if !compat && super::apikey::is_topics_engine(&req.headers) && self.cfg.state.join("topics-api-first").exists() {
            if let Some(r) = self.api_fallback(&req.method, &req.url, &req.headers, &api_body).await {
                return tag(r, "api-first");
            }
        }
        let body = ensure_identity(&req.url, body);
        let model_key = super::models::request_model_key(&body, get(&req.headers, "anthropic-beta").unwrap_or(""));
        // A login just made with Claude Code's /login is saved before the accounts are read (not in a 400 spiral).
        if self.lock().consecutive_400s < 3 {
            self.discover_account(None);
        }
        let mut all = self.accounts();
        // The reserve asks first (reserve.rs): an account held back only by our own cap is not spent, and no paid
        // key is either, until the user confirms. Without this the request fell to the API keys and died on
        // "credit balance is too low" with 5% of the week still there (15/11).
        if !self.any_selectable_for(&model_key) && self.reserve_confirmed_until() == 0.0 {
            let reserve = self.reserve_accounts(&all);
            if !reserve.is_empty() && super::apikey::is_api_route(&req.url) {
                return self.reserve_stop(&reserve);
            }
        }
        // API keys only when no OAuth account can serve this request (OpenAI-translated requests stay on OAuth).
        if !compat && !self.any_selectable_for(&model_key) {
            if let Some(r) = self.api_fallback(&req.method, &req.url, &req.headers, &api_body).await {
                return tag(r, "api-fallback");
            }
        }
        let body = self.with_reserve_notice(&req.url, body, &all);
        let started = now_ms();
        let mut deadline = started + REQUEST_DEADLINE_MS;
        let mut refresh_attempted: HashSet<String> = HashSet::new();
        if all.is_empty() {
            self.log("error", "No accounts configured - trying passthrough");
            if let Some(r) = self.passthrough(req, &body, "no-accounts", true).await {
                return r;
            }
            return err(502, "proxy_error", "No accounts configured. Run: switchboard add <name>");
        }
        let max_attempts = all.len() + 2;
        let mut tried: HashSet<String> = self.blocked_for_model(&all, &model_key);
        if !tried.is_empty() && all.iter().all(|a| tried.contains(&a.token)) {
            let back = { let g = self.lock(); all.iter().map(|a| g.model_blocks.until(&a.name, &model_key, now_ms())).filter(|u| *u > 0.0).fold(f64::INFINITY, f64::min) };
            let when = if back.is_finite() { acct::hhmm_local(back / 1000.0) } else { "unknown".into() };
            self.log("model", &format!("every account is paused for {model_key} until {when}"));
            return err(429, "rate_limit_error", &format!("{} is paused on every account until {when}. Other models still work.", super::models::model_label(&model_key)));
        }
        let mut bulk_refreshed = false;
        let mut billing_marked: HashSet<String> = HashSet::new();
        let mut token = self.active_token();
        let active_acct = token.as_ref().and_then(|t| all.iter().find(|a| &a.token == t).cloned());

        // Usage-cap hold: park the request while every account is held back by a cap or a limit.
        let hold_min = self.setting_num("usageCapHoldMin");
        if hold_min > 0.0 && !self.any_selectable() {
            let (capped, limited, earliest) = self.hold_outlook();
            let now = now_ms();
            if capped > 0 || earliest > now {
                let hold_ms = hold_min * 60_000.0;
                let until = (now + hold_ms).min(if earliest > 0.0 { earliest } else { now + hold_ms });
                self.log("cap", &format!("holding request - {capped} over cap, {limited} rate-limited"));
                self.log_event("cap-hold", json!({"capped": capped, "limited": limited, "until": num(until)}));
                let released = loop {
                    if self.any_selectable() {
                        break true;
                    }
                    // Una richiesta parcheggiata non ha ancora mandato un byte: la riprende il successore.
                    if crate::handover::retiring() {
                        return err(503, "overloaded_error", "Switchboard is restarting, retry");
                    }
                    let left = until - now_ms();
                    if left <= 0.0 {
                        break false;
                    }
                    let slice: f64 = if left > 30.0 * 60_000.0 { 60_000.0 } else if left > 5.0 * 60_000.0 { 15_000.0 } else { 5_000.0 };
                    tokio::time::sleep(Duration::from_millis(slice.min(left) as u64)).await;
                    self.invalidate_accounts();
                };
                deadline += now_ms() - now;
                if released {
                    self.invalidate_accounts();
                    all = self.accounts();
                } else {
                    let capped_now = self.capped_labels();
                    let detail = if capped_now.is_empty() {
                        format!("All {} accounts rate limited. Earliest reset: {}", all.len(), self.earliest_reset_text())
                    } else {
                        format!("Usage cap reached on {}. This is a Switchboard cap, not an Anthropic limit - raise or clear it in the dashboard.", capped_now.join(", "))
                    };
                    self.log_event("cap-exhausted", json!({"capped": capped_now}));
                    return err(429, "rate_limit_error", &detail);
                }
            }
        }

        let balance = self.setting_str("rotationStrategy") == "balance";
        if balance && self.setting_bool("autoSwitch") {
            let cap = self.setting_num("maxConcurrentPerAccount").max(1.0) as u32;
            let wait = self.setting_num("balanceWaitMs");
            let snap = || {
                let g = self.lock();
                (super::gate::StateManagerSnapshot(g.sm.clone()), now_ms())
            };
            match self.balance.acquire(&all, &snap, &tried, cap, wait).await {
                Some(s) => {
                    if s.overflow {
                        self.log_event("balance-overflow", json!({"account": s.account.display(), "cap": cap}));
                        self.log("balance", &format!("all accounts at cap ({cap}) - overflow onto {}", s.account.display()));
                    }
                    self.log("balance", &format!("-> {} ({}/{cap} in-flight)", s.account.display(), self.balance.get(&s.account.name)));
                    token = Some(s.account.token.clone());
                    *slot = Some(s.account.name.clone());
                }
                None => {
                    self.log_event("all-exhausted", json!({}));
                    return err(429, "rate_limit_error", &format!("All {} accounts rate limited. Earliest reset: {}", all.len(), self.earliest_reset_text()));
                }
            }
        } else if self.setting_bool("autoSwitch") {
            let pick = {
                let strategy = self.setting_str("rotationStrategy");
                let strategy = if strategy.is_empty() { "conserve".to_string() } else { strategy };
                let interval = self.setting_num("rotationIntervalMin");
                let g = self.lock();
                // A token paused for this model counts as unavailable: the picker moves off it.
                let cur = token.as_deref().filter(|t| !tried.contains(*t));
                acct::pick_by_strategy(&strategy, if interval > 0.0 { interval } else { 60.0 }, cur, g.last_rotation, &all, &g.sm, &tried, now_ms())
            };
            if let Some(p) = pick.account {
                let old = active_acct.as_ref().map(|a| a.display().to_string()).unwrap_or_else(|| "none".into());
                // With the write held off the active login stays behind: saying "switch" at every request would be noise.
                let same = active_acct.as_ref().is_some_and(|a| a.name == p.name) || self.login.held_off();
                let reason = if pick.rotated { self.setting_str("rotationStrategy") } else { "unavailable".into() };
                if !same {
                    self.log("proactive", &format!("{old} -> switch to {} ({reason})", p.display()));
                }
                self.switch_to(&p, "proactive");
                token = Some(p.token.clone());
                self.lock().last_rotation = now_ms();
                if !same {
                    self.log_event("proactive-switch", json!({"from": old, "to": p.display(), "reason": reason}));
                }
            } else if token.is_none() {
                self.log("error", "No active account - trying passthrough");
                if let Some(r) = self.passthrough(req, &body, "no-active-account", true).await {
                    return r;
                }
                return err(502, "proxy_error", "No active account in keychain");
            }
        }
        let Some(mut token) = token else {
            if let Some(r) = self.passthrough(req, &body, "no-active-token", true).await {
                return r;
            }
            return err(502, "proxy_error", "No active token available - check keychain access");
        };

        // Preflight: an expired token is refreshed before the request goes out.
        if let Some(pre) = all.iter().find(|a| a.token == token).cloned() {
            if pre.expires_at != 0.0 && pre.expires_at < now_ms() && now_ms() <= deadline {
                let n = pre.display().to_string();
                let r = self.refresh_account(&pre.name, false, Some(&pre.token)).await;
                if r.ok && r.skipped {
                    self.log("refresh-preflight", &format!("{n}: skipped, will allow 401 retry"));
                } else {
                    refresh_attempted.insert(n.clone());
                    if r.ok {
                        self.invalidate_accounts();
                        all = self.accounts();
                        if let Some(fresh) = all.iter().find(|a| a.name == pre.name) {
                            token = fresh.token.clone();
                            let _ = self.write_active(&fresh.creds);
                        }
                    }
                }
            }
        }

        let mut overload_retries = 0usize;
        let mut attempt = 0usize;
        while attempt < max_attempts + overload_retries {
            if attempt > 0 && now_ms() > deadline {
                self.log("deadline", &format!("Request deadline exceeded after {attempt} attempts - trying passthrough"));
                if let Some(r) = self.passthrough(req, &body, "deadline-exceeded", true).await {
                    return r;
                }
                return err(504, "timeout_error", &format!("Proxy request deadline exceeded ({}s). All token refreshes may have timed out.", REQUEST_DEADLINE_MS / 1000.0));
            }
            attempt += 1;
            tried.insert(token.clone());
            let acct = all.iter().find(|a| a.token == token).cloned();
            let name = acct.as_ref().map(|a| a.display().to_string()).unwrap_or_else(|| "unknown".into());
            let headers = build_forward_headers(&req.headers, &token);
            // Freno: con la rete giù non si apre nessuna connessione, si risponde 503 con l'attesa vera.
            if let Some(wait) = self.upstream.admit(now_ms()) {
                return unreachable_503(wait);
            }
            let res = match self.forward(&req.method, &req.url, &headers, &body, PROXY_TIMEOUT).await {
                Ok(r) => Ok(r),
                // un solo ritentativo, e solo se la rete andava: dopo il primo errore decide il freno
                // Any failure before a response gets one retry while the network was fine, not only connect errors:
                // a pooled connection the far end (or a router) already dropped fails as "error sending request"
                // without being a connect error, and answering 503 straight away turned those into failed turns.
                Err(e) if !e.is_timeout() && self.upstream.streak() == 0 => {
                    self.log("retry", &format!("Network error on {name} ({}), retrying once in 1s...", error_chain(&e)));
                    tokio::time::sleep(Duration::from_millis(1_000)).await;
                    self.forward(&req.method, &req.url, &headers, &body, PROXY_TIMEOUT).await
                }
                Err(e) => Err(e),
            };
            let res = match res {
                Ok(r) => {
                    let had = self.upstream.ok();
                    if had > 0 {
                        self.log("network", &format!("Upstream reachable again after {had} network errors in a row"));
                    }
                    r
                }
                Err(e) => {
                    let (streak, wait) = if e.is_connect() || e.is_timeout() { self.upstream.failed(now_ms()) } else { (0, 1_000.0) };
                    self.log("error", &format!("Upstream network error on {name}; retaining Switchboard routing ({}); errors in a row {streak}, next try in {:.1}s", error_chain(&e), wait / 1000.0));
                    return unreachable_503(wait);
                }
            };
            let status = res.status().as_u16();
            let rh = res.headers().clone();
            let lh = lower_headers(&rh);

            if status == 429 {
                let retry_after = super::parse_int(lh.get("retry-after").map(|s| s.as_str()).unwrap_or("0")).unwrap_or(0.0);
                let st = self.lock().sm.get(&token).cloned();
                let age = st.as_ref().filter(|s| s.updated_at != 0.0).map(|s| now_ms() - s.updated_at).unwrap_or(f64::INFINITY);
                let util = st.as_ref().map(|s| s.utilization5h.max(s.utilization7d)).unwrap_or(0.0);
                let exhausted = age < 5.0 * 60_000.0 && util >= 0.95;
                let transient = retry_after < 60.0 && !exhausted;
                let per_model = !model_key.is_empty() && super::models::is_per_model_429(retry_after, &lh, st.as_ref(), now_ms());
                if per_model {
                    let acct_name = acct.as_ref().map(|a| a.name.clone()).unwrap_or_default();
                    self.lock().model_blocks.mark(&acct_name, &model_key, retry_after, now_ms());
                    self.save_model_blocks();
                    self.log_event("model-limited", json!({"account": name, "model": model_key, "retryAfter": num(retry_after)}));
                    self.log("model", &format!("{name} -> 429 on {model_key} (retry-after {retry_after}s), other models keep the account"));
                    drain(res).await;
                    if let Some(next) = self.pick_next(&tried, true) {
                        self.switch_slot(slot, &next);
                        if slot.is_none() {
                            self.switch_to(&next, "429-model");
                        }
                        token = next.token.clone();
                        self.log_event("auto-switch", json!({"from": name, "to": next.display(), "reason": "429-model"}));
                        continue;
                    }
                    return err(429, "rate_limit_error", &format!("{} is paused on every account. Other models still work.", super::models::model_label(&model_key)));
                }
                if transient && slot.is_some() {
                    let acct_name = acct.as_ref().map(|a| a.name.clone()).unwrap_or_default();
                    self.balance.cool_down(&acct_name, retry_after.max(3.0), now_ms());
                    self.log_event("balance-cooldown", json!({"account": name, "retryAfter": num(retry_after)}));
                    self.log("balance", &format!("{name} -> 429 transient (retry-after {retry_after}s) - backing off, switching account"));
                    let mut skip = tried.clone();
                    let now = now_ms();
                    skip.extend(all.iter().filter(|a| self.balance.cooling(&a.name, now)).map(|a| a.token.clone()));
                    if let Some(next) = self.pick_next(&skip, false) {
                        drain(res).await;
                        self.switch_slot(slot, &next);
                        token = next.token.clone();
                        continue;
                    }
                    self.log("balance", "  -> all accounts cooling (transient) - passing upstream 429 through");
                }
                if !transient {
                    let eff = if retry_after > 0.0 { retry_after } else { acct::hold_after_429(st.as_ref(), now_ms() / 1000.0) };
                    self.mark_limited(&token, &name, eff, "model");
                    self.log_event("rate-limited", json!({"account": name, "retryAfter": num(eff)}));
                }
                self.log("switch", &format!("{name} -> 429 {} (retry-after: {retry_after}s)", if transient { "transient" } else { "rate limited" }));
                if !self.setting_bool("autoSwitch") || transient {
                    let rest = res.bytes_stream();
                    return stream_response(self, status, &rh, vec![], Some(Box::new(rest)), None);
                }
                drain(res).await;
                if let Some(next) = self.pick_next(&tried, true) {
                    self.log("switch", &format!("  -> switching to {}", next.display()));
                    self.switch_slot(slot, &next);
                    self.switch_to(&next, "429");
                    token = next.token.clone();
                    self.log_event("auto-switch", json!({"from": name, "to": next.display(), "reason": "429"}));
                    continue;
                }
                self.log("switch", "  -> all accounts exhausted, returning 429");
                self.log_event("all-exhausted", json!({}));
                return self.exhausted(req, &api_body, compat, all.len()).await;
            }

            if status == 401 {
                self.log("switch", &format!("{name} -> 401 auth error"));
                drain(res).await;
                if let Some(a) = &acct {
                    if !refresh_attempted.contains(&name) && now_ms() <= deadline {
                        refresh_attempted.insert(name.clone());
                        let r = self.refresh_account(&a.name, true, Some(&a.token)).await;
                        if r.ok && !r.skipped {
                            self.invalidate_accounts();
                            all = self.accounts();
                            if let Some(fresh) = all.iter().find(|x| x.name == a.name) {
                                if fresh.token != a.token {
                                    token = fresh.token.clone();
                                    tried.remove(&a.token);
                                    continue;
                                }
                            }
                        }
                    }
                }
                {
                    let mut g = self.lock();
                    g.sm.mark_expired(&token, &name, now_ms());
                }
                self.log_event("auth-expired", json!({"account": name}));
                if !self.setting_bool("autoSwitch") {
                    if let Some(r) = self.passthrough(req, &body, "401-autoswitch-off", true).await {
                        return r;
                    }
                    return err(401, "authentication_error", "Token expired");
                }
                if let Some(next) = self.pick_next(&tried, true) {
                    self.switch_to(&next, "401");
                    token = next.token.clone();
                    self.log_event("auto-switch", json!({"from": name, "to": next.display(), "reason": "401"}));
                    continue;
                }
                if let Some(r) = self.passthrough(req, &body, "all-401-expired", true).await {
                    return r;
                }
                return err(401, "authentication_error", "All account tokens are expired. Re-add accounts with: switchboard add <name>");
            }

            if status == 403 {
                let eb = drain(res).await;
                let reason = serde_json::from_slice::<Value>(&eb)
                    .ok()
                    .and_then(|p| p.pointer("/error/details/error_code").or_else(|| p.pointer("/error/message")).and_then(|x| x.as_str()).map(String::from))
                    .unwrap_or_else(|| "permission denied".into());
                self.log("switch", &format!("{name} -> 403 {reason}"));
                if super::api::is_billing_block(&eb) {
                    // A failed payment, not a permission: rechecked every 30 min, the record says what to pay.
                    self.mark_limited(&token, &name, super::api::BILLING_RECHECK_SEC, "billing");
                    if let Some(file) = acct.as_ref().map(|a| a.name.clone()) {
                        self.note_billing(&file);
                        tokio::spawn(self.clone().fill_billing(file, token.clone()));
                    }
                    self.log_event("billing-blocked", json!({"account": name, "reason": reason}));
                } else {
                    self.mark_limited(&token, &name, PERMISSION_BLOCK_SEC, "permission");
                    self.log_event("permission-blocked", json!({"account": name, "reason": reason}));
                }
                if self.setting_bool("autoSwitch") {
                    if let Some(next) = self.pick_next(&tried, true) {
                        self.switch_to(&next, "403");
                        token = next.token.clone();
                        self.log_event("auto-switch", json!({"from": name, "to": next.display(), "reason": "403"}));
                        continue;
                    }
                }
                // 22/12 22:53: five accounts out of quota and the sixth unpaid, tried last. Its 403 reached the clients, which
                // read a dead login instead of a wait with a time, and none of them resumed by itself.
                if self.others_wait_for_quota(&token) {
                    self.log("switch", "  -> the other accounts are out of quota, returning 429");
                    self.log_event("all-exhausted", json!({}));
                    return self.exhausted(req, &api_body, compat, all.len()).await;
                }
                let mut r = Response::new(Body::from(eb));
                *r.status_mut() = StatusCode::FORBIDDEN;
                r.headers_mut().insert("content-type", HeaderValue::from_static("application/json"));
                return r;
            }

            if status == 400 {
                let buf = drain(res).await;
                let text = String::from_utf8_lossy(&buf).trim().to_string();
                let parsed: Option<Value> = if text.is_empty() { None } else { serde_json::from_str(&text).ok() };
                let etype = parsed.as_ref().and_then(|p| p.pointer("/error/type").or_else(|| p.get("type")).and_then(|t| t.as_str()).map(String::from));
                let emsg = parsed.as_ref().and_then(|p| p.pointer("/error/message").and_then(|m| m.as_str()).map(String::from)).unwrap_or_default();
                let auth_like = text.is_empty() || parsed.is_none() || matches!(etype.as_deref(), Some("authentication_error") | Some("permission_error")) || looks_like_auth_message(&emsg);
                let billing = is_billing_error(&emsg);
                let invalid = etype.as_deref() == Some("invalid_request_error");
                if invalid && extra_usage_msg(&emsg) && request_has_reserved_tool(&body) {
                    self.log("config", &format!("{name} -> reserved mcp_* tool name caused ambiguous 400; passing through without failover"));
                    self.log_event("reserved-mcp-schema-error", json!({"account": name}));
                    return tag(buffered(400, &rh, buf), "status400:reserved-mcp-tool");
                }
                if invalid && extra_usage_msg(&emsg) && is_agent_request(&body, &self.cfg.agent_cwd_markers) {
                    let next = if self.setting_bool("autoSwitch") { self.pick_next(&tried, false) } else { None };
                    if let Some(next) = next {
                        token = next.token.clone();
                        self.log_event("agent-isolated-retry", json!({"from": name, "to": next.display()}));
                        continue;
                    }
                    self.log_event("agent-ambiguous-extra-usage", json!({"account": name}));
                    return tag(buffered(400, &rh, buf), "status400:agent-ambiguous-extra-usage");
                }
                if invalid && !auth_like && !billing {
                    self.log("info", &format!("{name} -> 400 invalid_request_error (passing through)"));
                    return tag(buffered(400, &rh, buf), "status400:invalid-request-passthrough");
                }
                if billing {
                    self.mark_limited(&token, &name, BILLING_COOLDOWN_SEC, "extra-usage");
                    billing_marked.insert(token.clone());
                }
                let n400 = {
                    let mut g = self.lock();
                    if g.consecutive_400s > 0 && now_ms() - g.consecutive_400s_at > 30_000.0 {
                        g.consecutive_400s = 0;
                    }
                    g.consecutive_400s += 1;
                    g.consecutive_400s_at = now_ms();
                    g.consecutive_400s
                };
                if n400 >= CIRCUIT_400_THRESHOLD {
                    self.open_circuit(&format!("{n400} consecutive 400 errors"));
                    return tag(buffered(400, &rh, buf), "status400:circuit-opened");
                }
                self.log_event("bad-request-400", json!({"account": name, "errorType": etype, "consecutive": n400}));
                if n400 >= 3 && !bulk_refreshed && now_ms() <= deadline && !billing {
                    bulk_refreshed = true;
                    let todo: Vec<Account> = all.iter().filter(|a| !refresh_attempted.contains(a.display())).cloned().collect();
                    for a in &todo {
                        refresh_attempted.insert(a.display().to_string());
                    }
                    let futs = todo.iter().map(|a| self.refresh_account(&a.name, true, Some(&a.token)));
                    futures_util::future::join_all(futs).await;
                    self.invalidate_accounts();
                    all = self.accounts();
                    if let Some(fresh) = acct.as_ref().and_then(|a| all.iter().find(|x| x.name == a.name)) {
                        if fresh.token != token {
                            token = fresh.token.clone();
                            tried.clear();
                            continue;
                        }
                    }
                }
                if let Some(a) = &acct {
                    if !refresh_attempted.contains(&name) && now_ms() <= deadline && !billing {
                        refresh_attempted.insert(name.clone());
                        let r = self.refresh_account(&a.name, true, Some(&a.token)).await;
                        if r.ok && !r.skipped {
                            self.invalidate_accounts();
                            all = self.accounts();
                            if let Some(fresh) = all.iter().find(|x| x.name == a.name) {
                                if fresh.token != a.token {
                                    token = fresh.token.clone();
                                    tried.remove(&a.token);
                                    continue;
                                }
                            }
                        }
                    }
                }
                if self.setting_bool("autoSwitch") {
                    if let Some(next) = self.pick_next(&tried, !billing) {
                        self.switch_to(&next, "400");
                        token = next.token.clone();
                        self.log_event("auto-switch", json!({"from": name, "to": next.display(), "reason": "400-error"}));
                        continue;
                    }
                }
                if billing {
                    return tag(buffered(400, &rh, buf), "status400:billing-no-next-account");
                }
                // Last resort, once per request: every path below returns.
                {
                    let minimal = vec![
                        ("host".to_string(), "api.anthropic.com".to_string()),
                        ("authorization".to_string(), format!("Bearer {token}")),
                        ("content-type".to_string(), get(&req.headers, "content-type").unwrap_or("application/json").to_string()),
                        ("anthropic-version".to_string(), get(&req.headers, "anthropic-version").unwrap_or("2023-06-01").to_string()),
                        ("anthropic-beta".to_string(), "oauth-2025-04-20".to_string()),
                    ];
                    if let Ok(r2) = self.forward(&req.method, &req.url, &minimal, &body, PROXY_TIMEOUT).await {
                        let s2 = r2.status().as_u16();
                        if !(400..500).contains(&s2) {
                            {
                                let mut g = self.lock();
                                g.consecutive_400s = 0;
                                for t in &billing_marked {
                                    g.sm.clear_billing_cooldown(t, now_ms());
                                }
                            }
                            let h2 = r2.headers().clone();
                            return stream_response(self, s2, &h2, vec![], Some(Box::new(r2.bytes_stream())), None);
                        }
                        drain(r2).await;
                    }
                }
                if let Some(r) = self.passthrough(req, &body, "all-400-strategies-exhausted", true).await {
                    return r;
                }
                if !text.is_empty() {
                    return tag(buffered(400, &rh, buf), "status400:last-resort-body");
                }
                return err(401, "authentication_error", "Token expired (proxy: empty-body 400 converted to 401 after all recovery strategies)");
            }

            if acct::is_retryable_upstream(status) {
                if overload_retries < acct::UPSTREAM_RETRY_BACKOFF_MS.len() && now_ms() <= deadline {
                    let wait = acct::UPSTREAM_RETRY_BACKOFF_MS[overload_retries];
                    overload_retries += 1;
                    self.log("retry", &format!("{name} -> upstream {status}, retrying same account in {wait}ms ({overload_retries}/3)"));
                    self.log_event("upstream-retry", json!({"account": name, "status": status, "attempt": overload_retries}));
                    drain(res).await;
                    tokio::time::sleep(Duration::from_millis(wait)).await;
                    continue;
                }
                let mut r = stream_response(self, status, &rh, vec![], Some(Box::new(res.bytes_stream())), None);
                if !r.headers().contains_key("retry-after") {
                    r.headers_mut().insert("retry-after", HeaderValue::from_static("5"));
                }
                return r;
            }

            let sse = is_sse(&rh);
            let (head, rest) = if (200..300).contains(&status) && sse {
                match peek_stream_head(res).await {
                    Peek::Retry(kind, head, rest) => {
                        if overload_retries < acct::UPSTREAM_RETRY_BACKOFF_MS.len() && now_ms() <= deadline {
                            let wait = acct::UPSTREAM_RETRY_BACKOFF_MS[overload_retries];
                            overload_retries += 1;
                            self.log("retry", &format!("{name} -> {kind} inside a 200 stream - retrying in {wait}ms"));
                            self.log_event("inband-retry", json!({"account": name, "type": kind, "attempt": overload_retries}));
                            tokio::time::sleep(Duration::from_millis(wait)).await;
                            continue;
                        }
                        self.log("error", &format!("{name} -> {kind} inside a 200 stream, retries exhausted - passing it to the client"));
                        (head, Some(rest))
                    }
                    Peek::Pass(head, rest) => (head, rest),
                }
            } else {
                (vec![], Some(Box::new(res.bytes_stream()) as ByteStream))
            };
            {
                let mut g = self.lock();
                g.consecutive_400s = 0;
                g.consecutive_exhausted = 0;
            }
            self.update_account_state(&token, &name, &lh, None, false);
            if let Some(a) = &acct {
                self.lift_model_limit(&a.name, &name, &model_key);
            }
            let mon = (self.setting_bool("sessionMonitor") && body.len() <= SESSION_BODY_MAX).then(|| body.clone());
            let tap = sse.then(|| {
                let (cwd, via) = caller_of(&req.headers, &body);
                (name.clone(), cwd, via, mon)
            });
            return stream_response(self, status, &rh, head, rest, tap);
        }
        self.log("error", "Exhausted all retry attempts without resolution - trying passthrough");
        if let Some(r) = self.passthrough(req, &body, "all-retries-exhausted", true).await {
            return r;
        }
        err(502, "proxy_error", "All accounts tried, none succeeded")
    }

    /// Balance mode: the slot follows the request to the next account.
    fn switch_slot(&self, slot: &mut Option<String>, next: &Account) {
        if let Some(old) = slot.take() {
            self.balance.release(&old);
            self.balance.acquire_now(&next.name);
            *slot = Some(next.name.clone());
        }
    }

    /// isOAuthPotentiallySelectable over all accounts: available, not capped, not paused for this model, or
    /// expired with a refresh token to try.
    pub fn any_selectable_for(&self, model_key: &str) -> bool {
        let accounts = self.accounts();
        if accounts.is_empty() {
            return false;
        }
        let now = now_ms();
        let g = self.lock();
        let blocked = g.model_blocks.blocked_names(model_key, now);
        accounts.iter().any(|a| {
            if a.disabled || acct::is_over_cap(a, &g.sm, now) || (blocked.contains(&a.name) && !g.model_blocks.probe_due(&a.name, model_key, now)) {
                return false;
            }
            if acct::is_available(&a.token, a.expires_at, &g.sm, now) {
                return true;
            }
            let st = g.sm.get(&a.token);
            let quota_block = st.is_some_and(|s| s.limited && (s.retry_after >= now || s.reset_at >= now / 1000.0 || s.reset_at7d >= now / 1000.0));
            let expired = (a.expires_at != 0.0 && a.expires_at < now) || st.is_some_and(|s| s.expired);
            expired && !quota_block && a.creds.pointer("/claudeAiOauth/refreshToken").and_then(|t| t.as_str()).is_some_and(|t| !t.is_empty())
        })
    }

    pub fn any_selectable(&self) -> bool {
        let accounts = self.accounts();
        let now = now_ms();
        let g = self.lock();
        accounts.iter().any(|a| !a.disabled && acct::is_available(&a.token, a.expires_at, &g.sm, now) && !acct::is_over_cap(a, &g.sm, now))
    }

    fn hold_outlook(&self) -> (u32, u32, f64) {
        let accounts = self.accounts();
        let now = now_ms();
        let g = self.lock();
        let (mut capped, mut limited, mut earliest) = (0, 0, f64::INFINITY);
        for a in accounts.iter().filter(|a| !a.disabled) {
            let cs = acct::usage_cap_state(a, &g.sm, now);
            if cs.over5h || cs.over7d {
                capped += 1;
                if cs.free_at != 0.0 {
                    earliest = earliest.min(cs.free_at);
                }
                continue;
            }
            if !acct::is_available(&a.token, a.expires_at, &g.sm, now) {
                limited += 1;
                let at = acct::account_free_at(g.sm.get(&a.token));
                if at > now {
                    earliest = earliest.min(at);
                }
            }
        }
        (capped, limited, if earliest.is_finite() { earliest } else { 0.0 })
    }

    pub fn capped_labels(&self) -> Vec<String> {
        let accounts = self.accounts();
        let now = now_ms();
        let g = self.lock();
        accounts.iter().filter(|a| !a.disabled).filter(|a| acct::is_over_cap(a, &g.sm, now)).map(|a| a.display().to_string()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h(p: &[(&str, &str)]) -> Vec<(String, String)> {
        p.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
    }

    #[test]
    fn message_bodies_to_anthropic_go_gzipped_and_round_trip() {
        let body = format!("{{\"messages\":[{}]}}", "{\"role\":\"user\",\"content\":\"hello hello hello\"},".repeat(200));
        let up = "https://api.anthropic.com";
        assert!(should_gzip(up, "/v1/messages?beta=true", &[], body.as_bytes()));
        assert!(!should_gzip(up, "/v1/messages", &h(&[("content-encoding", "gzip")]), body.as_bytes()), "already encoded by the caller");
        assert!(!should_gzip(up, "/v1/messages", &[], b"{}"), "tiny body");
        assert!(!should_gzip("http://127.0.0.1:9999", "/v1/messages", &[], body.as_bytes()), "only toward Anthropic");
        assert!(!should_gzip(up, "/api/oauth/usage", &[], body.as_bytes()));
        let gz = gzip_body(body.as_bytes()).unwrap();
        assert!(gz.len() * 5 < body.len(), "{} -> {}", body.len(), gz.len());
        let mut out = String::new();
        std::io::Read::read_to_string(&mut flate2::read::GzDecoder::new(&gz[..]), &mut out).unwrap();
        assert_eq!(out, body);
    }

    #[test]
    fn forward_headers_like_lib() {
        let orig = h(&[("host", "127.0.0.1:3336"), ("x-api-key", "k"), ("authorization", "Bearer caller"), ("anthropic-beta", "a, b"), ("connection", "x-custom"), ("x-custom", "1"), ("accept-encoding", "gzip"), ("content-length", "5"), ("user-agent", "claude-cli")]);
        let f = build_forward_headers(&orig, "tok");
        assert_eq!(get(&f, "authorization"), Some("Bearer tok"));
        assert_eq!(get(&f, "host"), Some("api.anthropic.com"));
        assert_eq!(get(&f, "anthropic-beta"), Some("a,b,oauth-2025-04-20"));
        assert_eq!(get(&f, "user-agent"), Some("claude-cli"));
        for gone in ["x-api-key", "x-custom", "accept-encoding", "content-length", "connection"] {
            assert!(get(&f, gone).is_none(), "{gone}");
        }
        let p = passthrough_headers(&orig);
        assert_eq!(get(&p, "authorization"), Some("Bearer caller"));
    }

    #[test]
    fn identity_is_its_own_first_block() {
        let b = ensure_identity("/v1/messages", Bytes::from(r#"{"messages":[],"system":"mine"}"#));
        let v: Value = serde_json::from_slice(&b).unwrap();
        assert_eq!(v["system"][0]["text"], CLAUDE_CODE_SYSTEM_PROMPT);
        assert_eq!(v["system"][1]["text"], "mine");
        let again = ensure_identity("/v1/messages", b.clone());
        assert_eq!(again, b);
        let untouched = ensure_identity("/v1/messages/count_tokens", Bytes::from("not json"));
        assert_eq!(untouched, Bytes::from("not json"));
        let odd = Bytes::from(r#"{"messages":[],"system":5}"#);
        assert_eq!(ensure_identity("/v1/messages", odd.clone()), odd);
    }

    #[test]
    fn billing_block_stays_first() {
        // the desktop app toward api.anthropic.com: billing block with a per-request hash, then the SDK identity
        let req = |cch: &str| {
            Bytes::from(format!(
                r#"{{"messages":[],"system":[{{"type":"text","text":"x-anthropic-billing-header: cc_version=2.1.326.bc0; cc_entrypoint=claude-desktop; cch={cch};"}},{{"type":"text","text":"You are a Claude agent, built on Anthropic's Claude Agent SDK.","cache_control":{{"type":"ephemeral","ttl":"1h"}}}}]}}"#
            ))
        };
        let a: Value = serde_json::from_slice(&ensure_identity("/v1/messages", req("ce1c2"))).unwrap();
        let b: Value = serde_json::from_slice(&ensure_identity("/v1/messages", req("30668"))).unwrap();
        assert!(a["system"][0]["text"].as_str().unwrap().starts_with(BILLING_HEADER_PREFIX));
        assert_eq!(a["system"][1]["text"], CLAUDE_CODE_SYSTEM_PROMPT);
        // from the second block on, two requests that differ only in the hash are byte-identical: the cache can match
        assert_eq!(a["system"].as_array().unwrap()[1..], b["system"].as_array().unwrap()[1..]);
        let once = ensure_identity("/v1/messages", req("ce1c2"));
        assert_eq!(ensure_identity("/v1/messages", once.clone()), once);
    }

    #[test]
    fn the_topics_header_names_the_folder_and_the_engine() {
        let b = br#"{"system":[{"type":"text","text":"Primary working directory: /tmp/quoted"}],"messages":[]}"#;
        let h = vec![("x-topics-cwd".to_string(), "%2FUsers%2Fa%2FProjects%2Fpawmart-remake".to_string())];
        assert_eq!(caller_of(&h, b), (Some("/Users/a/Projects/pawmart-remake".into()), Some("topics".into())));
        assert_eq!(caller_of(&[], b), (Some("/tmp/quoted".into()), None));
        assert!(strip_hop_by_hop(&h).is_empty(), "the header stops at the proxy");
    }

    #[test]
    fn cwd_from_the_system_prompt() {
        let b = br#"{"system":[{"type":"text","text":"x\nPrimary working directory: /tmp/w\nmore"}],"messages":[]}"#;
        assert_eq!(caller_cwd(b).as_deref(), Some("/tmp/w"));
    }

    #[test]
    fn error_classifiers() {
        assert!(is_billing_error("Your credit balance is too low"));
        assert!(is_billing_error("You're out of extra usage"));
        assert!(!is_billing_error("max_tokens too large"));
        assert!(looks_like_auth_message("invalid bearer token"));
        assert!(request_has_reserved_tool(br#"{"tools":[{"name":"mcp_call"}]}"#));
        assert!(!request_has_reserved_tool(br#"{"tools":[{"name":"mcp__gw__x"}]}"#));
    }
}
