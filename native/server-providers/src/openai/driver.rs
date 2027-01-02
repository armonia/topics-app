//! The parity driver's operations of this group (`openai.*`), with fake ports.

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use futures_util::StreamExt;
use serde_json::{json, Value};

use super::background_probes::{self as probes, TurnStatusRow};
use super::compatible::{describe_context_overflow, OpenAiCompatibleProvider};
use super::compatible_config::{DirectEndpointConfig, DirectEndpointProviderConfig};
use super::ports::*;
use super::provider::{lock, OpenAiConfig, OpenAiProvider};
use super::{ask_user, endpoint_registry, handoff, partial_tool_input, prompt_cache, wire};
use crate::api::*;

struct Fixed {
    model: Option<String>,
    max_tokens: Option<f64>,
}

impl OpenAiSettings for Fixed {
    fn model(&self) -> Option<String> {
        self.model.clone()
    }
    fn max_tokens(&self) -> Option<f64> {
        self.max_tokens
    }
}

/// No guard: the fake servers of the tests are on loopback.
struct Plain;

#[async_trait]
impl EndpointFetch for Plain {
    async fn fetch(&self, request: EndpointRequest) -> Result<reqwest::Response, EndpointFetchError> {
        if request.url.contains("169.254.") {
            return Err(EndpointFetchError::Refused("The endpoint address 169.254.169.254 is not reachable from this server.".into()));
        }
        let client = wire::http_client();
        let mut builder = if request.method == "GET" { client.get(&request.url) } else { client.post(&request.url) };
        for (name, value) in request.headers {
            builder = builder.header(name, value);
        }
        if let Some(body) = request.body {
            builder = builder.body(body);
        }
        builder.send().await.map_err(EndpointFetchError::Failed)
    }
}

/// Replays what Bun's compaction answered, and records what it was asked.
#[derive(Default)]
struct Scripted {
    turns: Vec<Value>,
    compacted: Vec<Compacted>,
    estimates: Vec<f64>,
    marker: String,
    compact_calls: AtomicUsize,
    estimate_calls: AtomicUsize,
    budgets: Mutex<Vec<f64>>,
    rows: Mutex<Vec<u64>>,
}

impl Scripted {
    fn from(script: &Value) -> Self {
        let list = |v: &Value| v.as_array().cloned().unwrap_or_default();
        Self {
            turns: list(&script["turns"]),
            compacted: list(&script["compacted"])
                .iter()
                .map(|c| Compacted { messages: list(&c["messages"]), dropped_messages: c["droppedMessages"].as_u64().unwrap_or(0) })
                .collect(),
            estimates: list(&script["estimates"]).iter().filter_map(Value::as_f64).collect(),
            marker: script["marker"].as_str().unwrap_or("").into(),
            ..Default::default()
        }
    }
}

impl HandoffSource for Scripted {
    fn rehydrate(&self, _session_key: &str, message_rows: u64) -> Vec<Value> {
        lock(&self.rows).push(message_rows);
        self.turns.clone()
    }
    fn compact_to_budget(&self, _session_key: &str, _messages: &[Value], budget_tokens: f64) -> Compacted {
        lock(&self.budgets).push(budget_tokens);
        self.compacted.get(self.compact_calls.fetch_add(1, Ordering::SeqCst)).cloned().unwrap_or_default()
    }
    fn estimate_tokens(&self, _messages: &[Value]) -> f64 {
        self.estimates.get(self.estimate_calls.fetch_add(1, Ordering::SeqCst)).copied().unwrap_or(0.0)
    }
    fn dropped_marker(&self) -> String {
        self.marker.clone()
    }
}

struct Ids;

impl ApproveTaskIds for Ids {
    fn clean(&self, raw: &Value) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for id in raw.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::trim) {
            if !id.is_empty() && !out.iter().any(|o| o == id) {
                out.push(id.to_string());
            }
        }
        out.truncate(20);
        out
    }
}

struct FakeProbe {
    spec: Value,
    aborted: Mutex<Vec<String>>,
}

