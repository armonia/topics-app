//! `chat-fallback.ts`: the HTTP path of a provider without streaming.

use serde_json::{json, Value};

use super::{end_turn_attention, finalize_turn_activity, js, obj, sse_answer, start_turn_attention, Answer, TurnScope};
use crate::ports::IntakePort;

/// The `catch` of `chat.ts` around the fallback.
#[derive(Debug)]
pub enum FallbackFail {
    Aborted,
    Unreachable(String),
}

impl FallbackFail {
    pub fn answer(&self) -> Answer {
        match self {
            FallbackFail::Aborted => Answer::json(504, json!({ "error": "Request timeout (5 min)" })),
            FallbackFail::Unreachable(error) => Answer::json(502, json!({ "error": format!("Gateway unreachable: {error}") })),
        }
    }
}

struct Turn<'a> {
    topic: Option<&'a Value>,
    topic_id: Option<Value>,
    key: &'a str,
}

fn message_new(port: &impl IntakePort, turn: &Turn<'_>, id: Option<&Value>, content: &str) {
    port.broadcast_all(obj(vec![
        ("type", Some("message:new".into())), ("topicId", turn.topic_id.clone()), ("sessionKey", Some(turn.key.into())),
        ("role", Some("assistant".into())), ("messageId", id.cloned()), ("content", Some(content.into())), ("preview", Some(js::slice(content, 100).into())),
    ]));
}

fn append_answer(port: &impl IntakePort, key: &str, content: &str) -> Result<Value, FallbackFail> {
    port.append_local_message(key, "assistant", &Value::from(content), None, None, None).map_err(FallbackFail::Unreachable)
}

/// `messages` are the `finalMessages` of the context assembly. Ends the request.
pub async fn run_http_fallback(port: &impl IntakePort, scope: &TurnScope, messages: &Value) -> Result<Answer, FallbackFail> {
    let answer = fallback(port, scope, messages).await;
    super::end_request(port, scope);
    answer
}

async fn fallback(port: &impl IntakePort, scope: &TurnScope, messages: &Value) -> Result<Answer, FallbackFail> {
    let key = scope.session_key.as_str();
    let provider = scope.topic_provider.name.as_str();
    let topic = scope.matched_topic.as_ref();
    let turn = Turn { topic, topic_id: topic.and_then(|t| t.get("id")).cloned(), key };
    if !scope.topic_provider.has_stream_http {
        let content = port.complete(provider, messages, key).await.map_err(FallbackFail::Unreachable)?;
        if let Some(carry) = &scope.carry {
            port.relay_heard(carry);
        }
        let stored = append_answer(port, key, &content)?;
        if turn.topic.is_some() {
            message_new(port, &turn, stored.get("id"), &content);
        }
        return Ok(Answer::Sse { body: sse_answer(&content) });
    }
    let reply = port.stream_http(provider, messages, key).await.map_err(|(aborted, error)| if aborted { FallbackFail::Aborted } else { FallbackFail::Unreachable(error) })?;
    let ok = (200..300).contains(&reply.status);
    if let (true, Some(carry)) = (ok, &scope.carry) {
        port.relay_heard(carry);
    }
    if !ok {
        let error = if reply.status == 429 || mentions_rate_limit(&reply.text) {
            "⚠️ Rate limit reached. The AI service is temporarily overloaded. Please wait a moment and try again.".to_string()
        } else {
            format!("⚠️ AI service error ({}). Please try again.", reply.status)
        };
        let partial = port.create_partial_message(key);
        let partial_id = js::display_opt(partial.get("id"));
        port.update_last_message(key, json!({ "content": error, "endReason": "error" }), &partial_id);
        if let Some(topic) = topic {
            port.broadcast_all(obj(vec![("type", Some("stream:error".into())), ("sessionKey", Some(key.into())), ("topicId", turn.topic_id.clone()), ("error", Some(error.as_str().into()))]));
            message_new(port, &turn, partial.get("id"), &error);
            port.broadcast_all(obj(vec![
                ("type", Some("stream:end".into())), ("sessionKey", Some(key.into())), ("topicId", turn.topic_id.clone()), ("messageId", partial.get("id").cloned()),
                ("reason", Some("error".into())), ("error", Some(error.as_str().into())), ("dispatched", scope.dispatched.then_some(Value::Bool(true))),
            ]));
            start_turn_attention(port, Some(topic), scope.board_agent_turn);
            end_turn_attention(port, Some(topic), &json!({ "messageId": partial_id, "reason": "error", "error": error, "dispatched": scope.board_agent_turn }), None, None);
            finalize_turn_activity(port, topic, true);
        }
        return Ok(Answer::Sse { body: sse_answer(&error) });
    }
    if reply.content_type.contains("application/json") {
        let data: Value = serde_json::from_str(&reply.text).map_err(|e| FallbackFail::Unreachable(e.to_string()))?;
        let content = data["choices"][0]["message"]["content"].as_str().unwrap_or("").to_string();
        if !scope.global_orchestrator {
            port.detect_localhost_auto_nav(&content, topic);
        }
        if js::truthy(&data["usage"]) {
            let model = data["model"].as_str().filter(|m| !m.is_empty()).unwrap_or("unknown");
            let tokens = |name: &str| data["usage"][name].as_f64().unwrap_or(0.0);
            port.record_usage(key, turn.topic_id.as_ref().and_then(Value::as_str), model, tokens("prompt_tokens"), tokens("completion_tokens"));
        }
        // An empty completion writes no row and announces nothing.
        if !content.is_empty() {
            let stored = append_answer(port, key, &content)?;
            if let Some(topic) = topic {
                message_new(port, &turn, stored.get("id"), &content);
                start_turn_attention(port, Some(topic), scope.board_agent_turn);
                end_turn_attention(port, Some(topic), &json!({ "messageId": stored["id"], "completed": true, "dispatched": scope.board_agent_turn }), None, Some(&content));
                finalize_turn_activity(port, topic, true);
            }
        }
        if let Some(topic) = topic.filter(|t| !js::truthy(&t["projectPath"]) && !scope.global_orchestrator) {
            // Bun waits 100 ms and retries while the database is busy: the port's to do.
            port.auto_bind_project(topic);
        }
        return Ok(Answer::Sse { body: sse_answer(&content) });
    }
    // Streaming, without tool visibility from the body itself.
    let partial = port.create_partial_message(key);
    let partial_id = js::display_opt(partial.get("id"));
    port.start_stream(
        key,
        &partial_id,
        port.turn_survives_restart(port.provider_survives_restart(provider), scope.dispatched),
        port.provider_survives_restart(provider),
    );
    start_turn_attention(port, topic, scope.board_agent_turn);
    port.broadcast_all(obj(vec![
        ("type", Some("stream:start".into())), ("sessionKey", Some(key.into())), ("topicId", turn.topic_id.clone()), ("messageId", partial.get("id").cloned()),
        ("resumedBy", (scope.resume_attempt > 0).then(|| "server".into())),
    ]));
    let run_id = format!("http:{}", port.new_uuid());
    port.register_stream_handler(provider, key, Some(&run_id));
    port.consume_gateway(key, &partial_id);
    // The body of this answer is the gateway consumer's.
    Ok(Answer::Sse { body: String::new() })
}

