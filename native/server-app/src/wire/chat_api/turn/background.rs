//! What a chat still waits on as its turn ends (`attentionBackground` of
//! `server/routes/chat.ts`), asked of whoever holds each part.

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_attention::api::{read_external_waits, with_command_task, with_external_waits, with_subagent_task, TaskMap};
use topics_server_fleet::api::commands::Commands;
use topics_server_subagents::Subagents;

use super::ports::{skipped, Ports};
use crate::wire::claude_code::ClaudeCodeEngine;
use crate::wire::review::ChecksGate;

/// The live tasks of the CLI process of the chat, `None` without one. The two
/// SDK providers that would report their own have no such call here.
pub(super) fn of_process(ports: &Ports, session_key: &str) -> Option<Value> {
    let Some(engine) = ports.app.services.find::<ClaudeCodeEngine>().and_then(|e| e.get()) else { return None };
    if !engine.owns_session(session_key) {
        return None;
    }
    serde_json::to_value(engine.attention_background(session_key)).ok()
}

/// `commandWakeState`.
pub(super) fn command_wake(ports: &Ports, session_key: &str, own_wake: Option<&str>) -> &'static str {
    match ports.app.services.find::<Commands>() {
        Some(commands) => super::around::blocking(|| commands.command_wake_state(session_key, own_wake).as_str()),
        None => {
            skipped("server-fleet::Commands (command wakes)");
            "none"
        }
    }
}

/// `subagentWakeState`.
pub(super) fn subagent_wake(ports: &Ports, session_key: &str) -> &'static str {
    match ports.app.services.find::<Subagents>() {
        Some(subagents) => super::around::blocking(|| subagents.runtime().wake_state(session_key)),
        None => {
            skipped("server-subagents::Subagents (sub-agent wakes)");
            "none"
        }
    }
}

/// `externalWaitsOf`, read now instead of from a cache.
pub(super) fn external(ports: &Ports, session_key: &str) -> Value {
    let gate: Option<Arc<ChecksGate>> = ports.app.services.find::<ChecksGate>();
    if gate.is_none() {
        skipped("server-review::ChecksGate (a card in checks is not shown as waiting)");
    }
    let running = move |task: &str| gate.as_ref().is_some_and(|g| g.is_running(task));
    ports
        .db("external waits", |db| Ok(read_external_waits(db, ports.now(), &running).get(session_key).cloned()))
        .flatten()
        .map_or_else(|| json!({}), Value::Object)
}

fn tasks(value: &Value) -> TaskMap {
    value.as_object().cloned().unwrap_or_default()
}

pub(super) fn add_command(work: &Value, state: &str, at: &str) -> Value {
    with_command_task(&tasks(work), state, at).to_value()
}

pub(super) fn add_subagent(work: &Value, state: &str, at: &str) -> Value {
    with_subagent_task(&tasks(work), state, at).to_value()
}

pub(super) fn add_external(work: &Value, waits: &Value) -> Value {
    Value::Object(with_external_waits(&tasks(work), &tasks(waits)))
}

/// `0` sends the inline context whole on every turn.
pub(super) fn dedup_off() -> bool {
    std::env::var("TOPICS_INLINE_CONTEXT_DEDUP").is_ok_and(|v| v == "0")
}

#[cfg(test)]
mod env_tests;
