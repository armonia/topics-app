//! The provider contract over [`NativeProvider`].

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};
use topics_server_providers::api as contract;
use topics_server_providers::api::{Handler, ProviderError, StreamEvent};

use crate::api::{StopCause, StreamHandler};
use crate::session::detached::ReattachOutcome;
use crate::session::provider::{CompleteOptions, SendOptions};
use crate::session::NativeProvider;

/// The loop's callbacks as the provider contract's events.
struct Events(Handler);

fn text(args: &[Value], at: usize) -> String {
    args.get(at).and_then(Value::as_str).unwrap_or("").to_string()
}

fn object(args: &[Value], at: usize) -> serde_json::Map<String, Value> {
    args.get(at).and_then(Value::as_object).cloned().unwrap_or_default()
}

fn decoded<T: serde::de::DeserializeOwned>(value: Option<&Value>) -> Option<T> {
    serde_json::from_value(value?.clone()).ok()
}

/// The event of one callback; `None` for a name the contract does not have.
fn event_of(event: &str, args: &[Value]) -> Option<StreamEvent> {
    let id = || text(args, 0);
    Some(match event {
        "onTextDelta" => StreamEvent::TextDelta { text: text(args, 0), full_text: text(args, 1) },
        "onThinkingStart" => StreamEvent::ThinkingStart,
        "onThinkingDelta" => StreamEvent::ThinkingDelta { text: text(args, 0) },
        "onThinkingEnd" => StreamEvent::ThinkingEnd,
        "onToolStart" => StreamEvent::ToolStart { tool_call_id: id(), name: text(args, 1), args: Some(object(args, 2)) },
        "onToolExecStart" => StreamEvent::ToolExecStart { tool_call_id: id() },
        "onToolUpdate" => StreamEvent::ToolUpdate { tool_call_id: id(), partial_result: text(args, 1) },
        "onToolArgsUpdate" => {
            StreamEvent::ToolArgsUpdate { tool_call_id: id(), args: object(args, 1), partial: args.get(2).and_then(|o| o["partial"].as_bool()) }
        }
        "onToolActivity" => StreamEvent::ToolActivity { tool_call_id: id() },
        "onRetry" => StreamEvent::Retry(decoded(args.first())?),
        "onUserInputRequired" => StreamEvent::UserInputRequired { tool_call_id: id(), tool_name: text(args, 1), schema: decoded(args.get(2))? },
        "onToolResult" => StreamEvent::ToolResult { tool_call_id: id(), result: text(args, 1), is_error: args.get(2).and_then(Value::as_bool) },
        "onCompaction" => StreamEvent::Compaction { marker: decoded(args.first())? },
        "onCallUsage" => StreamEvent::CallUsage { usage: decoded(args.first())? },
        "onDone" => StreamEvent::Done { message: decoded(args.first()) },
        "onAborted" => StreamEvent::Aborted { message: decoded(args.first()) },
        "onError" => StreamEvent::Error { error: text(args, 0) },
        _ => return None,
    })
}

impl StreamHandler for Events {
    fn event(&self, event: &str, args: Vec<Value>) {
        match event_of(event, &args) {
            Some(out) => self.0.event(out),
            None => eprintln!("[native] the event {event} has no form in the provider contract"),
        }
    }
}

fn cause(reason: contract::AbortReason) -> StopCause {
    use contract::AbortReason as R;
    match reason {
        R::User => StopCause::User,
        R::Watchdog => StopCause::Watchdog,
        R::ServerShutdown => StopCause::ServerShutdown,
        R::Stall => StopCause::Stall,
        R::Superseded => StopCause::Superseded,
        R::WallClock => StopCause::WallClock,
    }
}

fn role(role: contract::ChatRole) -> &'static str {
    if role == contract::ChatRole::Assistant {
        "assistant"
    } else {
        "user"
    }
}

fn messages(list: &[contract::ChatMessage]) -> Vec<Value> {
    list.iter().map(|m| json!({ "role": role(m.role), "content": m.content })).collect()
}

/// `SendOptions` of the contract carries no `systemPrompt`: no caller has one.
pub struct Contract(pub NativeProvider);

#[async_trait]
impl contract::Provider for Contract {
    fn name(&self) -> &str {
        NativeProvider::NAME
    }
    fn capabilities(&self) -> &[contract::Capability] {
        use contract::Capability::*;
        &[Streaming, CodingTasks, Tools, Thinking, Sessions, Abort, ToolPhases, History]
    }
    fn context_strategy(&self) -> Option<contract::ContextStrategy> {
        Some(contract::ContextStrategy::InlineSystem)
    }
    fn connected(&self) -> bool {
        self.0.connected()
    }
    fn start(&self) {
        if tokio::runtime::Handle::try_current().is_ok() {
            self.0.start();
        }
    }
    async fn stop(&self) {
        self.0.stop();
    }

