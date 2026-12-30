use rusqlite::Connection;
use serde_json::json;

use super::card_questions::*;

fn board() -> Connection {
    let db = Connection::open_in_memory().expect("db");
    db.execute_batch(
        "CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, archived INTEGER DEFAULT 0, assigned_topic_id TEXT, updated_at TEXT);
         CREATE TABLE open_questions (id TEXT PRIMARY KEY, topic_id TEXT NOT NULL, question TEXT NOT NULL, options_json TEXT NOT NULL,
           status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL, closed_at TEXT, task_id TEXT, answer TEXT, answer_comment_id TEXT, delivered_at TEXT);
         INSERT INTO tasks (id, status, assigned_topic_id, updated_at) VALUES ('card', 'in_progress', 'chat', '1');
         INSERT INTO open_questions (id, topic_id, task_id, question, options_json, created_at) VALUES
           ('aaaaaaaa-1', 'chat', 'card', 'Warm or cool?', '{\"class\":\"visual\",\"options\":[{\"label\":\"Warm\",\"recommended\":true}]}', '1'),
           ('bbbbbbbb-2', 'chat', 'card', 'Which size?', '[{\"label\":\"Big\"}]', '2');",
    )
    .expect("schema");
    db
}

#[test]
fn an_answer_changed_meanwhile_is_not_delivered_by_the_old_one() {
    let db = board();
    let given = |answer: &str, change| vec![GivenAnswer { id: "aaaaaaaa-1".into(), answer: answer.into(), change }];
    record_answers(&db, &given("Cool", false), "first-comment").expect("written");
    let old = owed_answers_message(&db, "card").expect("owed");
    let line = card_answer_line(&old.answers[0]);
    assert_eq!(line, "  (first-co) «Warm or cool?»: \"Cool\"");
    let cut = line[..line.len() - 1].to_string();
    assert_eq!(answers_read_in(&old.answers, &[format!("card\n{line}\ncomments:")]), old.answers);
    assert!(answers_read_in(&old.answers, &[cut, format!("{}{line}", "è".repeat(20_000))]).is_empty(), "cut, or where a long result is cut");

    assert!(questions_answered(&db, "card", &given("Blue", false)).is_none(), "only a change replaces an answer");
    assert_eq!(questions_answered(&db, "card", &given("Blue", true)).expect("a change")[0]["before"], "Cool");
    record_answers(&db, &given("Blue", true), "second-comment").expect("changed");
    set_delivered(&db, &old.answers).expect("the old one");
    assert!(!mark_answers_delivered(&db, "chat", &old.text).expect("the old message"));
    let owed = owed_answers_message(&db, "card").expect("the new one is owed");
    assert_eq!(owed.answers[0]["answer"], "Blue");
    assert!(answers_read_in(&owed.answers, &[line]).is_empty());
    set_delivered(&db, &owed.answers).expect("delivered");
    assert!(owed_answers_message(&db, "card").is_none());
    record_answers(&db, &given("Cool", true), "third-comment").expect("changed again");
    assert!(owed_answers_message(&db, "card").is_some(), "a change to an answer already delivered is owed again");
}

#[test]
fn only_a_get_task_that_went_well_or_a_refused_delivery_is_a_reading() {
    let call = |name: &str, status: &str, result: &str| json!({ "kind": "tool", "toolCall": { "name": name, "status": status, "detail": { "type": "mcp", "result": result } } });
    let said = json!([call("get_task", "success", "one"), call("mcp__topics__get_task", "success", "two"), call("get_task", "error", "no"), call("update_task", "error", "refused"), call("update_task", "success", "no"), call("get_global_task", "success", "no"), call("bash", "success", "no")]);
    let chat = [json!({ "role": "user", "blocks": said }), json!({ "role": "assistant", "blocks": said }), json!({ "role": "assistant" })];
    assert_eq!(task_reads_of(&chat), ["one", "two", "refused"]);
}