impl FakeProbe {
    fn get<T: serde::de::DeserializeOwned + Default>(&self, method: &str, key: &str) -> Result<Option<T>, ProbeFailed> {
        let value = &self.spec[method];
        let value = if value.is_object() && !key.is_empty() { &value[key] } else { value };
        if value == "throw" {
            return Err(ProbeFailed);
        }
        Ok(serde_json::from_value(value.clone()).ok())
    }
}

#[async_trait]
impl BackgroundProbe for FakeProbe {
    fn attention_background(&self, key: &str) -> Result<Option<AttentionBackground>, ProbeFailed> {
        self.get("attentionBackground", key)
    }
    fn has_background_work(&self, key: &str) -> Result<bool, ProbeFailed> {
        if lock(&self.aborted).iter().any(|k| k == key) && self.spec["abortClears"] != Value::Bool(false) {
            return Ok(false);
        }
        Ok(self.get("hasBackgroundWork", key)?.unwrap_or(false))
    }
    fn has_task_work(&self, key: &str) -> Result<bool, ProbeFailed> {
        Ok(self.get("hasTaskWork", key)?.unwrap_or(false))
    }
    fn background_state(&self, key: &str) -> Result<Option<String>, ProbeFailed> {
        self.get("backgroundState", key)
    }
    fn background_work_detail(&self, key: &str) -> Result<Option<BackgroundWorkDetail>, ProbeFailed> {
        self.get("backgroundWorkDetail", key)
    }
    fn background_session_keys(&self) -> Result<Vec<String>, ProbeFailed> {
        Ok(self.get("backgroundSessionKeys", "")?.unwrap_or_default())
    }
    fn can_abort(&self) -> bool {
        !self.spec["abort"].is_null()
    }
    async fn abort(&self, key: &str, _reason: AbortReason) -> Result<(), ProbeFailed> {
        if self.spec["abort"] == "throw" {
            return Err(ProbeFailed);
        }
        lock(&self.aborted).push(key.to_string());
        Ok(())
    }
}

struct FakeCommands(Value);

impl CommandWork for FakeCommands {
    fn sessions(&self) -> Result<Vec<String>, ProbeFailed> {
        if self.0["sessions"] == "throw" {
            return Err(ProbeFailed);
        }
        Ok(serde_json::from_value(self.0["sessions"].clone()).unwrap_or_default())
    }
    fn tasks(&self, key: &str) -> Result<Vec<Value>, ProbeFailed> {
        if self.0["tasks"][key] == "throw" {
            return Err(ProbeFailed);
        }
        Ok(self.0["tasks"][key].as_array().cloned().unwrap_or_default())
    }
}

#[derive(Default)]
struct FakeRegistry {
    names: Vec<String>,
    log: Mutex<Vec<Value>>,
}

impl EndpointRegistry for FakeRegistry {
    fn provider_names(&self) -> Vec<String> {
        self.names.clone()
    }
    fn register_endpoint(&self, config: DirectEndpointProviderConfig) {
        lock(&self.log).push(json!(["register", config.endpoint.id, config.token]));
    }
    fn remove_provider(&self, name: &str) {
        lock(&self.log).push(json!(["remove", name]));
    }
}

struct FakeStore(Vec<DirectEndpointConfig>, HashMap<String, String>);

impl EndpointStore for FakeStore {
    fn list(&self) -> Vec<DirectEndpointConfig> {
        self.0.clone()
    }
    fn secret(&self, id: &str) -> Option<String> {
        self.1.get(id).cloned()
    }
}

fn parse<T: serde::de::DeserializeOwned>(value: &Value) -> Result<T, String> {
    serde_json::from_value(value.clone()).map_err(|e| e.to_string())
}