    async fn send_chat(&self, session_key: &str, message: &str, handler: Handler, options: contract::SendOptions) -> Result<contract::SendOutcome, ProviderError> {
        let options = SendOptions {
            model: options.model,
            history: messages(&options.history.unwrap_or_default()),
            turn_id: options.turn_id,
            continuation: options.continuation,
            message_rows: options.message_rows.unwrap_or(1),
            slash_context: options.slash_context,
            stable_context: options.stable_context,
            system_prompt: None,
        };
        // On its own task: a caller that stops waiting does not cut the turn.
        let (provider, key, message) = (self.0.clone(), session_key.to_string(), message.to_string());
        let turn = tokio::spawn(async move { provider.send_chat(&key, &message, Arc::new(Events(handler)), options).await });
        let sent = turn.await.map_err(|e| ProviderError(format!("the turn stopped: {e}")))?;
        Ok(contract::SendOutcome { run_id: None, not_sent: (!sent).then_some(true) })
    }

    async fn complete(&self, list: Vec<contract::ChatMessage>, options: contract::CompletionOptions) -> Result<contract::CompletionResult, ProviderError> {
        let options = CompleteOptions {
            model: options.model,
            reasoning_effort: options.reasoning_effort,
            purpose: options.purpose,
            timeout_ms: options.timeout_ms,
        };
        let mut out = self.0.complete(&messages(&list), &options).await.map_err(|e| ProviderError(e.to_string()))?;
        Ok(contract::CompletionResult {
            content: out["content"].as_str().unwrap_or("").to_string(),
            usage: serde_json::from_value(out["usage"].take()).ok(),
            error: None,
        })
    }

    async fn abort(&self, session_key: &str, _run_id: Option<&str>, reason: contract::AbortReason) -> Result<(), ProviderError> {
        self.0.abort(session_key, cause(reason)).await;
        Ok(())
    }

    fn reattaches(&self) -> bool {
        self.0.reattach_enabled()
    }
    async fn reattach(&self, session_key: &str, handler: Handler, _row_id: Option<&str>) -> Result<contract::ReattachState, ProviderError> {
        Ok(match self.0.reattach(session_key, Arc::new(Events(handler))).await {
            ReattachOutcome::Completed => contract::ReattachState::Completed,
            ReattachOutcome::Live => contract::ReattachState::Live,
            ReattachOutcome::AwaitingInput => contract::ReattachState::AwaitingInput,
            ReattachOutcome::Dead => contract::ReattachState::Dead,
        })
    }

    fn is_turn_process_alive(&self, session_key: &str) -> Option<bool> {
        Some(self.0.is_turn_process_alive(session_key))
    }
    async fn resync_stream(&self, session_key: &str) -> bool {
        self.0.resync_stream(session_key).await
    }
    fn owns_session(&self, session_key: &str) -> Option<bool> {
        Some(self.0.owns_session(session_key))
    }
    async fn reset_session(&self, session_key: &str) -> Result<(), ProviderError> {
        self.0.reset_session(session_key);
        Ok(())
    }
    fn context_epoch(&self, session_key: &str) -> Option<u64> {
        Some(self.0.context_epoch(session_key))
    }
    fn completion_model(&self, options: &contract::CompletionOptions) -> Option<String> {
        Some(self.0.completion_model(options.model.as_deref()))
    }
    fn default_model(&self) -> Option<String> {
        Some(self.0.default_model())
    }
    async fn list_models(&self) -> Option<Result<Vec<String>, ProviderError>> {
        Some(Ok(self.0.list_models().await))
    }
    // An engine that declares windows says so even when it has none, as Bun does.
    fn declared_context_windows(&self) -> Option<serde_json::Value> {
        Some(topics_server_providers::api::windows_value(self.model_context_windows()))
    }

    fn model_context_windows(&self) -> std::collections::BTreeMap<String, f64> {
        self.0.context_windows().into_iter().collect()
    }
    fn subscription(&self) -> Option<Value> {
        Some(self.0.subscription()).filter(|v| !v.is_null())
    }
    async fn refresh_subscription(&self) {
        self.0.refresh_subscription().await;
    }
    async fn diagnose(&self) -> Option<contract::Diagnostic> {
        serde_json::from_value(self.0.diagnose().await).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_callbacks_of_the_loop_become_events_of_the_contract() {
        let done = json!({"result":"ok","turnEnd":{"end":"end_turn"},"usage":{"inputTokens":3}});
        let Some(StreamEvent::Done { message: Some(message) }) = event_of("onDone", &[done]) else { panic!("no done") };
        assert_eq!(message.result.as_deref(), Some("ok"));
        let Some(StreamEvent::ToolResult { is_error, .. }) = event_of("onToolResult", &[json!("t1"), json!("no"), json!(true)]) else { panic!() };
        assert_eq!(is_error, Some(true));
        for (name, args) in [
            ("onRetry", vec![json!({"attempt":1,"maxAttempts":2,"delayMs":5,"reason":"r"})]),
            ("onCompaction", vec![json!({"trigger":"auto","preTokens":9,"postTokens":1})]),
            ("onUserInputRequired", vec![json!("t"), json!("ask_user_question"), json!({"kind":"raw","rawInput":{}})]),
            ("onCallUsage", vec![json!({"inputTokens":1,"outputTokens":1,"cacheRead":0,"cacheCreation":0,"cacheCreation1h":0,"model":"m"})]),
        ] {
            assert!(event_of(name, &args).is_some(), "{name}");
        }
    }
}
