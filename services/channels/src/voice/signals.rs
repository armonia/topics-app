//! What the call registry says about an incoming call before it is open: which kind of offer it was and every signal
//! that arrived for it. On 02/01 two calls were lost with one line, «call ended during answer setup», which the
//! library returns for a direct offer replaced by a group one, for a refusal by another device of ours and for a
//! closed group invitation alike. Roles only, never a number or a name.

use serde_json::{Value, json};
use whatsapp_rust::Jid;
use whatsapp_rust::wacore::types::call::{CallAction, IncomingCall};

/// `chat_di_gruppo` = started from a group chat, `aggiunta` = Jarvis added to a call between people, `diretta` = 1:1.
pub fn kind(c: &IncomingCall) -> &'static str {
    match group_jid_in(c) {
        Some(_) => "chat_di_gruppo",
        None if c.group.is_some() => "aggiunta",
        None => "diretta",
    }
}

/// Where the offer names the group chat. `on_signal` refuses only the first place: the second one gets through.
fn group_jid_in(c: &IncomingCall) -> Option<&'static str> {
    match &c.action {
        CallAction::Offer { group_jid: Some(_), .. } => Some("offerta"),
        _ => c.group.as_ref().and_then(|g| g.group_jid.as_ref()).map(|_| "elenco"),
    }
}

/// The line of an offer. `repeated`: an offer with this id was already seen.
pub fn offer(c: &IncomingCall, owner: bool, repeated: bool, now_ms: i64) -> Value {
    let CallAction::Offer { call_creator, joinable, is_video, .. } = &c.action else { return Value::Null };
    json!({
        "tipo": kind(c),
        "gruppo_indicato_in": group_jid_in(c),
        "proprietario": owner,
        "aperta_da_chi_chiama": call_creator.user_base() == c.from.user_base(),
        "partecipanti": c.group.as_ref().map(|g| g.participants.len()),
        // without a relay the answer goes out first and then waits up to 10 s: a call closed in there is lost
        "rele": c.media().is_some_and(|m| m.relay.is_some()) || c.group.as_ref().is_some_and(|g| g.relay.is_some()),
        "video": is_video,
        "ci_si_unisce": joinable,
        "ripetuta": repeated,
        "offline": c.offline,
        "eta_ms": c.timestamp.map(|t| now_ms - t.timestamp_millis()),
    })
}

/// The line of a later signal for a call not open yet; `None` for the ones that say nothing about its end.
pub fn signal(c: &IncomingCall, creator: &Jid, own: &[Jid]) -> Option<Value> {
    let reason = match &c.action {
        CallAction::Reject { reason, .. } | CallAction::Terminate { reason, .. } => reason.as_deref(),
        CallAction::Accept { .. } | CallAction::PreAccept { .. } | CallAction::OfferNotice { .. } | CallAction::GroupUpdate { .. } => None,
        _ => return None,
    };
    let sender = c.participant.as_ref().unwrap_or(&c.from);
    let role = if own.iter().any(|j| j.user_base() == sender.user_base() && j.server == sender.server) {
        "un_nostro_dispositivo"
    } else if sender.user_base() == c.action.call_id() {
        "servizio"
    } else if sender.user_base() == creator.user_base() {
        "chi_ha_aperto"
    } else {
        "altro"
    };
    let mut line = json!({
        "tipo": c.action.wire_tag(),
        // a fixed word of the protocol; anything longer is not one
        "motivo": reason.map(|r| r.chars().filter(|c| c.is_ascii_alphabetic() || *c == '_' || *c == '-').take(40).collect::<String>()),
        "da": role,
        "dispositivo": sender.device,
    });
    if let CallAction::GroupUpdate { update } = &c.action {
        line["partecipanti"] = json!(update.participants.len());
        line["rele"] = json!(update.relay.is_some());
    }
    Some(line)
}

