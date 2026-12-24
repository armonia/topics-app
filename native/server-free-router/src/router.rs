//! Failover over the free channels (`router.ts`).
//!
//! It happens only before the first byte of the answer: on 429, 5xx, a timeout or
//! a network error the next channel is tried and the failed one is benched for a
//! few minutes. Once the stream started it is forwarded as is. A genuine 4xx goes
//! back to the client without burning the other channels.

use std::collections::HashMap;
use std::future::poll_fn;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::{Bytes, BytesMut};
use futures_core::Stream;
use serde_json::{json, Map, Value};

use crate::channels::{chain_for, free_channels, CredentialName, FreeChannel};
use crate::js;
use crate::transport::{
    header_bytes, invalid_header, BodyStream, Transport, TransportError, UpstreamRequest,
};
use crate::usage::{
    extract_usage, free_usage_report, utc_day, DbError, FreeUsageReport, FreeUsageStore,
};

const FIRST_BYTE_TIMEOUT_MS: u64 = 90_000;
/// Bytes of the stream tail kept to read the final `usage` event from.
const TAIL_BYTES: usize = 16_384;
/// Fields Gemini's OpenAI-compatible API rejects and some clients send.
const GEMINI_REJECTED_FIELDS: [&str; 4] = [
    "parallel_tool_calls",
    "store",
    "metadata",
    "prompt_cache_key",
];
/// Pieces arriving this close to the first one belong to it: Bun's reader hands
/// over in one block what reached the socket together.
const SAME_BLOCK: Duration = Duration::from_millis(2);
const FIRST_BLOCK_LIMIT: usize = 65_536;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BenchReason {
    RateLimited,
    ServerError,
    Network,
    Dead,
}

impl BenchReason {
    /// The name in the usage report.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::RateLimited => "429",
            Self::ServerError => "5xx",
            Self::Network => "net",
            Self::Dead => "dead",
        }
    }

    /// Bench length. A hung channel tends to stay hung for minutes.
    pub fn millis(self) -> i64 {
        match self {
            Self::RateLimited | Self::Network => 300_000,
            Self::ServerError => 120_000,
            Self::Dead => 3_600_000,
        }
    }
}

/// Everything the router takes from the server around it.
pub struct FreeRouterDeps {
    pub usage: Arc<dyn FreeUsageStore>,
    /// The value of a credential, read at request time; `None` = not configured.
    pub credential: Arc<dyn Fn(CredentialName) -> Option<String> + Send + Sync>,
    pub transport: Arc<dyn Transport>,
    /// Milliseconds since the Unix epoch.
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
}

/// Where Bun's `chat` rejects and the server answers 500.
#[derive(Debug)]
pub enum ChatError {
    Database(DbError),
    /// `<member of Object.prototype>/<model>`: a provider with no base URL.
    NoProviderBase,
    /// A model name that cannot go in the `X-Free-Router-Channel` header.
    InvalidChannelHeader(String),
}

impl std::fmt::Display for ChatError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Database(e) => write!(f, "{e}"),
            Self::NoProviderBase => {
                f.write_str("undefined is not an object (evaluating 'channel.base.includes')")
            }
            Self::InvalidChannelHeader(id) => {
                f.write_str(&invalid_header("X-Free-Router-Channel", id))
            }
        }
    }
}

impl std::error::Error for ChatError {}

impl From<DbError> for ChatError {
    fn from(e: DbError) -> Self {
        Self::Database(e)
    }
}

pub struct ChatResponse {
    pub status: u16,
    /// Header values are Latin-1: each `char` is one byte on the wire.
    pub headers: Vec<(&'static str, String)>,
    pub body: ChatBody,
}

/// The answer body. Dropping it before the end counts what was read, as a
/// cancelled stream does.
pub enum ChatBody {
    Full(Option<Bytes>),
    Forward(Box<Forward>),
}

impl Stream for ChatBody {
    type Item = Result<Bytes, TransportError>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        match self.get_mut() {
            Self::Full(bytes) => Poll::Ready(bytes.take().map(Ok)),
            Self::Forward(forward) => forward.poll(cx),
        }
    }
}

impl ChatBody {
    pub async fn collect(mut self) -> Result<Vec<u8>, TransportError> {
        let mut out = Vec::new();
        while let Some(piece) = poll_fn(|cx| Pin::new(&mut self).poll_next(cx)).await {
            out.extend_from_slice(&piece?);
        }
        Ok(out)
    }
}

pub struct Forward {
    deps: Arc<Inner>,
    channel: String,
    /// The first block, not yet handed to the caller.
    first: Option<Bytes>,
    /// `None` once the upstream ended or broke.
    rest: Option<BodyStream>,
    tail: Vec<u8>,
    sent: usize,
    /// UTF-16 length of the JSON of `messages`, for the estimate.
    asked: usize,
    recorded: bool,
}

