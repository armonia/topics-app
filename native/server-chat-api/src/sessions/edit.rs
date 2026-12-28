//! `server/routes/edit.ts`: `POST /api/messages/:id/{edit,regenerate}`: a new
//! sibling and the reply streamed under it.

use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::Response;
use serde_json::{json, Value};
use topics_server_core::js;

use super::{one_param, set, text_of, truthy, Answer};
use crate::ports::{EditFailure, EditPorts, SessionReply};

const COORDINATOR_REFUSAL: &str = "editing and regeneration are unavailable for the global coordinator";
const CHILD_REFUSAL: &str = "editing and regeneration are unavailable in a sub-agent's chat: write to it instead";

pub enum EditAnswer {
    Json(Answer),
    /// A whole event stream, when the provider has no streaming of its own.
    Sse(String),
    /// The provider's refusal, passed on with its status.
    Refused { status: u16, text: String },
    /// The reply as it comes.
    Stream(Body),
}

impl EditAnswer {
    pub fn into_response(self) -> Response {
        let (status, body, kind, keep_alive) = match self {
            EditAnswer::Json(answer) => return answer.into_response(),
            EditAnswer::Sse(text) => (200, Body::from(text), "text/event-stream", false),
            EditAnswer::Refused { status, text } => (status, Body::from(text), "application/json", false),
            EditAnswer::Stream(body) => (200, body, "text/event-stream", true),
        };
        let mut response = Response::new(body);
        *response.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let headers = response.headers_mut();
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(kind));
        if kind == "text/event-stream" {
            headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
        }
        if keep_alive {
            headers.insert(header::CONNECTION, HeaderValue::from_static("keep-alive"));
        }
        response
    }
}

/// What the stream consumer calls when the reply is complete.
pub fn stream_done(ports: &dyn EditPorts, session_key: &str, topic_id: Option<&str>, message_id: &str) {
    let topic = topic_id.map(Value::from);
    ports.broadcast(super::object(vec![("type", Some("stream:end".into())), ("sessionKey", Some(session_key.into())), ("topicId", topic), ("messageId", Some(message_id.into()))]));
    if let Some(topic_id) = topic_id {
        // A regenerated answer is a finished turn like any other.
        ports.turn_ended(topic_id, json!({ "turnId": message_id, "outcome": "done" }));
        ports.update_unread_count(topic_id);
    }
}

/// What the stream consumer calls when the reply was cut short.
pub fn stream_cut(ports: &dyn EditPorts, topic_id: Option<&str>) {
    if let Some(topic_id) = topic_id {
        ports.turn_ended(topic_id, json!({}));
        ports.update_unread_count(topic_id);
    }
}

/// A spawned child's chat, where an edit would rewrite an answer its parent already got.
fn spawned_child_chat(ports: &dyn EditPorts, key: &str) -> bool {
    ports.subagent_by_session_key(key).is_some_and(|row| row["runtime"] == "topics" && !ports.is_adopted_subagent(text_of(&row, "id")))
}

struct Regenerate {
    truncate_after_anchor: bool,
    evidence: Value,
}

fn stream_reply(ports: &dyn EditPorts, key: &str, user_id: &str, content: &Value, opts: Regenerate) -> EditAnswer {
    let failed = |answer: Answer| EditAnswer::Json(answer);
    let topic = ports.topic_by_session_key(key);
    let provider = match ports.resolve_edit_provider(topic.as_ref()) {
        Ok(provider) => provider,
        Err(error) => return failed(Answer::error(500, &error)),
    };
    let topic_id = topic.as_ref().map(|t| text_of(t, "id").to_string());
    let mut thread = ports.load_active_thread(key);
    // Regenerate: the model must not see the answer it is replacing.
    if opts.truncate_after_anchor {
        if let Some(at) = thread.iter().position(|m| m["id"] == user_id) {
            thread.truncate(at + 1);
        }
    }
    // This pass has no tools: the prompt says so, and carries what the old turn measured.
    let block = ports.regeneration_prompt_block(&opts.evidence);
    // No tools here, so a cited file is read for the model and handed over whole.
    let cited = ports.cited_files(&thread);
    let messages: Vec<Value> = if topic.is_some() {
        let asked = content.as_str().map_or_else(|| content.clone(), |text| format!("{cited}{}", ports.told_with_mentions(text, topic.as_ref())).into());
        let payload = ports.assemble_context(key, &provider, &asked, user_id, &thread);
        let mut messages = payload["history"].as_array().cloned().unwrap_or_default();
        let user = super::js_string(&payload["userContent"]);
        messages.push(json!({ "role": "user", "content": format!("{user}\n\n{block}") }));
        messages
    } else {
        let mut messages: Vec<Value> = thread.iter().map(|m| json!({ "role": m["role"], "content": m["content"] })).collect();
        messages.push(json!({ "role": "user", "content": format!("{cited}{block}") }));
        messages
    };
    let failure = |error: EditFailure| match error {
        EditFailure::Aborted => failed(Answer::error(504, "Request timeout")),
        EditFailure::Other(message) => failed(Answer::error(502, &format!("Gateway unreachable: {message}"))),
    };

    if !ports.has_stream_http(&provider) {
        let text = match ports.complete(&provider, key, &messages) {
            Ok(text) => text,
            Err(error) => return failure(error),
        };
        // A sibling of the anchor, never the tail of the thread.
        let row = ports.create_branch_partial(key, user_id);
        ports.finish_row(key, &row, &text);
        if let Some(topic_id) = &topic_id {
            // `slice(0, 100)` counts UTF-16 units.
            let units: Vec<u16> = text.encode_utf16().take(100).collect();
            ports.broadcast(json!({
                "type": "message:new", "topicId": topic_id, "sessionKey": key, "role": "assistant", "messageId": row,
                "content": text, "preview": String::from_utf16_lossy(&units),
            }));
        }
        let quoted = js::stringify(&Value::from(text.as_str()));
        return EditAnswer::Sse(format!(
            "data: {{\"choices\":[{{\"index\":0,\"delta\":{{\"role\":\"assistant\"}}}}]}}\n\ndata: {{\"choices\":[{{\"index\":0,\"delta\":{{\"content\":{quoted}}},\"finish_reason\":\"stop\"}}]}}\n\ndata: [DONE]\n\n"
        ));
    }
    match ports.open_http_stream(&provider, key, &messages) {
        Err(error) => return failure(error),
        Ok(SessionReply::Refused { status, text }) => return EditAnswer::Refused { status, text },
        Ok(SessionReply::Ok) => {}
    }
    let row = ports.create_branch_partial(key, user_id);
    ports.start_stream(key, &row, &provider);
    let mut frame = super::object(vec![("type", Some("stream:start".into())), ("sessionKey", Some(key.into())), ("topicId", topic_id.clone().map(Value::from))]);
    set(&mut frame, "messageId", row.clone().into());
    ports.broadcast(frame);
    if let Some(topic_id) = &topic_id {
        ports.turn_started(topic_id);
    }
    EditAnswer::Stream(ports.pipe_stream(key, topic_id.as_deref(), &row))
}