// @covers CHANNELS-CALL-01
#[cfg(test)]
mod tests {
    use super::*;
    use whatsapp_rust::wacore::stanza::call::parse_call_stanza;
    use whatsapp_rust::wacore_binary::Node;
    use whatsapp_rust::{NodeBuilder, Server};

    const NUMBERS: [&str; 4] = ["39331000111", "100000000000001", "100000000000002", "120363000000000001"];

    fn owner() -> Jid {
        Jid::new(NUMBERS[1], Server::Lid)
    }

    fn own() -> Jid {
        Jid::new(NUMBERS[2], Server::Lid)
    }

    fn call(from: Jid, action: Node) -> IncomingCall {
        let node = NodeBuilder::new("call").attr("from", from).attr("id", "S1").attr("t", "1798899000").children([action]).build();
        parse_call_stanza(&node.as_node_ref()).unwrap().unwrap()
    }

    fn action(tag: &'static str) -> NodeBuilder {
        NodeBuilder::new(tag).attr("call-id", "CALL1").attr("call-creator", owner())
    }

    fn group_info() -> NodeBuilder {
        NodeBuilder::new("group_info").attr("transaction-id", "1").attr("media", "audio").attr("connected-limit", "32")
    }

    fn offer_call(group_in_offer: bool, group: Option<NodeBuilder>) -> IncomingCall {
        let mut o = action("offer").attr("caller_pn", Jid::new(NUMBERS[0], Server::Pn));
        if group_in_offer {
            o = o.attr("group-jid", Jid::new(NUMBERS[3], Server::Group));
        }
        call(owner(), o.children(group.map(|g| g.build())).build())
    }

    #[test]
    fn the_three_kinds_of_offer_are_told_apart() {
        let chat = Jid::new(NUMBERS[3], Server::Group);
        let cases = [
            (offer_call(false, None), "diretta", Value::Null),
            (offer_call(false, Some(group_info())), "aggiunta", Value::Null),
            (offer_call(true, None), "chat_di_gruppo", json!("offerta")),
            // the one `on_signal` does not see: the group is named only inside the roster
            (offer_call(false, Some(group_info().attr("group-jid", chat))), "chat_di_gruppo", json!("elenco")),
        ];
        for (c, want, place) in cases {
            let line = offer(&c, true, false, 1_798_899_002_000);
            assert_eq!(line["tipo"], want);
            assert_eq!(line["gruppo_indicato_in"], place);
            assert_eq!(line["eta_ms"], 2000);
            assert!(!NUMBERS.iter().any(|n| line.to_string().contains(n)), "{line}");
        }
    }

    #[test]
    fn who_ended_a_call_not_open_yet_is_written_without_a_number() {
        let own = [own()];
        let end = |from: Jid, tag: &'static str, reason: &str| {
            let line = signal(&call(from, action(tag).attr("reason", reason).build()), &owner(), &own).unwrap();
            assert!(!NUMBERS.iter().any(|n| line.to_string().contains(n)), "{line}");
            (line["tipo"].as_str().unwrap().to_string(), line["motivo"].as_str().unwrap().to_string(), line["da"].as_str().unwrap().to_string())
        };
        let is = |a: &str, b: &str, c: &str| (a.to_string(), b.to_string(), c.to_string());
        assert_eq!(end(own[0].with_device(5), "reject", "unavailable"), is("reject", "unavailable", "un_nostro_dispositivo"));
        assert_eq!(end(owner().with_device(3), "terminate", "timeout"), is("terminate", "timeout", "chi_ha_aperto"));
        assert_eq!(end(Jid::new("CALL1", Server::Call), "terminate", "group_call_ended"), is("terminate", "group_call_ended", "servizio"));
        // the same digits in the other address space are another person
        assert_eq!(end(Jid::new(NUMBERS[2], Server::Pn), "terminate", "39331000111"), is("terminate", "", "altro"));
    }

    #[test]
    fn the_signals_that_say_nothing_about_the_end_are_left_out() {
        assert!(signal(&call(owner(), action("transport").build()), &owner(), &[]).is_none());
    }
}
