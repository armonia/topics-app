//! `hosted-calls.ts`: the calls to the model that are no turn of a chat
//! (`complete()` and the cache keep-alive), in the turn host like every turn.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde_json::{json, Map, Value};

use super::deps::{HostedTurnResult, OnUsage, RoundUsage};
use super::{topics, ToolDeps};
use crate::api::{AbortSignal, AgentMessage, StopCause, StreamHandler, ToolSpec, TurnEnd, TurnEndInfo};

/// Why there is no answer. `TimeoutError` keeps the name the callers test for.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum HostedError {
    /// The caller's signal ran out: it carries the reason.
    #[error("aborted")]
    Aborted(Option<StopCause>),
    /// The time was spent while the API kept refusing.
    #[error("{0}")]
    TimeoutError(String),
    #[error("{0}")]
    Failed(String),
}

#[derive(Debug, Clone)]
pub struct HostedAnswer {
    pub text: String,
    pub usage: RoundUsage,
    pub turn_end: TurnEndInfo,
}

#[derive(Default)]
pub struct CompletionAsk {
    pub purpose: Option<String>,
    pub history: Vec<AgentMessage>,
    pub model: String,
    pub effort: Option<String>,
    pub workspace: String,
    pub signal: Option<AbortSignal>,
}

/// `RoundRequestOptions`, as far as the keep-alive reads it.
#[derive(Default)]
pub struct PingRequest {
    pub model: String,
    pub effort: Option<String>,
    pub system: Option<String>,
    pub history: Vec<AgentMessage>,
    /// `opts.tools?.()`; `None` = the coding tools.
    pub tools: Option<Vec<ToolSpec>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Default)]
struct Heard {
    refused: Option<String>,
    streamed: String,
    last_message: String,
}

impl StreamHandler for Mutex<Heard> {
    fn event(&self, event: &str, args: Vec<Value>) {
        let mut heard = lock(self);
        let first = args.first();
        let text = |v: Option<&Value>| v.and_then(Value::as_str).map(str::to_string);
        match event {
            "onRefused" => heard.refused = text(first),
            "onRetry" => heard.refused = text(first.and_then(|i| i.get("reason"))),
            "onTextDelta" => {
                heard.refused = None;
                heard.streamed.push_str(&text(first).unwrap_or_default());
            }
            "onDone" => {
                if let Some(result) = text(first.and_then(|m| m.get("result"))) {
                    heard.last_message = result;
                }
            }
            _ => {}
        }
    }
}

/// A deadline spent on refusals says so: "timed out" sends whoever reads it to the network.
fn out_of_time(cause: Option<StopCause>, refused: Option<&str>) -> HostedError {
    let text = refused.unwrap_or_default();
    let lower = text.to_ascii_lowercase();
    let why = if ["429", "rate_limit", "credit"].iter().any(|k| lower.contains(k)) {
        "the plan's limit is reached"
    } else if text.contains("529") || text.contains("overloaded") {
        "the API is overloaded"
    } else {
        return HostedError::Aborted(cause);
    };
    HostedError::TimeoutError(format!("{why} ({text}): no answer in the time given"))
}

/// The head of every hosted spec, then the call's own fields over it.
fn spec_of(deps: &ToolDeps, fields: Vec<(&str, Value)>) -> Value {
    let hold = deps.memo.provider_hold(topics_server_core::js::now_ms());
    let mut spec = Map::new();
    spec.insert("v".into(), json!(1));
    spec.insert("tools".into(), json!([]));
    spec.insert("mcpTools".into(), json!([]));
    spec.insert("server".into(), json!({ "baseUrl": deps.server.base_url(), "topicsHome": deps.server.topics_home() }));
    spec.insert("hold".into(), serde_json::to_value(hold).unwrap_or(Value::Null));
    for (key, value) in fields {
        if !value.is_null() {
            spec.insert(key.into(), value);
        }
    }
    Value::Object(spec)
}

fn new_id() -> Result<String, HostedError> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|e| HostedError::Failed(e.to_string()))?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|byte| format!("{byte:02x}")).collect();
    let part = |from: usize, to: usize| hex.get(from..to).unwrap_or_default().to_string();
    Ok([part(0, 8), part(8, 12), part(12, 16), part(16, 20), part(20, 32)].join("-"))
}

