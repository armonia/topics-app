//! [`ClaudeCodeProvider`] seen as the server's [`Provider`].

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, Weak};

use async_trait::async_trait;
use serde::de::DeserializeOwned;
use serde_json::{json, Map, Value};
use topics_server_claude_code::api::{AbortReason, ClaudeCode, Reattach, SendOptions, Sink, StreamEvent, StreamSink};
use topics_server_claude_code::engine::{ClaudeCodeProvider, TurnState};
use topics_server_claude_code::turn::persistent_process::OwedChange;

use crate::api as server;
use crate::claude_api_adapter::{completion_options, messages};

/// The callbacks of `claude-code.ts`, handed to the server's handler.
struct Forward(server::Handler);

fn typed<T: DeserializeOwned>(value: Option<&Value>) -> Option<T> {
    serde_json::from_value(value?.clone()).map_err(|e| eprintln!("[claude-code] unreadable stream event: {e}")).ok()
}

/// One callback as the server's event; `None` when it cannot be read.
fn stream_event(event: &StreamEvent) -> Option<server::StreamEvent> {
    use server::StreamEvent as E;
    let arg = |i: usize| event.args.get(i);
    let text = |i: usize| arg(i).and_then(Value::as_str).unwrap_or_default().to_owned();
    let object = |i: usize| arg(i).and_then(Value::as_object).cloned();
    let flag = |i: usize| arg(i).and_then(Value::as_bool);
    Some(match event.method {
        "onTextDelta" => E::TextDelta { text: text(0), full_text: text(1) },
        "onThinkingDelta" => E::ThinkingDelta { text: text(0) },
        "onThinkingStart" => E::ThinkingStart,
        "onThinkingEnd" => E::ThinkingEnd,
        "onToolStart" => E::ToolStart { tool_call_id: text(0), name: text(1), args: object(2) },
        "onToolArgsUpdate" => E::ToolArgsUpdate { tool_call_id: text(0), args: object(1).unwrap_or_default(), partial: flag(2) },
        "onToolActivity" => E::ToolActivity { tool_call_id: text(0) },
        "onToolResult" => E::ToolResult { tool_call_id: text(0), result: text(1), is_error: flag(2) },
        "onToolUsage" => E::ToolUsage { tool_call_id: text(0), usage: typed(arg(1))? },
        "onSubAgentUpdate" => E::SubAgentUpdate { parent_tool_call_id: text(0), snapshot: typed(arg(1))? },
        "onUserInputRequired" => E::UserInputRequired { tool_call_id: text(0), tool_name: text(1), schema: typed(arg(2))? },
        "onRetry" => E::Retry(typed(arg(0))?),
        "onCompaction" => E::Compaction { marker: typed(arg(0))? },
        "onCommandAnswer" => E::CommandAnswer(typed(arg(0))?),
        "onContextSize" => E::ContextSize { tokens: arg(0).and_then(Value::as_f64)?, model: arg(1).and_then(Value::as_str).map(str::to_owned), window_tokens: None },
        "onCallUsage" => E::CallUsage { usage: typed(arg(0))? },
        "onDone" => E::Done { message: arg(0).and_then(|v| typed(Some(v))) },
        "onAborted" => E::Aborted { message: arg(0).and_then(|v| typed(Some(v))) },
        "onError" => E::Error { error: text(0) },
        other => {
            eprintln!("[claude-code] unknown stream event {other}");
            return None;
        }
    })
}

impl StreamSink for Forward {
    fn emit(&self, event: StreamEvent) {
        if let Some(mapped) = stream_event(&event) {
            self.0.event(mapped);
        }
    }
}

fn address(handler: &server::Handler) -> usize {
    Arc::as_ptr(handler).cast::<u8>() as usize
}

pub struct ClaudeCodeAdapter {
    engine: ClaudeCodeProvider,
    /// One engine sink per server handler: the engine compares them by identity.
    sinks: Mutex<HashMap<usize, Weak<Forward>>>,
}

impl ClaudeCodeAdapter {
    pub fn new(engine: ClaudeCodeProvider) -> Self {
        Self { engine, sinks: Mutex::default() }
    }

    fn known(&self, handler: &server::Handler) -> Option<Sink> {
        let sinks = self.sinks.lock().unwrap_or_else(|p| p.into_inner());
        sinks.get(&address(handler)).and_then(Weak::upgrade).map(|s| s as Sink)
    }

    fn sink_for(&self, handler: server::Handler) -> Sink {
        let mut sinks = self.sinks.lock().unwrap_or_else(|p| p.into_inner());
        // A live entry holds its handler, so the address cannot be another's.
        if let Some(sink) = sinks.get(&address(&handler)).and_then(Weak::upgrade) {
            return sink;
        }
        sinks.retain(|_, s| s.strong_count() > 0);
        let key = address(&handler);
        let sink = Arc::new(Forward(handler));
        sinks.insert(key, Arc::downgrade(&sink));
        sink
    }
}

fn failed(error: topics_server_claude_code::api::Error) -> server::ProviderError {
    server::ProviderError(error.0)
}