#[test]
fn an_answer_is_owed_until_the_message_that_carries_it_is_stored() {
    let db = board();
    let given = vec![GivenAnswer { id: "aaaaaaaa-1".into(), answer: "Warm".into(), change: false }];
    assert!(questions_answered(&db, "card", &given).is_some());
    record_answers(&db, &given, "comment").expect("written");
    let owed = owed_answers_message(&db, "card").expect("owed");
    assert_eq!(owed.text, "Answer to open question aaaaaaaa «Warm or cool?»: Warm");
    assert_eq!(owed.comment_ids, ["comment"]);
    assert!(!mark_answers_delivered(&db, "chat", "something else").expect("read"));
    assert!(owed_answers_message(&db, "card").is_some());
    assert!(mark_answers_delivered(&db, "chat", &format!("Resume.\n\n{}", owed.text)).expect("marked"));
    assert!(owed_answers_message(&db, "card").is_none());
    assert!(questions_answered(&db, "card", &given).is_none(), "answered once, it is closed");
    assert_eq!(card_questions_for(&db, &["card".into()])["card"].open.len(), 1);
}

#[test]
fn the_second_of_two_answers_given_together_writes_nothing() {
    let db = board();
    let given = |id: &str, answer: &str| GivenAnswer { id: id.into(), answer: answer.into(), change: false };
    assert!(record_answers(&db, &[given("aaaaaaaa-1", "Warm")], "first").expect("written"));
    let late = [given("bbbbbbbb-2", "Big"), given("aaaaaaaa-1", "Cool")];
    assert!(!record_answers(&db, &late, "second").expect("refused"));
    assert_eq!(card_questions_for(&db, &["card".into()])["card"].open.len(), 1, "the other question of the refused answer is still open");
    assert_eq!(owed_answers_message(&db, "card").expect("owed").answers[0]["answer"], "Warm");
}

#[test]
fn a_new_chat_takes_the_questions_of_its_card() {
    let db = board();
    move_questions_to_topic(&db, "card", "chat-2");
    assert_eq!(card_questions_for(&db, &["card".into()])["card"].open[0]["topicId"], "chat-2");
    assert_eq!(open_card_of_topic(&db, "chat").expect("read").as_deref(), Some("card"));
}

#[test]
fn a_node_adds_its_questions_and_takes_away_only_its_own() {
    let db = board();
    let listed = [json!({ "id": "cccccccc-3", "question": "Ship it?", "class": "public", "options": [{ "label": "Yes", "recommended": true }, { "label": "No" }], "createdAt": "3" })];
    assert!(mirror_node_questions(&db, "card", &listed).expect("in"));
    assert!(!mirror_node_questions(&db, "card", &listed).expect("same"), "the same list twice moves nothing");
    assert_eq!(card_questions_for(&db, &["card".into()])["card"].open.len(), 3);
    assert!(mirror_node_questions(&db, "card", &[]).expect("out"));
    assert_eq!(card_questions_for(&db, &["card".into()])["card"].open.len(), 2, "the ones asked here stay");
}

#[test]
fn a_card_asks_with_answers_and_a_pick() {
    assert!(card_question_refusal(&[json!({ "label": "Only" })]).is_some());
    assert!(card_question_refusal(&[json!({ "label": "A" }), json!({ "label": "B" })]).is_some());
    assert!(card_question_refusal(&[json!({ "label": "A", "recommended": true }), json!({ "label": "B" })]).is_none());
    assert!(read_given_answers(&json!([{ "id": "a", "answer": " " }])).is_none());
    assert!(read_given_answers(&json!([{ "id": "a", "answer": "x" }, { "id": "a", "answer": "y" }])).is_none());
}

#[test]
fn an_approval_does_not_add_to_the_questions_and_a_stopped_turn_does() {
    let open = json!([{ "question": "Warm or cool?" }]);
    assert!(waits_beside_questions(true, &json!({ "reason": "review" }), &json!([])));
    assert!(!waits_beside_questions(true, &json!({ "reason": "question", "detail": "Warm or cool?" }), &open));
    assert!(waits_beside_questions(true, &json!({ "reason": "question", "detail": "Delete it?" }), &open));
    assert!(!waits_beside_questions(false, &json!(null), &open));
}
