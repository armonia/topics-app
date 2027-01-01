//! `chat-run.ts`: what goes to the provider, and what happens when it settles.

use serde_json::{json, Map, Value};

use super::{js, TurnScope};
use crate::ports::{IntakePort, StreamSeam};

/// How the turn is driven: there is no falling back from one to another.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendMode {
    Send,
    Reattach,
    Woken,
}

#[derive(Debug, Clone)]
pub struct SendPlan {
    pub mode: SendMode,
    pub user_content: Value,
    /// `sendOptions`.
    pub options: Value,
    /// The inline dedup scope, when the context was deduplicated and marked.
    pub rekey_from: Option<String>,
    /// An undo of the marking is held by the port.
    pub marked_inline: bool,
    pub sent_epoch: Option<i64>,
}

/// Composes the payload of the turn from the assembled envelope. The caller
/// registers nothing: the handler is registered here, before the send.
pub async fn prepare_send(port: &impl IntakePort, turn: &TurnScope, envelope: &Value, partial_id: &str, turn_id: Option<&str>) -> SendPlan {
    let key = &turn.session_key;
    let provider = turn.topic_provider.name.as_str();
    let topic = turn.matched_topic.as_ref();
    let topic_id = topic.and_then(|t| t["id"].as_str());
    let mut envelope = envelope.clone();
    if envelope.is_object() {
        envelope["providerName"] = provider.into();
        envelope["providerStrategy"] = port.provider_strategy(provider);
    }
    let asked = js::display(&envelope["userMessage"]["content"]);
    let said = |envelope: &mut Value, tail: String| {
        if envelope["userMessage"].is_object() {
            envelope["userMessage"]["content"] = format!("{asked}\n\n{tail}").into();
        }
    };
    // A card agent past the context ceiling is compacted before the turn, or nudged.
    if !turn.is_reattach && !turn.is_woken {
        let ceiling = port.enforce_context_ceiling(key, topic_id, provider).await;
        if ceiling["action"] == "nudge" {
            said(&mut envelope, port.delegation_nudge(&ceiling["used"]));
        }
    }
    // Memory recall of the native engine, after the person's words. Never in a
    // limited chat (CHAT-FORK-08): the cards are the owner's.
    if provider == "topics" && !port.is_limited_chat(key) {
        let working_dir = envelope["sessionMeta"]["workingDir"].as_str().map(str::to_string);
        if let Some(recall) = port.recall_memory(&asked, working_dir.as_deref()).await.filter(|r| !r.is_empty()) {
            // The TypeScript appends to the original words: a nudge is replaced.
            said(&mut envelope, format!("<memory-recall>\n{recall}\n</memory-recall>"));
        }
    }
    port.push_snapshot(&envelope);

    let dedup_off = port.inline_dedup_off();
    let sent_epoch = if dedup_off { None } else { port.context_epoch(provider, key) };
    let scope = (!dedup_off).then(|| port.inline_scope(port.claude_session_id(key).as_deref(), port.compaction_count(key), sent_epoch)).filter(|s| !s.is_empty());
    let slash_cwd = topic.and_then(|t| port.resolve_topic_cwd(t));
    let cli_key = (provider == "claude-code").then_some(key.as_str());
    let payload = port.adapt_envelope(&envelope, scope.as_deref(), slash_cwd.as_deref(), cli_key);
    let slots = js::truthy(&payload["inlineSlots"]);
    let marked = match &scope {
        Some(scope) if slots => port.mark_inline_sent(key, scope, &payload),
        _ => false,
    };

    port.register_stream_handler(provider, key, None);
    let mut options = Map::new();
    options.insert("rowId".into(), partial_id.into());
    if let Some(turn_id) = turn_id.filter(|t| !t.is_empty()) {
        options.insert("turnId".into(), turn_id.into());
    }
    if turn.continuation {
        options.insert("continuation".into(), true.into());
    }
    for name in ["slashContext", "stableContext"] {
        if let Some(value) = payload.get(name) {
            options.insert(name.into(), value.clone());
        }
    }
    if let Some(model) = &turn.override_model {
        options.insert("model".into(), model.as_str().into());
    }
    // Carried answers are rows of their own and part of this message.
    if !turn.carried.is_empty() {
        options.insert("messageRows".into(), (turn.carried.len() + 1).into());
    }
    if turn.fast_mode_active {
        options.insert("fastMode".into(), true.into());
    }
    // The whole context too, for a CLI session that dies and is minted again.
    if scope.is_some() && slots {
        let full = port.adapt_envelope(&envelope, None, slash_cwd.as_deref(), cli_key);
        for (name, from) in [("resetFallbackContent", "userContent"), ("resetFallbackSlashContext", "slashContext")] {
            if full.get(from) != payload.get(from) {
                if let Some(value) = full.get(from) {
                    options.insert(name.into(), value.clone());
                }
            }
        }
    }
    if let Some(history) = payload.get("history").filter(|h| js::truthy(h)) {
        options.insert("history".into(), history.clone());
    }
    // SDK providers get the browser and control tools.
    if port.is_passthrough_provider(provider) && !turn.global_orchestrator {
        options.insert("tools".into(), Value::Array(port.passthrough_tools(port.has_browser_service())));
    }
    let tools = options.get("tools").and_then(Value::as_array).cloned().unwrap_or_default();
    port.record_turn_tools(&envelope["topicId"], &tools);

    let mode = if turn.is_woken {
        SendMode::Woken
    } else if turn.is_reattach {
        SendMode::Reattach
    } else {
        SendMode::Send
    };
    SendPlan {
        mode,
        user_content: payload.get("userContent").cloned().unwrap_or(Value::Null),
        options: Value::Object(options),
        rekey_from: scope.filter(|_| slots),
        marked_inline: marked,
        sent_epoch,
    }
}

