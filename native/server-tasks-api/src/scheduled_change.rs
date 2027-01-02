//! A change of a scheduled card (PERSON-SIG-16), and the bell row of a card
//! that waits for the person.

use serde_json::{json, Value};

use crate::call::{field, ok, truthy, Call, Routed};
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

/// A change of text or hour. A click of the person is enough, key registered or
/// not: a signature is never asked here. Anyone else's change is saved, and takes
/// the approval of the card with it.
pub(crate) fn change(call: &mut Call, project_id: &str, schedule_id: &str, mut input: Value) -> Routed {
    let by_agent = !truthy(&call.ports.is_person_by_interface(call.headers())?);
    input["byAgent"] = json!(by_agent);
    let mut card = call.ports.scheduled_cards_update(json!(schedule_id), json!(project_id), input)?;
    // Said by the service for this row only: the card on the wire does not carry it.
    let revoked = card.as_object_mut().and_then(|c| c.shift_remove("approvalRemoved")).is_some();
    if revoked {
        tell_waiting(call, &card, format!("An agent changed the scheduled card \"{}\"", field(&card, "text")), "scheduled-card-changed")?;
    }
    ok(card)
}