fn provider(input: &Value) -> Result<Box<dyn Provider>, String> {
    if input["kind"] == "compatible" {
        let config = DirectEndpointProviderConfig { endpoint: parse(&input["endpoint"])?, token: parse(&input["token"])? };
        return Ok(Box::new(OpenAiCompatibleProvider::new(config, Arc::new(Plain))));
    }
    let config = OpenAiConfig {
        api_key: input["apiKey"].as_str().unwrap_or("").into(),
        model: parse(&input["model"])?,
        max_tokens: input["maxTokens"].as_f64(),
    };
    let settings = Fixed { model: parse(&input["settings"]["model"])?, max_tokens: input["settings"]["maxTokens"].as_f64() };
    let provider = OpenAiProvider::new(config, Arc::new(settings));
    Ok(Box::new(match input["baseUrl"].as_str() {
        Some(base) => provider.with_base_url(base),
        None => provider,
    }))
}

async fn send(input: Value) -> Result<Value, String> {
    let provider: Arc<dyn Provider> = provider(&input)?.into();
    provider.start();
    let events = Arc::new(Mutex::new(Vec::<Value>::new()));
    let seen = events.clone();
    let handler: Handler = Arc::new(move |event: StreamEvent| lock(&seen).push(serde_json::to_value(event).unwrap_or(Value::Null)));
    // Loads the catalog first, for the windows the endpoint declares.
    if input["probeFirst"] == true {
        provider.list_models().await;
    }
    let options: SendOptions = if input["options"].is_null() { SendOptions::default() } else { parse(&input["options"])? };
    let stop = input["abortAfterMs"].as_u64();
    let aborter = provider.clone();
    let turn = provider.send_chat("s", input["message"].as_str().unwrap_or(""), handler, options);
    let outcome = match stop {
        None => turn.await,
        Some(ms) => {
            let abort = async {
                tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
                aborter.abort("s", None, AbortReason::User).await
            };
            tokio::join!(turn, abort).0
        }
    }
    .map_err(|e| e.0)?;
    let events = lock(&events).clone();
    Ok(json!({ "events": events, "run": outcome.run_id.is_some() }))
}

async fn catalog(input: Value) -> Result<Value, String> {
    let provider = provider(&input)?;
    provider.start();
    let diagnostic = provider.diagnose().await;
    let models = match provider.list_models().await {
        Some(models) => models.map_err(|e| e.0)?,
        None => Vec::new(),
    };
    Ok(json!({
        "diagnostic": diagnostic,
        "models": models,
        "defaultModel": provider.default_model(),
        "windows": provider.model_context_windows(),
        "connected": provider.connected(),
    }))
}

async fn stream_http(input: Value) -> Result<Value, String> {
    let provider = provider(&input)?;
    let mut answer = match provider.stream_http(parse(&input["messages"])?).await {
        Some(answer) => answer.map_err(|e| e.0)?,
        None => return Ok(Value::Null),
    };
    let mut body = Vec::new();
    while let Some(chunk) = answer.body.next().await {
        body.extend(chunk.map_err(|e| e.0)?);
    }
    let headers: serde_json::Map<String, Value> = answer.headers.iter().map(|(k, v)| (k.to_ascii_lowercase(), Value::from(*v))).collect();
    Ok(json!({ "status": answer.status, "headers": headers, "body": String::from_utf8_lossy(&body) }))
}

fn probe_list(input: &Value) -> Vec<Arc<dyn BackgroundProbe>> {
    input["probes"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|spec| Arc::new(FakeProbe { spec: spec.clone(), aborted: Mutex::default() }) as Arc<dyn BackgroundProbe>)
        .collect()
}