/// How the drive settled.
#[derive(Debug, Clone)]
pub enum DriveEnd {
    /// `{runId, notSent}`.
    Done { run_id: Option<String>, not_sent: bool },
    /// `Error.message`. A wake somebody else took is `WOKEN_TURN_GONE`.
    Failed(String),
}

async fn end_in_error(seam: &mut impl StreamSeam, sentence: String) {
    let chunk = json!({ "choices": [{ "index": 0, "delta": { "content": sentence }, "finish_reason": "stop" }] });
    seam.write_sse(&topics_server_core::js::stringify(&chunk)).await;
    seam.write_turn_end_error().await;
    seam.write_sse("[DONE]").await;
    seam.close_client().await;
}

/// The `then` and `catch` of the drive.
pub async fn drive_outcome(port: &impl IntakePort, seam: &mut impl StreamSeam, turn: &TurnScope, plan: &SendPlan, partial_id: &str, end: DriveEnd) {
    let key = turn.session_key.as_str();
    let provider = turn.topic_provider.name.as_str();
    match end {
        // Stopped in the provider's queue: the context never reached the session.
        DriveEnd::Done { not_sent: true, .. } => seam.undo_inline_mark(),
        DriveEnd::Done { run_id, .. } => {
            // The send resolves when the turn is over: no dead handler back. An
            // adopted wake put its handler in place itself, and may be over too.
            if !seam.is_finalized() && !turn.is_woken {
                port.register_stream_handler(provider, key, run_id.as_deref());
            }
            if let Some(from) = &plan.rekey_from {
                let settled = port.inline_scope(port.claude_session_id(key).as_deref(), port.compaction_count(key), port.context_epoch(provider, key));
                port.rekey_inline_sent(key, from, &settled);
            }
        }
        // A wake somebody else took is not a failure: the empty row goes.
        DriveEnd::Failed(error) if turn.is_woken && error == "WOKEN_TURN_GONE" => {
            seam.undo_inline_mark();
            port.unregister_stream_handler(provider, key);
            port.end_stream(key, Some(partial_id));
            seam.set_finalized();
            let row = port.update_last_message(key, json!({}), partial_id);
            port.discard_if_empty_turn(key, row.as_ref());
            seam.write_sse("[DONE]").await;
            seam.close_client().await;
        }
        DriveEnd::Failed(error) => {
            seam.undo_inline_mark();
            port.unregister_stream_handler(provider, key);
            seam.set_finalized();
            let sentence = seam.close_turn_with_failure(&error, partial_id);
            end_in_error(seam, sentence).await;
        }
    }
}

/// The outer `catch`: a synchronous failure while setting the send up. The
/// answer is still the SSE stream; this writes into it.
pub async fn setup_failed(port: &impl IntakePort, seam: &mut impl StreamSeam, turn: &TurnScope, partial_id: &str, error: &str) {
    port.unregister_stream_handler(&turn.topic_provider.name, &turn.session_key);
    seam.set_finalized();
    let sentence = seam.close_turn_with_failure(error, partial_id);
    end_in_error(seam, sentence).await;
}