impl Forward {
    fn keep(&mut self, piece: &[u8]) {
        self.sent += piece.len();
        self.tail
            .extend_from_slice(&piece[piece.len().saturating_sub(TAIL_BYTES)..]);
        let extra = self.tail.len().saturating_sub(TAIL_BYTES);
        self.tail.drain(..extra);
    }

    fn account(&mut self) {
        if std::mem::replace(&mut self.recorded, true) {
            return;
        }
        let estimate = (self.asked / 4 + self.sent / 16) as f64;
        let Some(day) = utc_day((self.deps.0.now)()) else {
            return;
        };
        // The count must never break an answer.
        if let Err(e) =
            self.deps
                .0
                .usage
                .record(&self.channel, extract_usage(&self.tail), estimate, &day)
        {
            (self.deps.0.log)(&format!(
                "usage-error {} {}",
                self.channel,
                js::slice(&e.0, 120).0
            ));
        }
    }

    fn poll(&mut self, cx: &mut Context<'_>) -> Poll<Option<Result<Bytes, TransportError>>> {
        if let Some(first) = self.first.take() {
            return Poll::Ready(Some(Ok(first)));
        }
        loop {
            let Some(rest) = self.rest.as_mut() else {
                self.account();
                return Poll::Ready(None);
            };
            return match rest.as_mut().poll_next(cx) {
                Poll::Pending => Poll::Pending,
                Poll::Ready(Some(Ok(piece))) => {
                    if piece.is_empty() {
                        continue;
                    }
                    self.keep(&piece);
                    Poll::Ready(Some(Ok(piece)))
                }
                Poll::Ready(Some(Err(e))) => {
                    self.rest = None;
                    self.account();
                    Poll::Ready(Some(Err(e)))
                }
                Poll::Ready(None) => {
                    self.rest = None;
                    continue;
                }
            };
        }
    }
}

impl Drop for Forward {
    fn drop(&mut self) {
        self.account();
    }
}

struct Inner(FreeRouterDeps);

/// One router per server: it holds the bench.
pub struct FreeRouter {
    deps: Arc<Inner>,
    bench: Mutex<HashMap<String, (BenchReason, i64)>>,
}

/// How long a request may wait for its first byte: short requests that hang are
/// a hung channel, large contexts need more room.
fn first_byte_budget(payload_length: usize) -> Duration {
    Duration::from_millis(FIRST_BYTE_TIMEOUT_MS.min(25_000 + payload_length as u64 / 20_000 * 1000))
}

fn json_response(status: u16, body: String) -> ChatResponse {
    ChatResponse {
        status,
        headers: vec![("Content-Type", "application/json".to_owned())],
        body: ChatBody::Full(Some(body.into())),
    }
}

async fn next(body: &mut BodyStream) -> Option<Result<Bytes, TransportError>> {
    poll_fn(|cx| body.as_mut().poll_next(cx)).await
}

/// A body that only has its error left to give.
struct Broken(Option<TransportError>);

impl Stream for Broken {
    type Item = Result<Bytes, TransportError>;

    fn poll_next(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        Poll::Ready(self.0.take().map(Err))
    }
}

/// The first block of an answer, and the stream after it unless it already ended.
async fn first_block(mut body: BodyStream) -> Result<(Bytes, Option<BodyStream>), TransportError> {
    let first = loop {
        match next(&mut body).await {
            None => return Ok((Bytes::new(), None)),
            Some(Err(e)) => return Err(e),
            Some(Ok(piece)) if piece.is_empty() => continue,
            Some(Ok(piece)) => break piece,
        }
    };
    let mut block = BytesMut::from(&first[..]);
    // One window from the first piece, not one per piece: a fast stream must not
    // be held back for as long as it keeps talking.
    let window = tokio::time::Instant::now() + SAME_BLOCK;
    while block.len() < FIRST_BLOCK_LIMIT {
        match tokio::time::timeout_at(window, next(&mut body)).await {
            Err(_) => break,
            // Cut right after its first bytes: Bun mostly hands them over and
            // breaks afterwards (it races), so does this.
            Ok(Some(Err(e))) => return Ok((block.freeze(), Some(Box::pin(Broken(Some(e)))))),
            Ok(Some(Ok(piece))) => block.extend_from_slice(&piece),
            Ok(None) => return Ok((block.freeze(), None)),
        }
    }
    Ok((block.freeze(), Some(body)))
}

async fn text(mut body: BodyStream) -> String {
    let mut out = Vec::new();
    while let Some(piece) = next(&mut body).await {
        match piece {
            Ok(piece) => out.extend_from_slice(&piece),
            Err(_) => return String::new(),
        }
    }
    js::decode_utf8(&out)
}