fn mentions_rate_limit(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.match_indices("rate").any(|(at, _)| {
        let rest = &lower[at + 4..];
        rest.starts_with("limit") || rest.chars().next().is_some_and(|c| !matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}') && rest[c.len_utf8()..].starts_with("limit"))
    })
}

/// The tool events that arrive over the socket while the HTTP body streams.
pub struct GatewayTools<'a, P: IntakePort> {
    pub port: &'a P,
    pub session_key: &'a str,
    pub topic_id: Option<Value>,
    pub partial_id: &'a str,
}

impl<P: IntakePort> GatewayTools<'_, P> {
    fn send(&self, frame: Value) {
        match self.topic_id.as_ref().and_then(Value::as_str).filter(|t| !t.is_empty()) {
            Some(id) => self.port.broadcast_to_topic(id, frame),
            None => self.port.broadcast_all(frame),
        }
    }

    fn frame(&self, kind: &str, rest: Vec<(&str, Option<Value>)>) -> Value {
        let mut pairs = vec![("type", Some(kind.into())), ("sessionKey", Some(self.session_key.into())), ("topicId", self.topic_id.clone())];
        pairs.extend(rest);
        obj(pairs)
    }

    pub fn tool_start(&self, tool_call_id: &str, name: &str, args: Option<Value>, content_offset: usize) {
        let call = json!({ "id": tool_call_id, "name": name, "args": args.unwrap_or_else(|| json!({})), "status": "running", "contentOffset": content_offset });
        self.port.add_tool_call(self.session_key, call.clone(), self.partial_id);
        self.send(self.frame("stream:tool_call", vec![("toolCall", Some(call))]));
    }

    pub fn tool_update(&self, tool_call_id: &str, partial_result: &str) {
        self.send(self.frame("stream:tool_update", vec![("toolCallId", Some(tool_call_id.into())), ("partialResult", Some(partial_result.into()))]));
    }

    pub fn tool_result(&self, tool_call_id: &str, result: &str) {
        self.port.update_tool_call_result(self.session_key, tool_call_id, result, self.partial_id);
        self.send(self.frame("stream:tool_result", vec![("toolCallId", Some(tool_call_id.into())), ("status", Some("success".into())), ("result", Some(result.into()))]));
    }
}

/// The body ended with `[DONE]`.
pub fn gateway_done(port: &impl IntakePort, scope: &TurnScope, partial_id: &str, content: &str) {
    let key = scope.session_key.as_str();
    port.unregister_stream_handler(&scope.topic_provider.name, key);
    let Some(topic) = &scope.matched_topic else { return };
    let turn = Turn { topic: Some(topic), topic_id: topic.get("id").cloned(), key };
    message_new(port, &turn, Some(&partial_id.into()), content);
    port.broadcast_all(obj(vec![
        ("type", Some("stream:end".into())), ("sessionKey", Some(key.into())), ("topicId", turn.topic_id.clone()), ("messageId", Some(partial_id.into())),
        ("completed", Some(true.into())), ("dispatched", scope.dispatched.then_some(Value::Bool(true))),
    ]));
    end_turn_attention(port, Some(topic), &json!({ "messageId": partial_id, "completed": true, "dispatched": scope.board_agent_turn }), None, Some(content));
    finalize_turn_activity(port, topic, true);
}

/// The body ended abruptly.
pub fn gateway_stream_end(port: &impl IntakePort, scope: &TurnScope, partial_id: &str) {
    port.unregister_stream_handler(&scope.topic_provider.name, &scope.session_key);
    if let Some(topic) = &scope.matched_topic {
        end_turn_attention(port, Some(topic), &json!({ "messageId": partial_id, "dispatched": scope.board_agent_turn }), None, None);
        finalize_turn_activity(port, topic, true);
    }
}
