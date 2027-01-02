//! `chat-provider.ts`, and the lines of `chat.ts` that follow it.

use serde_json::{json, Value};

use super::{Answer, TurnScope};
use crate::ports::{IntakePort, ResolveError};

/// The route's `finally`: owed answers whose turn never started are given back.
/// The relay ignores those already heard. The stream half calls it when the
/// request is over, however it ended.
pub fn end_request(port: &impl IntakePort, turn: &TurnScope) {
    if turn.turn_started {
        return;
    }
    if let Some(carry) = &turn.carry {
        port.relay_not_carried(carry);
    }
    if let Some(results) = &turn.held_results {
        port.held_results_lost(results);
    }
}

/// The model has what this turn carries besides its own words.
pub fn carried_heard(port: &impl IntakePort, turn: &TurnScope) {
    if let Some(carry) = &turn.carry {
        port.relay_heard(carry);
    }
    if let Some(results) = &turn.held_results {
        port.held_results_heard(results);
    }
}

/// Resolves the provider that serves the turn, or refuses it.
pub fn resolve_turn_provider(port: &impl IntakePort, turn: &mut TurnScope) -> Option<Answer> {
    let refusal = choose_provider(port, turn);
    if refusal.is_some() {
        end_request(port, turn);
    }
    refusal
}

fn choose_provider(port: &impl IntakePort, turn: &mut TurnScope) -> Option<Answer> {
    let provider = match turn.forced_global_provider.as_ref().or(turn.explicit_provider.as_ref()) {
        Some(provider) => provider.clone(),
        // No silent fallback when the routing switch cannot serve the pin.
        None => match port.resolve_provider(turn.matched_topic.as_ref()) {
            Ok(provider) => provider,
            Err(ResolveError::RoutingIncompatible { message, code, .. }) => return Some(Answer::json(409, json!({ "error": message, "code": code }))),
            Err(ResolveError::Other(error)) => return Some(Answer::Thrown(error)),
        },
    };
    turn.topic_provider = provider;
    let name = turn.topic_provider.name.clone();
    // A reattach inherits its provider: one that cannot reattach sends nothing.
    if turn.is_reattach && !turn.topic_provider.can_reattach {
        return Some(Answer::json(501, json!({ "error": format!("provider \"{name}\" cannot reattach"), "code": "reattach_unsupported", "provider": name })));
    }
    if turn.is_woken && !turn.topic_provider.can_adopt_woken {
        return Some(Answer::json(501, json!({ "error": format!("provider \"{name}\" cannot adopt a woken turn"), "code": "woken_unsupported", "provider": name })));
    }
    // A conversation keeps the runtime it was born with.
    if let Some(topic) = &mut turn.matched_topic {
        let pinned = topic["provider"].as_str().is_some_and(|p| !p.is_empty());
        if !turn.adotta_turno_vivo && !pinned && !name.is_empty() && topic.is_object() {
            topic["provider"] = Value::from(name.as_str());
            port.save_topic(topic);
            port.broadcast_all(json!({ "type": "topic:updated", "topic": topic }));
        }
    }
    None
}

/// Model, fast mode and transport of a resolved turn.
pub fn finish_scope(turn: &mut TurnScope) {
    let topic = turn.matched_topic.as_ref();
    let topic_model = topic.and_then(|t| super::js::trimmed(&t["model"]));
    turn.override_model = turn.turn_model_override.clone().or(topic_model);
    turn.fast_mode_active = turn.fast_mode_requested || topic.is_some_and(|t| t["fastMode"] == Value::Bool(true));
    turn.use_ws = turn.topic_provider.streaming && turn.topic_provider.connected;
    turn.spawned_model = turn.override_model.clone().or_else(|| turn.topic_provider.default_model.clone());
}
