//! The cases of `server/routes/chat.message-sender.test.ts` that need no HTTP
//! (CHAT-AGENTMSG-02): nobody signs as another, a reply names what it answers.

use super::*;

const PROJECT: &str = "/work/project";

fn bench() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE topics (id TEXT, name TEXT, session_key TEXT, project_path TEXT, machine_id TEXT);
         CREATE TABLE subagents (id TEXT, name TEXT, session_key TEXT, adopted_at TEXT);
         CREATE TABLE tasks (id TEXT, text TEXT, assigned_topic_id TEXT, updated_at TEXT);
         CREATE TABLE messages (id TEXT, session_key TEXT, role TEXT, parent_id TEXT, sort_order INTEGER, blocks TEXT);",
    )
    .unwrap();
    for (id, name) in [("a", "Design"), ("b", "Closing"), ("worker", "claude/card-1"), ("child", "child")] {
        db.execute("INSERT INTO topics VALUES (?1, ?2, 'topic:' || ?1, ?3, NULL)", [id, name, PROJECT]).unwrap();
    }
    db.execute_batch("INSERT INTO tasks VALUES ('card-1', 'Fix the sidebar', 'worker', 't'); INSERT INTO subagents VALUES ('s1', 'Reviewer', 'topic:child', NULL);").unwrap();
    db
}

fn idle(_: &str) -> Option<String> {
    None
}

fn route(db: &Connection, turn_of: LiveTurn<'_>, asked: Asked<'_>, to: &str) -> Value {
    sender_of_request(db, turn_of, asked, to).unwrap()["route"].clone()
}

fn agent(proven: Option<&str>) -> Asked<'_> {
    Asked { declared: None, proven, sent_by_agent: true, channel: None }
}

fn add_row(db: &Connection, id: &str, session: &str, role: &str, parent: Option<&str>, order: i64, blocks: Option<Value>) {
    db.execute("INSERT INTO messages VALUES (?1, ?2, ?3, ?4, ?5, ?6)", topics_server_core::rusqlite::params![id, session, role, parent, order, blocks.map(|b| b.to_string())]).unwrap();
}

#[test]
fn the_sender_is_the_session_of_the_token_with_the_name_it_has_now() {
    let db = bench();
    let sent = route(&db, &idle, agent(Some("topic:a")), "topic:b");
    assert_eq!(sent, json!({
        "from": { "kind": "chat", "id": "a", "name": "Design", "topicId": "a", "projectPath": PROJECT },
        "to": { "kind": "chat", "id": "b", "name": "Closing", "topicId": "b", "projectPath": PROJECT },
    }));
}

#[test]
fn a_sender_that_is_not_proven_is_unknown() {
    let db = bench();
    assert_eq!(route(&db, &idle, agent(None), "topic:b")["from"], unknown_party());
    // A claim that a route could not prove is not a person's message either.
    let claimed = sender_of_session(Some("topic:b"), "topic:a", &idle);
    assert_eq!(claimed, json!({ "sessionKey": null }));
    let asked = Asked { declared: Some(&claimed), proven: None, sent_by_agent: false, channel: None };
    assert_eq!(route(&db, &idle, asked, "topic:b")["from"], unknown_party());
    assert_eq!(sender_of_session(None, "topic:a", &idle), json!({ "sessionKey": null }));
}

#[test]
fn a_person_carries_no_route_and_a_wake_only_its_cards() {
    let db = bench();
    let person = Asked { declared: None, proven: None, sent_by_agent: false, channel: None };
    assert_eq!(sender_of_request(&db, &idle, person, "topic:b").unwrap(), json!({}));
    let cards = json!({ "cards": [{ "kind": "card", "id": "c", "name": "n" }] });
    let wake = Asked { declared: Some(&cards), proven: None, sent_by_agent: false, channel: None };
    assert_eq!(sender_of_request(&db, &idle, wake, "topic:b").unwrap(), cards);
}