/// The options of the contract the CLI engine reads, under its names.
fn cli_options(options: server::SendOptions) -> Map<String, Value> {
    let mut map = Map::new();
    for (key, value) in [
        ("model", options.model),
        ("rowId", options.row_id),
        ("resetFallbackContent", options.reset_fallback_content),
        ("slashContext", options.slash_context),
        ("resetFallbackSlashContext", options.reset_fallback_slash_context),
    ] {
        if let Some(value) = value {
            map.insert(key.into(), value.into());
        }
    }
    map.insert("fastMode".into(), options.fast_mode.into());
    map
}

fn reason(reason: server::AbortReason) -> AbortReason {
    match reason {
        server::AbortReason::User => AbortReason::User,
        server::AbortReason::Watchdog => AbortReason::Watchdog,
        server::AbortReason::ServerShutdown => AbortReason::ServerShutdown,
        server::AbortReason::Stall => AbortReason::Stall,
        server::AbortReason::Superseded => AbortReason::Superseded,
        server::AbortReason::WallClock => AbortReason::WallClock,
    }
}

#[async_trait]
impl server::Provider for ClaudeCodeAdapter {
    fn name(&self) -> &str {
        ClaudeCodeProvider::NAME
    }

    fn capabilities(&self) -> &[server::Capability] {
        use server::Capability as C;
        &[C::Streaming, C::CodingTasks, C::Tools, C::Sessions, C::Abort]
    }

    fn context_strategy(&self) -> Option<server::ContextStrategy> {
        Some(server::ContextStrategy::InlineSystem)
    }

    fn connected(&self) -> bool {
        self.engine.connected()
    }

    fn start(&self) {
        self.engine.start()
    }

    async fn stop(&self) {
        self.engine.stop().await
    }

    async fn send_chat(&self, session_key: &str, message: &str, handler: server::Handler, options: server::SendOptions) -> Result<server::SendOutcome, server::ProviderError> {
        let sink = self.sink_for(handler);
        let outcome = self.engine.send(session_key, message, sink, SendOptions { run_id: None, options: cli_options(options) }).await.map_err(failed)?;
        Ok(server::SendOutcome { run_id: outcome.run_id, not_sent: outcome.not_sent.then_some(true) })
    }

    async fn complete(&self, list: Vec<server::ChatMessage>, options: server::CompletionOptions) -> Result<server::CompletionResult, server::ProviderError> {
        let answer = self.engine.complete(&messages(list), &completion_options(&options)).await.map_err(failed)?;
        let usage = answer.usage.map(|u| server::CompletionUsage {
            prompt_tokens: u.prompt_tokens,
            completion_tokens: u.completion_tokens,
            cache_read_tokens: Some(u.cache_read_tokens),
            cache_creation_tokens: Some(u.cache_creation_tokens),
            cache_creation_1h_tokens: Some(u.cache_creation1h_tokens),
            model: u.model.as_ref().and_then(Value::as_str).map(str::to_owned),
            cost_usd: u.cost_usd,
        });
        Ok(server::CompletionResult { content: answer.content, usage, error: answer.error })
    }

    fn register_stream_handler(&self, session_key: &str, _run_id: Option<&str>, handler: server::Handler) {
        self.engine.register_stream_handler(session_key, self.sink_for(handler));
    }

    fn unregister_stream_handler(&self, session_key: &str, handler: Option<&server::Handler>) {
        match handler {
            None => self.engine.unregister_stream_handler(session_key, None),
            // A handler the engine never saw owns nothing.
            Some(handler) => {
                if let Some(sink) = self.known(handler) {
                    self.engine.unregister_stream_handler(session_key, Some(&sink));
                }
            }
        }
    }

    async fn abort(&self, session_key: &str, _run_id: Option<&str>, why: server::AbortReason) -> Result<(), server::ProviderError> {
        self.engine.abort(session_key, reason(why)).await;
        Ok(())
    }

    fn reattaches(&self) -> bool {
        true
    }

    async fn reattach(&self, session_key: &str, handler: server::Handler, row_id: Option<&str>) -> Result<server::ReattachState, server::ProviderError> {
        let sink = self.sink_for(handler);
        Ok(match self.engine.reattach(session_key, sink, row_id.map(str::to_owned)).await {
            Reattach::Completed => server::ReattachState::Completed,
            Reattach::Live => server::ReattachState::Live,
            Reattach::AwaitingInput => server::ReattachState::AwaitingInput,
            Reattach::Dead => server::ReattachState::Dead,
        })
    }

    fn adopts_woken_turns(&self) -> bool {
        true
    }

    fn adopt_woken_turn(&self, session_key: &str, handler: server::Handler, row_id: Option<&str>) -> bool {
        self.engine.adopt_woken_turn(session_key, self.sink_for(handler), row_id)
    }

    fn is_turn_process_alive(&self, session_key: &str) -> Option<bool> {
        Some(self.engine.is_turn_process_alive(session_key))
    }

    async fn resync_stream(&self, session_key: &str) -> bool {
        self.engine.resync_stream(session_key, None).await
    }

