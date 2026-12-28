//! A call that writes to another session keeps the beginning of its texts on the
//! history wire (CHAT-AGENTMSG-03): the cases of `shared/lean-tool-call.test.ts`.

use serde_json::{json, Value};
use topics_server_shared::shared::lean_tool_call::{lean_tool_call_for_history, ANSWER_PREVIEW_CHARS, WIRE_STRING_PREVIEW_CHARS};
use topics_server_shared::shared::prompt_number::is_person_prompt;
use topics_server_shared::shared::tool_call_detail::parse_tool_call_detail;

fn answer() -> String {
    format!("Seen.\n\n{}", "a line of the answer\n".repeat(400))
}

fn send(message: &str, result: &str) -> Value {
    json!({ "id": "a", "name": "send_chat_message", "args": { "topic_id": "t", "message": message },
        "detail": { "type": "agent_message", "via": "send_chat_message", "to": "t", "message": message, "result": result } })
}

#[test]
fn a_long_answer_travels_as_its_head_and_says_which_field_is_cut() {
    let answer = answer();
    let call = send("Go on.", &answer);
    let lean = lean_tool_call_for_history(&call);
    assert_eq!((&lean["detail"]["message"], &lean["detail"]["result"]), (&json!("Go on."), &json!(answer[..ANSWER_PREVIEW_CHARS])));
    assert_eq!(lean["cutFields"], json!(["result"]));
    assert_eq!(lean["detailBytes"].as_f64(), Some((answer.len() - ANSWER_PREVIEW_CHARS) as f64));
}

#[test]
fn short_texts_travel_whole_with_nothing_cut() {
    let call = send("Go on.", "Seen, thanks.");
    let lean = lean_tool_call_for_history(&call);
    assert_eq!((&lean["detail"]["message"], &lean["detail"]["result"]), (&json!("Go on."), &json!("Seen, thanks.")));
    assert_eq!((lean.get("cutFields"), lean.get("detailBytes")), (None, None));
}

#[test]
fn a_spawn_keeps_the_head_of_its_prompt_which_only_its_args_hold() {
    let prompt = "look at the file\n".repeat(200);
    let call = json!({ "id": "a", "name": "spawn_agent", "args": { "prompt": prompt, "name": "scout" },
        "detail": { "type": "sub_agent", "via": "spawn_agent", "actions": [], "result": "agentId=1" } });
    let lean = lean_tool_call_for_history(&call);
    assert_eq!(lean["args"], json!({ "prompt": prompt[..WIRE_STRING_PREVIEW_CHARS] }));
    assert_eq!((&lean["cutFields"], &lean["detail"]["result"]), (&json!(["prompt"]), &json!("agentId=1")));
}

#[test]
fn what_another_tool_gives_back_stays_out_of_the_page() {
    let call = json!({ "id": "a", "name": "SendMessage", "args": {}, "detail": { "type": "agent_message", "to": "x", "message": "go", "result": answer() } });
    assert_eq!(lean_tool_call_for_history(&call)["detail"]["result"], "");
}

/// A row stored before `via` existed still reads, and a new one keeps it.
#[test]
fn the_tool_that_sent_a_message_stays_in_its_detail() {
    let detail = json!({ "type": "agent_message", "to": "t", "via": "send_to_agent" });
    assert_eq!(parse_tool_call_detail(&detail).unwrap()["via"], "send_to_agent");
    let unknown = json!({ "type": "agent_message", "to": "t", "via": "elsewhere" });
    assert_ne!(parse_tool_call_detail(&unknown).ok().and_then(|d| d.get("via").cloned()), Some(json!("elsewhere")));
}

#[test]
fn a_row_steered_in_by_a_channel_takes_no_prompt_number() {
    let row = |blocks: Value| json!({ "id": "m", "role": "user", "content": "hi", "blocks": blocks });
    let route = json!({ "from": { "kind": "channel" }, "to": { "kind": "chat" } });
    assert_eq!(is_person_prompt(&row(json!([{ "kind": "steered", "route": route }])), None), Ok(false));
    assert_eq!(is_person_prompt(&row(json!([{ "kind": "steered", "into": "m" }])), None), Ok(true));
}
