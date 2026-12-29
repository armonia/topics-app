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
fn an_answer_is_owed_until_the_message_that_carries_it_is_stored() {
    let db = board();
    let given = vec![("aaaaaaaa-1".to_string(), "Warm".to_string())];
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