    fn has_background_work(&self, session_key: &str) -> bool {
        self.engine.has_background_work(session_key)
    }

    fn refresh_session_config(&self, session_key: &str, owed: &[String]) -> Option<server::ConfigRefresh> {
        let mut changes: Vec<OwedChange> = owed
            .iter()
            .filter_map(|c| match c.as_str() {
                "autonomy" => Some(OwedChange::Autonomy),
                "model" => Some(OwedChange::Model),
                "effort" => Some(OwedChange::Effort),
                _ => None,
            })
            .collect();
        Some(match self.engine.refresh_session_config(session_key, &mut changes) {
            "applied" => server::ConfigRefresh::Applied,
            "deferred-turn" => server::ConfigRefresh::DeferredTurn,
            "deferred-background" => server::ConfigRefresh::DeferredBackground,
            _ => server::ConfigRefresh::None,
        })
    }

    fn resumes_tool_responses(&self) -> bool {
        true
    }

    async fn resume_with_tool_response(&self, session_key: &str, tool_call_id: &str, response: Value) -> Result<(), server::ProviderError> {
        self.engine.resume_with_tool_response(session_key, tool_call_id, response).await.map_err(failed)
    }

    fn clear_pending_input(&self, session_key: &str, tool_call_id: &str) -> bool {
        self.engine.clear_pending_input(session_key, tool_call_id)
    }

    fn pending_input_since(&self, session_key: &str) -> Option<i64> {
        self.engine.pending_input_since(session_key)
    }

    async fn broker_turn_state(&self, session_key: &str, park: bool) -> Option<server::BrokerTurnState> {
        Some(match self.engine.broker_turn_state(session_key, park).await {
            TurnState::Open => server::BrokerTurnState::Open,
            TurnState::Idle => server::BrokerTurnState::Idle,
            TurnState::Unknown => server::BrokerTurnState::Unknown,
        })
    }

    async fn reset_session(&self, session_key: &str) -> Result<(), server::ProviderError> {
        self.engine.reset_session(session_key).await;
        Ok(())
    }

    async fn diagnose(&self) -> Option<server::Diagnostic> {
        typed(Some(&self.engine.diagnose().await))
    }

    async fn list_models(&self) -> Option<Result<Vec<String>, server::ProviderError>> {
        Some(Ok(self.engine.list_models().await))
    }

    fn effort_tier(&self) -> Option<String> {
        self.engine.effort_tier()
    }

    fn default_model(&self) -> Option<String> {
        Some(self.engine.default_model())
    }

    // An engine that declares windows says so even when it has none, as Bun does.
    fn declared_context_windows(&self) -> Option<serde_json::Value> {
        Some(crate::api::windows_value(self.model_context_windows()))
    }

    fn model_context_windows(&self) -> BTreeMap<String, f64> {
        self.engine.context_windows().into_iter().map(|(model, window)| (model, window as f64)).collect()
    }

    fn owns_session(&self, session_key: &str) -> Option<bool> {
        Some(self.engine.owns_session(session_key))
    }

    async fn has_pending_send(&self, session_key: &str) -> bool {
        self.engine.has_pending_send(session_key)
    }

    fn fast_mode(&self) -> Option<Value> {
        self.engine.fast_mode()
    }

    fn model_info(&self, models: &[String]) -> Option<Value> {
        Some(Value::Object(self.engine.model_info(models)))
    }

    fn subscription(&self) -> Option<Value> {
        self.engine.subscription().map(|s| json!(s))
    }

    async fn refresh_subscription(&self) {
        self.engine.refresh_subscription().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_callback_reads_as_the_servers_event() {
        let read = |method, args: Vec<Value>| stream_event(&StreamEvent { method, args }).map(|e| serde_json::to_value(e).unwrap_or_default());
        assert_eq!(read("onTextDelta", vec!["a".into(), "ba".into()]), Some(json!({ "type": "textDelta", "text": "a", "fullText": "ba" })));
        let aborted = read("onAborted", vec![json!({ "turnEnd": { "end": "cancelled", "cause": "user" } })]);
        assert_eq!(aborted.and_then(|v| v["message"]["turnEnd"]["cause"].as_str().map(str::to_owned)), Some("user".into()));
        let usage = read("onCallUsage", vec![json!({ "inputTokens": 1, "outputTokens": 2, "cacheRead": 0, "cacheCreation": 0, "cacheCreation1h": 0 })]);
        assert_eq!(usage.map(|v| v["usage"]["outputTokens"].clone()), Some(json!(2.0)));
        assert_eq!(read("onNothing", vec![]), None);
    }

    #[test]
    fn the_options_of_the_chat_route_reach_the_cli_under_its_names() {
        let sent = json!({
            "model": "m", "rowId": "r", "slashContext": "<context>new</context>", "fastMode": true,
            "resetFallbackContent": "whole", "resetFallbackSlashContext": "<context>all</context>",
        });
        assert_eq!(Value::Object(cli_options(serde_json::from_value(sent.clone()).unwrap())), sent);
    }
}