#[test]
fn a_chat_speaks_as_its_card_and_as_the_sub_agent_it_is() {
    let db = bench();
    let from = |key: &str| route(&db, &idle, agent(Some(key)), "topic:b")["from"].clone();
    assert_eq!(from("topic:worker"), json!({ "kind": "card", "id": "card-1", "name": "Fix the sidebar", "topicId": "worker", "projectPath": PROJECT }));
    assert_eq!((&from("topic:child")["kind"], &from("topic:child")["id"]), (&json!("subagent"), &json!("s1")));
    db.execute("UPDATE subagents SET adopted_at = 'now'", []).unwrap();
    assert_eq!(from("topic:child")["kind"], "chat");
}

#[test]
fn only_the_first_message_back_names_the_one_it_answers() {
    let db = bench();
    let received = route(&db, &idle, agent(Some("topic:a")), "topic:b");
    add_row(&db, "question", "topic:b", "user", None, 1, Some(json!([{ "kind": "agent-message", "route": received }])));
    add_row(&db, "turn", "topic:b", "assistant", Some("question"), 2, None);
    let live = |key: &str| (key == "topic:b").then(|| "turn".to_string());
    let answer = route(&db, &live, agent(Some("topic:b")), "topic:a");
    assert_eq!((&answer["sourceMessageId"], &answer["replyTo"]), (&json!("turn"), &json!("question")));
    add_row(&db, "answer", "topic:a", "user", None, 1, Some(json!([{ "kind": "agent-message", "route": answer }])));
    let more = route(&db, &live, agent(Some("topic:b")), "topic:a");
    assert_eq!((&more["sourceMessageId"], more.get("replyTo")), (&json!("turn"), None));
}

#[test]
fn a_credential_wins_over_the_channel_it_declares() {
    let db = bench();
    let bea = || Some(channel_party("discord", "77", "Bea"));
    let from = |sent_by_agent: bool| {
        let asked = Asked { declared: None, proven: sent_by_agent.then_some("topic:a"), sent_by_agent, channel: bea() };
        route(&db, &idle, asked, "topic:b")["from"].clone()
    };
    assert_eq!(from(false), json!({ "kind": "channel", "id": "discord:77", "name": "Bea" }));
    assert_eq!(from(true)["id"], "a");
}

#[test]
fn a_route_already_worked_out_is_kept_when_the_message_is_sent_again() {
    let db = bench();
    let kept = json!({ "route": { "from": { "kind": "chat", "id": "gone" }, "to": { "kind": "chat", "id": "b" } } });
    let again = Asked { declared: Some(&kept), proven: None, sent_by_agent: false, channel: None };
    assert_eq!(route(&db, &idle, again, "topic:b"), kept["route"]);
}

#[test]
fn a_comment_names_the_session_that_signed_it() {
    let db = bench();
    let mut senders = CommentSenders::default();
    assert_eq!(senders.of(&db, Some("agent:a")).unwrap()["name"], "Design");
    for author in [Some("agent:unidentified"), Some("user"), None] {
        assert_eq!(senders.of(&db, author), None);
    }
    // The task tables alone name nobody, and nothing fails.
    assert_eq!(CommentSenders::default().of(&Connection::open_in_memory().unwrap(), Some("agent:a")), None);
}

#[test]
fn a_guest_gets_the_name_of_what_is_shared_and_never_a_folder_or_a_row() {
    let db = bench();
    let mut sent = route(&db, &idle, agent(Some("topic:a")), "topic:b");
    sent["sourceMessageId"] = "turn".into();
    let blocks = [json!({ "kind": "agent-message", "route": sent }), json!({ "kind": "dispatched-envelope", "cards": [{ "kind": "card", "id": "c", "name": "n" }] })];
    let read = |ids: &'static [&'static str]| blocks_for_guest(&blocks, &move |_, id| ids.contains(&id));
    let hidden = read(&["b"]);
    assert_eq!(hidden[0]["route"], json!({ "from": { "kind": "chat", "id": null, "name": null }, "to": { "kind": "chat", "id": "b", "name": "Closing", "topicId": "b" } }));
    assert_eq!(hidden[1]["cards"], json!([{ "kind": "card", "id": null, "name": null }]));
    let shown = read(&["a", "c"]);
    assert_eq!(shown[0]["route"]["sourceMessageId"], "turn");
    assert_eq!(shown[1]["cards"][0]["name"], "n");
    assert!(!json!([hidden, shown]).to_string().contains(PROJECT));
}
