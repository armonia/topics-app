//! What a card held by the machine says: the turns are full, or the computer is hot.

use serde_json::Value;

/// `MACHINE_TURNS_FULL` of `dispatch-block-signal.ts`: the queue reason of a card
/// held by the machine ceiling on turns.
pub fn machine_turns_full_reason() -> String {
    format!("Il {} è pieno: troppi turni al lavoro insieme. Riparte appena si libera un posto, o passa a un'altra macchina.", machine_noun()) // allow-italian: task queue reason
}

/// `MACHINE_HOT`: the same wait while the computer is hot.
pub fn machine_hot_reason() -> String {
    format!("Il {} è molto carico: la card aspetta che scenda e riparte da sola, o passa a un'altra macchina.", machine_noun()) // allow-italian: task queue reason
}

fn machine_noun() -> &'static str {
    if cfg!(target_os = "macos") {
        "Mac"
    } else {
        "computer"
    }
}

/// The card says which machine is full, or that the heat holds it (`namedBlock`).
pub(crate) fn with_machine(mut block: Value) -> Value {
    if block["reason"].as_str() == Some(machine_hot_reason().as_str()) {
        block["heat"] = true.into();
    }
    if block["reason"].as_str() == Some(machine_turns_full_reason().as_str()) {
        block["machine"] = machine_noun().into();
    }
    block
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers TURN-CEILING-05
    #[test]
    fn a_card_held_by_the_heat_says_so_and_a_full_machine_is_named() {
        let named = |reason: String| with_machine(serde_json::json!({ "kind": "pressure", "reason": reason }));
        assert_eq!((&named(machine_hot_reason())["heat"], &named(machine_hot_reason())["machine"]), (&Value::Bool(true), &Value::Null));
        assert_eq!((&named(machine_turns_full_reason())["machine"], &named(machine_turns_full_reason())["heat"]), (&machine_noun().into(), &Value::Null));
    }
}
