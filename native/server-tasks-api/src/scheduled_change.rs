//! What a change of a scheduled card takes (PERSON-SIG-16), and the bell row of
//! a card that waits for the person.

use serde_json::{json, Value};

use crate::call::{field, ok, status, truthy, Call, Routed};
use crate::ports::PortError;

/// One row on the bell for a scheduled card that will not run until the person switches it on.
pub(crate) fn tell_waiting(call: &Call, card: &Value, title: String, key: &str) -> Result<(), PortError> {
    call.ports.record_scheduled_notice(json!({
        "cardId": card["id"],
        "title": title,
        "body": "It will not run until you switch it on.",
        "dedupeKey": format!("{key}:{}", field(card, "id")),
        "lights": false,
    }))?;
    Ok(())
}

/// A change of text or hour. `enabled` is already judged: signed when it is true.
pub(crate) fn change(call: &mut Call, project_id: &str, schedule_id: &str, mut input: Value, enabled: bool) -> Routed {
    let unsigned = !enabled && !truthy(&call.ports.is_verified_person(call.headers())?);
    let by_agent = unsigned && !truthy(&call.ports.is_person_by_interface(call.headers())?);
    if unsigned {
        input["unsigned"] = json!(if by_agent { "agent" } else { "interface" });
    }
    let card = match call.ports.scheduled_cards_update(json!(schedule_id), json!(project_id), input) {
        // The app signs on this refusal and sends the change again.
        Err(error) if error.name == "ScheduledCardsError" && error.status == Some(403) => {
            return status(403, call.ports.person_only_body(json!("changing a scheduled card"))?);
        }
        answer => answer?,
    };
    if by_agent && truthy(&card["awaitingOwner"]) {
        tell_waiting(call, &card, format!("The scheduled card \"{}\" was changed without your signature", field(&card, "text")), "scheduled-card-changed")?;
    }
    ok(card)
}