/// One call to its end. A deadline also covers the start: a host that never
/// answers must not hold a caller past it.
async fn call(deps: &ToolDeps, spec: Value, heard: Arc<Mutex<Heard>>, signal: Option<AbortSignal>, on_usage: OnUsage) -> Result<HostedTurnResult, HostedError> {
    let turns = deps.turns.clone();
    let handler: Arc<dyn StreamHandler> = heard.clone();
    let passed = signal.clone();
    // A task of its own: past the deadline it goes on until it hears the signal itself.
    let running = tokio::spawn(async move { turns.run_detached_turn(spec, handler, passed, on_usage).await });
    let deadline = async {
        match &signal {
            Some(signal) => {
                signal.cancelled().await;
                out_of_time(signal.cause(), lock(&heard).refused.as_deref())
            }
            None => std::future::pending().await,
        }
    };
    tokio::select! {
        biased;
        late = deadline => Err(late),
        done = running => done.map_err(|e| HostedError::Failed(e.to_string()))?.map_err(HostedError::Failed),
    }
}

fn end_name(end: TurnEnd) -> String {
    serde_json::to_value(end).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default()
}

/// Fails with the reason when there is no answer, so a failure is never taken
/// for an empty title, verdict or message.
pub async fn run_hosted_completion(deps: &ToolDeps, ask: CompletionAsk, on_round: OnUsage) -> Result<HostedAnswer, HostedError> {
    let usage = Arc::new(Mutex::new(RoundUsage::default()));
    let heard = Arc::new(Mutex::new(Heard::default()));
    let spec = spec_of(deps, vec![
        ("sessionKey", json!(format!("{}:{}", ask.purpose.as_deref().unwrap_or("completion"), new_id()?))),
        ("model", json!(ask.model)),
        ("effort", json!(ask.effort)),
        ("history", json!(ask.history)),
        ("cacheMode", json!("oneShot")),
        ("workspace", json!(ask.workspace)),
    ]);
    let total = usage.clone();
    let add: OnUsage = Arc::new(move |u: RoundUsage| {
        let mut sum = lock(&total);
        sum.input += u.input;
        sum.output += u.output;
        sum.cache_read += u.cache_read;
        sum.cache_write += u.cache_write;
        sum.cache_write_1h += u.cache_write_1h;
        drop(sum);
        on_round(u);
    });
    let result = call(deps, spec, heard.clone(), ask.signal, add).await?;
    let turn_end = result.turn_end;
    if result.terminal.as_deref() != Some("done") || turn_end.end == TurnEnd::Error {
        let why = turn_end.detail.clone().unwrap_or_else(|| format!("the answer was interrupted before its end ({})", end_name(turn_end.end)));
        return Err(HostedError::Failed(why));
    }
    let heard = lock(&heard);
    let text = if heard.last_message.is_empty() { heard.streamed.clone() } else { heard.last_message.clone() };
    if super::js::trim(&text).is_empty() {
        let detail = turn_end.detail.as_deref().filter(|d| !d.is_empty()).map(|d| format!(": {d}")).unwrap_or_default();
        return Err(HostedError::Failed(format!("the model wrote no answer ({}{detail})", end_name(turn_end.end))));
    }
    let usage = *lock(&usage);
    Ok(HostedAnswer { text, usage, turn_end })
}

/// The keep-alive of a session's prompt cache.
pub async fn ping_from_host(deps: &ToolDeps, request: PingRequest, workspace: Option<&str>) -> Result<RoundUsage, HostedError> {
    let read = Arc::new(Mutex::new(RoundUsage::default()));
    let spec = spec_of(deps, vec![
        ("sessionKey", json!(format!("keep-alive:{}", new_id()?))),
        ("model", json!(request.model)),
        ("effort", json!(request.effort)),
        ("system", json!(request.system)),
        ("history", json!(request.history)),
        ("keepAlive", json!(true)),
        ("tools", json!(request.tools.unwrap_or_else(super::coding_tools))),
        ("topicsTools", json!(topics::topics_tool_names(deps))),
        ("workspace", json!(workspace.unwrap_or_default())),
    ]);
    let last = read.clone();
    let keep: OnUsage = Arc::new(move |u| *lock(&last) = u);
    let result = call(deps, spec, Arc::new(Mutex::new(Heard::default())), None, keep).await?;
    if result.terminal.as_deref() != Some("done") {
        return Err(HostedError::Failed(result.turn_end.detail.unwrap_or_else(|| "the keep-alive did not end".into())));
    }
    let usage = *lock(&read);
    Ok(usage)
}