impl FreeRouter {
    pub fn new(deps: FreeRouterDeps) -> Self {
        Self {
            deps: Arc::new(Inner(deps)),
            bench: Mutex::new(HashMap::new()),
        }
    }

    fn bench(&self) -> MutexGuard<'_, HashMap<String, (BenchReason, i64)>> {
        self.bench.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn put_on_bench(&self, id: &str, reason: BenchReason) {
        let until = (self.deps.0.now)().saturating_add(reason.millis());
        self.bench().insert(id.to_owned(), (reason, until));
    }

    pub fn benched(&self, channel_id: &str) -> Option<BenchReason> {
        let now = (self.deps.0.now)();
        let mut bench = self.bench();
        match bench.get(channel_id) {
            Some(&(reason, until)) if until > now => Some(reason),
            _ => {
                bench.remove(channel_id);
                None
            }
        }
    }

    pub fn models(&self) -> Value {
        let entry = |id: &str| json!({ "id": id, "object": "model", "owned_by": "free-router" });
        let data: Vec<Value> = std::iter::once(entry("free-auto"))
            .chain(free_channels().iter().map(|c| entry(&c.id)))
            .collect();
        json!({ "object": "list", "data": data })
    }

    pub fn usage_report(&self, day: Option<&str>) -> Result<FreeUsageReport, DbError> {
        let day = match day {
            Some(day) => day.to_owned(),
            None => utc_day((self.deps.0.now)()).unwrap_or_default(),
        };
        free_usage_report(self.deps.0.usage.as_ref(), &day, &|id| {
            self.benched(id).map(|r| r.as_str().to_owned())
        })
    }

    /// Where and how to call a channel, or the reason it cannot be called now.
    fn target(&self, channel: &FreeChannel) -> Result<(Option<String>, Option<String>), String> {
        let read = |name: CredentialName| {
            (self.deps.0.credential)(name)
                .filter(|v| !v.is_empty())
                .ok_or_else(|| format!("missing credential {}", name.as_str()))
        };
        let key = channel.key.map(read).transpose()?;
        let mut base = channel.base.as_deref().map(str::to_owned);
        if let Some(name) = channel.account_key {
            let account = read(name)?;
            base = base.map(|b| b.replacen("{account}", &encode_uri_component(&account), 1));
        }
        Ok((base.map(|b| format!("{b}/chat/completions")), key))
    }

