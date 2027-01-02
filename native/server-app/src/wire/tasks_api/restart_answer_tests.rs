//! @covers ASK-03
//!
//! A press held for an asker that had not collected it survives a server restart: the
//! thread hands it over once, and never for anything that sends, spends or publishes.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Value};
use tower::ServiceExt;

use topics_server_dispatcher::ports_core::CorePorts;

use super::owners_tests::one;
use crate::wire::nodes::test_app_in;
use crate::App;

const ASK_DOOR: &str = "/api/sessions/topic%3Aof-card/ask-user";
const AGENT_DOOR: &str = "/api/sessions/topic:of-card/tasks/busy/comments";
const PERSON_DOOR: &str = "/api/boards/p/tasks/busy/comments";

async fn call(app: &Arc<App>, uri: &str, body: Value, person: bool) -> Value {
    let mut request = axum::http::Request::builder().method("POST").uri(uri).header("content-type", "application/json");
    if person {
        request = request.header("x-topics-action-origin", "interface");
    }
    let mut request = request.body(axum::body::Body::from(body.to_string())).unwrap();
    request.extensions_mut().insert(topics_server_core::Caller {
        role: Some(topics_server_core::Role::Owner),
        address: std::net::Ipv4Addr::LOCALHOST.into(),
        via_tunnel: false,
        ..topics_server_core::Caller::unknown()
    });
    let answer = app.router().with_state(app.ctx.clone()).oneshot(request).await.unwrap();
    let status = answer.status();
    let said = axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap();
    assert!(status.is_success(), "{uri} {status} {}", String::from_utf8_lossy(&said));
    serde_json::from_slice(&said).unwrap_or_default()
}

/// A card at work whose agent asked one question, mid-turn, and whose leg ran out.
struct Asked {
    app: Arc<App>,
    dir: PathBuf,
    question: Value,
    row: String,
}