pub fn edit(ports: &dyn EditPorts, method: &str, path: &str, headers: &HeaderMap, body: &[u8]) -> Option<EditAnswer> {
    if method != "POST" {
        return None;
    }
    let refuse = |status, message: &str| Some(EditAnswer::Json(Answer::error(status, message)));
    let coded = |status, message: &str, code: &str| Some(EditAnswer::Json(Answer::coded(status, message, code)));
    let guards = |key: &str| -> Option<Option<EditAnswer>> {
        if spawned_child_chat(ports, key) {
            return Some(coded(409, CHILD_REFUSAL, "subagent_chat"));
        }
        if ports.is_global_orchestrator_session(key) {
            return Some(coded(403, COORDINATOR_REFUSAL, "orchestrator_topic_invariant"));
        }
        None
    };
    match one_param(path, "/api/messages/:id/edit") {
        Err(answer) => return Some(EditAnswer::Json(answer)),
        Ok(None) => {}
        Ok(Some(id)) => {
            let body = super::read_json(body);
            let content = &body["content"];
            if !truthy(content) {
                return refuse(400, "content required");
            }
            let Some(original) = ports.get_message_by_id(&id) else { return refuse(404, "message not found") };
            let Some(key) = ports.message_session_key(&id).filter(|k| !k.is_empty()) else { return refuse(404, "session not found") };
            if let Some(refusal) = guards(&key) {
                return refusal;
            }
            // The second door a person's prompt comes in by: it keeps its author.
            let author = ports.author_of_request(headers);
            let new_id = match original["parentId"].as_str().filter(|p| !p.is_empty()) {
                Some(parent) => ports.create_branch_message(&key, parent, content, &author),
                None => ports.create_root_sibling(&key, text_of(&original, "role"), content, &author),
            };
            return Some(stream_reply(ports, &key, &new_id, content, Regenerate { truncate_after_anchor: false, evidence: Value::Null }));
        }
    }
    let id = match one_param(path, "/api/messages/:id/regenerate") {
        Err(answer) => return Some(EditAnswer::Json(answer)),
        Ok(id) => id?,
    };
    let Some(message) = ports.get_message_by_id(&id) else { return refuse(404, "message not found") };
    if message["role"] != "assistant" {
        return refuse(400, "only assistant messages can be regenerated");
    }
    let Some(key) = ports.message_session_key(&id).filter(|k| !k.is_empty()) else { return refuse(404, "session not found") };
    if let Some(refusal) = guards(&key) {
        return refusal;
    }
    // A turn the CLI opened by itself is a turn in flight too.
    if ports.is_streaming(&key) || ports.is_turn_open(&key) {
        return refuse(409, "a response is already streaming for this session");
    }
    let Some(anchor_id) = message["parentId"].as_str().filter(|p| !p.is_empty()) else { return refuse(400, "message has no parent user message") };
    let Some(anchor) = ports.get_message_by_id(anchor_id) else { return refuse(404, "parent message not found") };
    let evidence = message["toolCalls"].clone();
    Some(stream_reply(ports, &key, anchor_id, &anchor["content"], Regenerate { truncate_after_anchor: true, evidence }))
}