    /// Answer a chat completion from the first channel that can. `body` is the
    /// parsed request of the client.
    pub async fn chat(&self, body: &Map<String, Value>) -> Result<ChatResponse, ChatError> {
        let deps = &self.deps.0;
        let log = |line: String| (deps.log)(&line);
        let chain = chain_for(body.get("model").and_then(Value::as_str));
        let mut tried: Vec<String> = Vec::new();
        for channel in &chain {
            let id: &str = &channel.id;
            if let Some(reason) = if chain.len() > 1 {
                self.benched(id)
            } else {
                None
            } {
                tried.push(format!("{id}: benched ({})", reason.as_str()));
                continue;
            }
            let (url, key) = match self.target(channel) {
                Ok(target) => target,
                Err(missing) => {
                    tried.push(format!("{id}: {missing}"));
                    continue;
                }
            };
            let day = utc_day((deps.now)()).unwrap_or_default();
            if !deps.usage.budget_take(channel, body, &day)? {
                tried.push(format!("{id}: free budget of the day spent"));
                continue;
            }

            let mut payload = body.clone();
            payload.insert("model".to_owned(), Value::String(channel.model.to_string()));
            let (Some(base), Some(url)) = (channel.base.as_deref(), url) else {
                return Err(ChatError::NoProviderBase);
            };
            if base.contains("googleapis") {
                for field in GEMINI_REJECTED_FIELDS {
                    payload.shift_remove(field);
                }
            }
            let data = js::stringify(&Value::Object(payload));
            let streaming = js::truthy(body.get("stream"));
            let mut headers = vec![
                ("Content-Type", "application/json".to_owned()),
                (
                    "Accept",
                    if streaming {
                        "text/event-stream"
                    } else {
                        "application/json"
                    }
                    .to_owned(),
                ),
                // A WAF in front of one provider refuses generic library user agents.
                ("User-Agent", "free-router/1.0".to_owned()),
            ];
            if let Some(key) = key {
                headers.push(("Authorization", format!("Bearer {key}")));
            }

            // The budget covers the headers and, for a good answer, the first block.
            let budget = first_byte_budget(js::length(&data));
            let request = UpstreamRequest {
                url,
                headers,
                body: data,
            };
            let attempt = tokio::time::timeout(budget, async {
                let upstream = deps.transport.post(request).await?;
                if !(200..300).contains(&upstream.status) {
                    return Ok(Err((upstream.status, upstream.body)));
                }
                let (first, rest) = first_block(upstream.body).await?;
                Ok::<_, TransportError>(Ok((upstream.content_type, first, rest)))
            })
            .await
            .unwrap_or_else(|_| {
                Err(TransportError::new(
                    "AbortError",
                    "The operation was aborted.",
                ))
            });

            let answer = match attempt {
                Ok(answer) => answer,
                Err(e) => {
                    self.put_on_bench(id, BenchReason::Network);
                    let why = format!("{} {}", e.name, js::slice(&e.message, 80).0);
                    tried.push(format!("{id}: {why}"));
                    log(format!("fail {id} net {why}"));
                    continue;
                }
            };

            let (content_type, first, rest) = match answer {
                Ok(good) => good,
                Err((status, error_body)) => {
                    let full = text(error_body).await;
                    let (detail, lone) = js::slice(&full, 300);
                    let short = js::slice(detail, 120).0;
                    let reason = match status {
                        429 => Some(BenchReason::RateLimited),
                        500.. => Some(BenchReason::ServerError),
                        // Dead channel or expired key.
                        401 | 403 | 404 | 410 => Some(BenchReason::Dead),
                        _ => None,
                    };
                    if let Some(reason) = reason {
                        self.put_on_bench(id, reason);
                        tried.push(format!("{id}: HTTP {status}"));
                        let kind = if reason == BenchReason::Dead {
                            "dead"
                        } else {
                            "fail"
                        };
                        log(format!("{kind} {id} {status} {short}"));
                        continue;
                    }
                    // The request is fine, the model has been taken down.
                    if status == 400 && detail.to_ascii_lowercase().contains("degraded") {
                        self.put_on_bench(id, BenchReason::ServerError);
                        tried.push(format!("{id}: HTTP 400 degraded"));
                        log(format!("degraded {id} {short}"));
                        continue;
                    }
                    // Too large for THIS channel only: no bench.
                    if status == 413 {
                        tried.push(format!("{id}: HTTP 413"));
                        log(format!("too-large {id} {short}"));
                        continue;
                    }
                    log(format!(
                        "client-error {id} {status} {}",
                        js::slice(detail, 200).0
                    ));
                    let mut message = js::quote(&format!("[{id}] {detail}"));
                    if let Some(half) = lone {
                        message.insert_str(message.len() - 1, &format!("\\u{half:04x}"));
                    }
                    return Ok(json_response(
                        status,
                        format!("{{\"error\":{{\"message\":{message}}}}}"),
                    ));
                }
            };

            // Some gateways answer 200 and put the downstream error in the body:
            // the first block is read before committing to the channel.
            let head = js::decode_utf8(&first[..first.len().min(2048)]);
            if head.contains("\"error\"") && !head.contains("\"choices\"") {
                drop(rest);
                self.put_on_bench(id, BenchReason::ServerError);
                tried.push(format!("{id}: error in the body"));
                log(format!(
                    "fail {id} body-error {}",
                    js::slice(&head, 160).0.replace('\n', " ")
                ));
                continue;
            }
            log(format!(
                "ok {id} {}",
                if streaming { "stream" } else { "json" }
            ));
            return self.forward(id, content_type, first, rest, body);
        }
        let tried = tried.join("; ");
        log(format!("all-failed {tried}"));
        let message = js::quote(&format!("free-router: no free channel available. {tried}"));
        Ok(json_response(
            503,
            format!("{{\"error\":{{\"message\":{message}}}}}"),
        ))
    }

    fn forward(
        &self,
        id: &str,
        content_type: Option<String>,
        first: Bytes,
        rest: Option<BodyStream>,
        body: &Map<String, Value>,
    ) -> Result<ChatResponse, ChatError> {
        let asked = match body.get("messages") {
            None | Some(Value::Null) => 2,
            Some(messages) => js::length(&js::stringify(messages)),
        };
        let mut forward = Forward {
            deps: self.deps.clone(),
            channel: id.to_owned(),
            first: None,
            rest,
            tail: Vec::new(),
            sent: 0,
            asked,
            recorded: false,
        };
        forward.keep(&first);
        forward.first = (!first.is_empty()).then_some(first);
        let Some(channel) = header_bytes(id) else {
            // Bun throws while building the response: nothing is counted.
            forward.recorded = true;
            return Err(ChatError::InvalidChannelHeader(id.to_owned()));
        };
        let channel: String = channel.into_iter().map(char::from).collect();
        Ok(ChatResponse {
            status: 200,
            headers: vec![
                (
                    "Content-Type",
                    content_type.unwrap_or_else(|| "application/json".to_owned()),
                ),
                ("X-Free-Router-Channel", channel),
            ],
            body: ChatBody::Forward(Box::new(forward)),
        })
    }
}

fn encode_uri_component(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}
