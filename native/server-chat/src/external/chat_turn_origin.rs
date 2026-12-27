//! `server/lib/chat-turn-origin.ts`: who starts a turn that came in through
//! `POST /api/chat`, and what a body says about the machine.

use serde_json::{Map, Value};

use super::util::truthy;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatOrigin {
    Person,
    /// The `AutomationSource` of `services/turn-gate.ts`.
    Automation(&'static str),
}

const DECLARABLE: [&str; 3] = ["scheduled-job", "channel-turn", "agent-chat"];

fn continuation_source(body: &Value) -> Option<&'static str> {
    [
        ("hookNudge", "hook-nudge"),
        ("goalNudge", "goal-nudge"),
        ("processExit", "process-exit-wake"),
        ("subagentResults", "subagent-wake"),
        ("cardOutcome", "card-outcome-wake"),
        ("scheduledJob", "scheduled-job"),
    ]
    .into_iter()
    .find(|(field, _)| truthy(body.get(field)))
    .map(|(_, source)| source)
}

/// The body marks a turn the machine produced.
pub fn is_machine_body(body: &Value) -> bool {
    continuation_source(body).is_some()
}

/// A channel body declares a real person's message.
pub fn is_person_sender(body: &Value) -> bool {
    body.get("sender").and_then(|s| s.get("kind")).and_then(Value::as_str) == Some("person")
}

/// A wake the machine sends by itself.
pub fn is_automatic_wake(body: &Value) -> bool {
    truthy(body.get("processExit"))
        || truthy(body.get("cardOutcome"))
        || body.get("subagentResults").and_then(Value::as_array).is_some_and(|a| !a.is_empty())
}

/// A nudge the machine sends after a turn ended.
pub fn is_nudge(body: &Value) -> bool {
    let positive = |field: &str| body.get(field).and_then(Value::as_f64).is_some_and(|n| n > 0.0);
    positive("goalNudge") || positive("hookNudge")
}

/// A person's words steered into a turn a wake opened: the turns they joined are
/// attended again. `top` is the live stream as JSON, `shadowed` under it.
pub fn attended_by_steer(top: Option<&mut Value>, into: Option<&str>, replay: Option<&Value>) {
    if replay.and_then(|r| r.get("fromAgent")) == Some(&Value::Bool(true)) {
        return;
    }
    let mut next = top;
    while let Some(Value::Object(stream)) = next {
        let joined = into.filter(|i| !i.is_empty()).is_none_or(|i| stream.get("messageId").and_then(Value::as_str) == Some(i));
        if truthy(stream.get("unattended")) && joined {
            stream.shift_remove("unattended");
        }
        next = stream.get_mut("shadowed");
    }
}

/// The mark of a steered row: the turn it joined, whether an agent wrote it, who
/// wrote it and to whom.
pub fn steered_mark(into: Option<&str>, replay: Option<&Value>, route: Option<&Value>) -> Value {
    let mut mark = Map::new();
    mark.insert("kind".into(), "steered".into());
    if let Some(into) = into.filter(|i| !i.is_empty()) {
        mark.insert("into".into(), into.into());
    }
    if replay.and_then(|r| r.get("fromAgent")) == Some(&Value::Bool(true)) {
        mark.insert("byAgent".into(), true.into());
    }
    if let Some(route) = route.filter(|r| r.is_object()) {
        mark.insert("route".into(), route.clone());
    }
    mark.into()
}

pub struct ChatTurnInput<'a> {
    pub internal: bool,
    pub sent_by_agent: bool,
    /// A channel `sender` the route accepted that is not the owner.
    pub channel_sender: bool,
    pub body: &'a Value,
}

pub fn chat_turn_origin(input: &ChatTurnInput) -> ChatOrigin {
    if let Some(source) = continuation_source(input.body) {
        return ChatOrigin::Automation(source);
    }
    if input.internal {
        return ChatOrigin::Person;
    }
    if input.body.get("origin").and_then(Value::as_str) == Some("automation") {
        let named = input.body.get("originSource").and_then(Value::as_str);
        return ChatOrigin::Automation(DECLARABLE.into_iter().find(|d| Some(*d) == named).unwrap_or("channel-turn"));
    }
    if input.sent_by_agent {
        ChatOrigin::Automation("agent-chat")
    } else if input.channel_sender {
        ChatOrigin::Automation("channel-turn")
    } else {
        ChatOrigin::Person
    }
}