impl Asked {
    async fn new(name: &str, class: &str, options: &[&str]) -> Self {
        let dir = std::env::temp_dir().join(format!("wire-nodes-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let app = test_app_in(dir.clone());
        let rows = "INSERT INTO topics (id, name, slug, session_key, provider, created_at, updated_at) VALUES ('of-card', 'w', 'w', 'topic:of-card', 'claude-code', 'x', 'x');
             INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('busy', 'p', 'At work', 'in_progress', 'of-card', 'x', 'x');";
        app.ctx.db.write(move |db| db.execute_batch(rows)).await.unwrap();
        let options: Vec<Value> = options.iter().map(|o| json!({ "label": o })).collect();
        let question = json!({ "questions": [{ "question": "Do I paint the door blue or grey?", "class": class, "options": options }], "legMs": 300 });
        let mut asked = Self { app, dir, question, row: String::new() };
        assert_eq!(asked.comes_back().await["pending"], true);
        asked.row = one(&asked.app, "SELECT id FROM task_comments WHERE task_id = 'busy' ORDER BY rowid DESC LIMIT 1");
        asked
    }

    /// The asker's next leg.
    async fn comes_back(&self) -> Value {
        call(&self.app, ASK_DOOR, self.question.clone(), false).await
    }

    async fn press(&self, said: &str) {
        call(&self.app, PERSON_DOOR, json!({ "content": said, "answerTo": self.row }), true).await;
    }

    fn restart(&mut self) {
        self.app = test_app_in(self.dir.clone());
    }

    /// How many times the question stands in the thread.
    fn asked_rows(&self) -> i64 {
        one(&self.app, "SELECT COUNT(*) FROM task_comments WHERE task_id = 'busy' AND content LIKE '%Do I paint the door blue or grey?%'")
    }

    /// The question row as the thread shows it now.
    fn last_question(&self) -> String {
        one(&self.app, "SELECT content FROM task_comments WHERE task_id = 'busy' AND content LIKE '%Do I paint the door blue or grey?%' ORDER BY rowid DESC LIMIT 1")
    }

    /// Asked long enough ago for the ten-second dedupe to be over.
    async fn age_question(&self) {
        let sql = "UPDATE task_comments SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '-11 seconds') WHERE task_id = 'busy'";
        self.app.ctx.db.write(move |db| db.execute_batch(sql)).await.unwrap();
    }

    fn told_from_chat(&self) -> i64 {
        one(&self.app, "SELECT COUNT(*) FROM task_comments WHERE task_id = 'busy' AND content LIKE '%risposta dalla chat%'") // allow-italian: line on the card
    }

    async fn nothing_is_handed_over(&self) {
        let leg = self.comes_back().await;
        assert_eq!((&leg["pending"], &leg["answers"]), (&json!(true), &Value::Null), "{leg}");
        assert_eq!(self.asked_rows(), 2, "the question is on screen again, inside the dedupe window too");
    }
}

fn handed(leg: &Value) -> String {
    leg["answers"].to_string()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_press_the_restart_lost_is_handed_over_from_the_thread() {
    let mut asked = Asked::new("back-once", "visual", &["Blue", "Grey"]).await;
    asked.press("Grey").await;
    asked.restart();
    let leg = asked.comes_back().await;
    assert!(handed(&leg).contains("Grey"), "{leg}");
    assert_eq!((asked.asked_rows(), asked.told_from_chat()), (1, 0));
    // The next return of the same question is a new one.
    asked.nothing_is_handed_over().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_restarts_hand_it_over_once() {
    let mut asked = Asked::new("back-twice", "visual", &["Blue", "Grey"]).await;
    asked.press("Grey").await;
    asked.restart();
    assert!(handed(&asked.comes_back().await).contains("Grey"));
    asked.restart();
    asked.nothing_is_handed_over().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_answer_collected_before_the_restart_is_not_handed_over_again() {
    let mut asked = Asked::new("back-collected", "visual", &["Blue", "Grey"]).await;
    asked.press("Grey").await;
    assert!(handed(&asked.comes_back().await).contains("Grey"));
    asked.restart();
    asked.nothing_is_handed_over().await;
}

/// Every reply written before the record existed, and any that did not come through the board.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reply_nobody_recorded_as_owed_leaves_the_question_to_be_asked_again() {
    let mut asked = Asked::new("back-history", "visual", &["Blue", "Grey"]).await;
    asked.press("Grey").await;
    asked.app.ctx.db.write(|db| db.execute_batch("DELETE FROM deliveries WHERE kind = 'card-ask'")).await.unwrap();
    asked.restart();
    asked.nothing_is_handed_over().await;
}

/// Not handed over, never sent later either, and the question comes back naming the choice.
async fn asked_again_by_name(mut asked: Asked, choice: &str, line: &str) {
    asked.press(choice).await;
    asked.restart();
    asked.nothing_is_handed_over().await;
    let shown = asked.last_question();
    assert!(shown.contains(line) && shown.contains(choice), "{shown}");
    let comment = vec![reply_comment(&asked)];
    assert!(outbox(&asked).mark_replies_sent(&comment).is_empty(), "the queued message does not leave either");
    // The row with the line is the same question: no third one after another restart.
    asked.restart();
    assert_eq!(asked.comes_back().await["pending"], true);
    assert_eq!(asked.asked_rows(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_send_confirmation_is_never_read_back() {
    let asked = Asked::new("back-confirm", "people", &["Conferma", "Annulla"]).await; // allow-italian: the gate's own labels
    asked_again_by_name(asked, "Conferma", "La tua risposta non è partita: confermi?").await; // allow-italian: line on the card
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_yes_to_spending_is_asked_again_in_the_language_of_the_install() {
    let asked = Asked::new("back-money", "money", &["Yes", "No"]).await;
    let english = "INSERT INTO app_settings (id, output_language) VALUES (1, 'en') ON CONFLICT(id) DO UPDATE SET output_language = 'en'";
    asked.app.ctx.db.write(move |db| db.execute_batch(english)).await.unwrap();
    asked_again_by_name(asked, "Yes", "Your answer did not go through: confirm?").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pressed_after_the_dedupe_window_the_question_stays_one_and_nothing_false_is_said() {
    for (name, restart) in [("late-same", false), ("late-restart", true)] {
        let mut asked = Asked::new(name, "visual", &["Blue", "Grey"]).await;
        asked.age_question().await;
        asked.press("Grey").await;
        if restart {
            asked.restart();
        }
        let leg = asked.comes_back().await;
        assert!(handed(&leg).contains("Grey"), "{name} {leg}");
        assert_eq!((asked.asked_rows(), asked.told_from_chat()), (1, 0), "{name}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reply_to_a_superseded_question_is_not_handed_over() {
    for (name, answer_to_old) in [("back-old-named", true), ("back-old-unnamed", false)] {
        let mut asked = Asked::new(name, "visual", &["Blue", "Grey"]).await;
        call(&asked.app, AGENT_DOOR, json!({ "content": "Square or round?", "options": ["Square", "Round"], "humanAskShort": "Square or round?", "humanAskYes": "It is cut." }), false).await;
        asked.restart();
        if answer_to_old {
            asked.press("Grey").await;
        } else {
            call(&asked.app, PERSON_DOOR, json!({ "content": "Grey" }), true).await;
        }
        asked.nothing_is_handed_over().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn words_after_an_agents_comment_are_not_the_answer() {
    let mut asked = Asked::new("back-between", "visual", &["Blue", "Grey"]).await;
    call(&asked.app, AGENT_DOOR, json!({ "content": "I moved on meanwhile." }), false).await;
    asked.restart();
    call(&asked.app, PERSON_DOOR, json!({ "content": "Grey" }), true).await;
    asked.nothing_is_handed_over().await;
}

fn reply_comment(asked: &Asked) -> String {
    one(&asked.app, "SELECT id FROM task_comments WHERE task_id = 'busy' AND author = 'user' ORDER BY rowid DESC LIMIT 1")
}

/// The dispatcher's own door for a comment that leaves as a message, over this server.
fn outbox(asked: &Asked) -> crate::wire::dispatcher::DispatcherHost {
    crate::wire::dispatcher::DispatcherHost { app: asked.app.clone() }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn read_from_the_thread_first_the_queued_message_does_not_leave() {
    let mut asked = Asked::new("back-first", "visual", &["Blue", "Grey"]).await;
    asked.restart();
    asked.press("Grey").await;
    assert!(handed(&asked.comes_back().await).contains("Grey"));
    let comment = vec![reply_comment(&asked)];
    assert!(outbox(&asked).mark_replies_sent(&comment).is_empty());
    assert_eq!(outbox(&asked).replies_held_by_asker(&comment), comment);
    // Written again by the person, it is another comment and leaves once.
    call(&asked.app, PERSON_DOOR, json!({ "content": "Blue after all" }), true).await;
    let again = vec![reply_comment(&asked)];
    assert_eq!(outbox(&asked).mark_replies_sent(&again), again);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sent_as_a_message_first_the_asker_is_not_told_it_twice_and_does_not_hang() {
    let mut asked = Asked::new("back-after", "visual", &["Blue", "Grey"]).await;
    asked.restart();
    asked.press("Grey").await;
    let comment = vec![reply_comment(&asked)];
    assert_eq!(outbox(&asked).mark_replies_sent(&comment), comment);
    let leg = asked.comes_back().await;
    assert!(handed(&leg).contains("already reached you") && !handed(&leg).contains("Grey"), "{leg}");
    assert_eq!(asked.asked_rows(), 1);
    // Told once: the same question from then on is a new one.
    asked.nothing_is_handed_over().await;
}

impl Asked {
    fn chat_calls(&self, status: &str) -> String {
        json!([{ "id": "ask1", "name": "ask_user_question", "status": status, "args": { "questions": self.question["questions"] } }]).to_string()
    }

    /// The same question, answered on its panel in the chat.
    async fn answer_in_chat(&self, said: &str) {
        let calls = self.chat_calls("waiting_for_input");
        let row = "INSERT INTO messages (id, session_key, role, content, tool_calls, partial, timestamp, sort_order) VALUES ('ask-row', 'topic:of-card', 'assistant', '', ?1, 0, 'x', 0)";
        self.app.ctx.db.write(move |db| db.execute(row, [calls])).await.unwrap();
        let answer = json!({ "sessionKey": "topic:of-card", "toolCallId": "ask1", "response": { "kind": "questions", "answers": { "answer": said } } });
        call(&self.app, "/api/chat/tool-response", answer, true).await;
    }

    /// The asker comes for it and its turn closes the row; it may ask the same again after that.
    async fn never_gets(&self, card_words: &str) {
        let first = self.comes_back().await;
        assert!(!handed(&first).contains(card_words), "{first}");
        let calls = self.chat_calls("success");
        self.app.ctx.db.write(move |db| db.execute("UPDATE messages SET tool_calls = ?1 WHERE id = 'ask-row'", [calls])).await.unwrap();
        let next = self.comes_back().await;
        assert!(next["pending"] == true && !handed(&next).contains(card_words), "{next}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chat_answer_after_a_press_leaves_the_press_owed_to_nobody() {
    for (name, restart) in [("both-restart", true), ("both-live", false)] {
        let mut asked = Asked::new(name, "visual", &["Blue", "Grey"]).await;
        if restart {
            asked.restart();
        }
        asked.press("Grey").await;
        asked.answer_in_chat("Blue").await;
        let comment = vec![reply_comment(&asked)];
        assert!(outbox(&asked).mark_replies_sent(&comment).is_empty(), "{name}: the press does not leave as a message either");
        asked.never_gets("Grey").await;
        // Nor after one more restart.
        asked.restart();
        assert!(!handed(&asked.comes_back().await).contains("Grey"), "{name}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_press_after_the_chat_answered_is_not_owed_and_the_card_says_who_did() {
    let mut asked = Asked::new("both-chat-first", "visual", &["Blue", "Grey"]).await;
    asked.restart();
    asked.answer_in_chat("Blue").await;
    assert_eq!(asked.told_from_chat(), 1);
    asked.press("Grey").await;
    asked.restart();
    asked.never_gets("Grey").await;
}