async fn background(input: Value) -> Result<Value, String> {
    let list = probe_list(&input);
    let key = input["sessionKey"].as_str().unwrap_or("");
    let commands = (!input["commands"].is_null()).then(|| FakeCommands(input["commands"].clone()));
    let commands = commands.as_ref().map(|c| c as &dyn CommandWork);
    let topics = input["topics"].clone();
    let topic_of = move |k: &str| {
        let topic = topics.get(k)?;
        Some((topic["id"].as_str()?.to_string(), topic["sessionKey"].as_str().map(String::from)))
    };
    let turns: Vec<TurnStatusRow> = parse(&input["turns"])?;
    let reason: AbortReason = parse(&input["reason"])?;
    let mut stopped = false;
    Ok(json!({
        "has": probes::session_has_background_work(&list, key),
        "state": probes::session_background_state(&list, key),
        "hold": probes::stall_background_hold(list.clone(), key.to_string())(),
        "sessions": probes::sessions_with_background_work(&list),
        "detail": probes::session_background_detail(&list, key),
        "attention": probes::session_attention_background(&list, key),
        "rows": probes::with_background_work(&list, &turns, &topic_of, commands),
        "stop": probes::stop_background_only(&probe_list(&input), key, reason, || stopped = true).await,
        "stopped": stopped,
    }))
}

fn store_of(input: &Value) -> Result<FakeStore, String> {
    Ok(FakeStore(parse(&input["endpoints"])?, parse(&input["secrets"])?))
}

/// The parity driver's operations of this group (`openai.*`).
pub async fn drive(op: &str, input: Value) -> Result<Value, String> {
    let text = |key: &str| input[key].as_str().unwrap_or("").to_string();
    match op {
        "openai.send" => send(input).await,
        "openai.catalog" => catalog(input).await,
        "openai.streamHttp" => stream_http(input).await,
        "openai.complete" => {
            let options: CompletionOptions = if input["options"].is_null() { CompletionOptions::default() } else { parse(&input["options"])? };
            let result = provider(&input)?.complete(parse(&input["messages"])?, options).await.map_err(|e| e.0)?;
            serde_json::to_value(result).map_err(|e| e.to_string())
        }
        "openai.overflow" => Ok(json!(describe_context_overflow(&text("raw"), &text("model"), input["window"].as_f64()))),
        "openai.promptCache" => {
            let mut params = input["params"].clone();
            let mode = if input["mode"] == "oneShot" { prompt_cache::PromptCacheMode::OneShot } else { Default::default() };
            prompt_cache::apply_prompt_cache(&mut params, mode);
            // Twice: the marks must not pile up.
            if input["twice"] == true {
                prompt_cache::apply_prompt_cache(&mut params, mode);
            }
            Ok(Value::from(topics_server_core::js::stringify(&params)))
        }
        "openai.partial" => Ok(match partial_tool_input::extract_primary_tool_arg(&text("buf"), input["open"] == true) {
            Some((key, value)) => json!({ "key": key, "value": value }),
            None => Value::Null,
        }),
        "openai.partialArgs" => Ok(json!(partial_tool_input::extract_partial_tool_args(&text("name"), &text("buf")))),
        "openai.askUser" => Ok(json!(ask_user::detect_user_input_request(&text("name"), &input["input"], &Ids))),
        "openai.handoff" => {
            let source = Scripted::from(&input["script"]);
            let written = handoff::handoff_from_store(&source, "s", input["budget"].as_f64(), input["rows"].as_u64());
            let budgets = lock(&source.budgets).clone();
            let rows = lock(&source.rows).clone();
            Ok(json!({ "text": written, "budgets": budgets, "rows": rows }))
        }
        "openai.render" => Ok(Value::from(handoff::render_handoff(
            input["turns"].as_array().map(Vec::as_slice).unwrap_or_default(),
            input["droppedTurns"].as_u64().unwrap_or(0),
            input["shortened"] == true,
            &text("marker"),
        ))),
        "openai.preamble" => {
            let history: Vec<ChatMessage> = parse(&input["history"])?;
            Ok(Value::from(handoff::fresh_session_preamble(&Scripted::from(&input["script"]), "s", &history)))
        }
        "openai.background" => background(input).await,
        "openai.syncEndpoints" => {
            let registry = FakeRegistry { names: parse(&input["registered"])?, ..Default::default() };
            let wanted = endpoint_registry::sync_direct_endpoint_providers(&registry, &store_of(&input)?);
            let log = lock(&registry.log).clone();
            Ok(json!({ "wanted": wanted, "log": log }))
        }
        _ => Err(format!("unknown op {op}")),
    }
}
