//! Who waits for whom, through the doors a window and an agent use: a chat that left its
//! work to a card (CHAT-CLOSE-02) and a sub-agent that answers the chat that runs it
//! (SUBAGENT-21).

use topics_server_providers::{Capability, ChatMessage, CompletionOptions, CompletionResult, ProviderError, SendOutcome, StreamEvent};

use crate::wire::chat_api::test_provider::only_provider;
use super::*;

const ASKS: &str = "Delivered.\n\nShall I go on with the second part?";

/// Answers every message with the same question and closes the turn.
struct Asks;

#[async_trait::async_trait]
impl Provider for Asks {
    fn name(&self) -> &str {
        "fake"
    }
    fn capabilities(&self) -> &[Capability] {
        &[Capability::Streaming]
    }
    fn connected(&self) -> bool {
        true
    }
    fn start(&self) {}
    async fn send_chat(&self, _: &str, _: &str, handler: Handler, _: SendOptions) -> Result<SendOutcome, ProviderError> {
        handler.event(StreamEvent::TextDelta { text: ASKS.into(), full_text: ASKS.into() });
        handler.event(StreamEvent::Done { message: None });
        Ok(SendOutcome::default())
    }
    async fn complete(&self, _: Vec<ChatMessage>, _: CompletionOptions) -> Result<CompletionResult, ProviderError> {
        Ok(CompletionResult::default())
    }
}

fn person() -> Vec<(&'static str, String)> {
    vec![("x-topics-action-origin", "interface".into())]
}

async fn world(name: &str) -> Arc<App> {
    let app = server(name).await;
    only_provider(&app, Arc::new(Asks));
    crate::wire::attention::start(&app);
    app
}

/// What the server tells the windows of this chat: what it waits for.
async fn waits(app: &Arc<App>, id: &str) -> (Value, Vec<String>) {
    let (status, said) = ask(app, "GET", "/api/close-states", &person(), Value::Null).await;
    assert_eq!(status, 200, "{said}");
    let state = said["states"][id].clone();
    let kinds = state["waits"].as_array().into_iter().flatten().filter_map(|w| w["kind"].as_str().map(str::to_string)).collect();
    (state, kinds)
}

/// The saved state of `b` once `done` holds, and how many times the person was told of it.
async fn light(app: &Arc<App>, what: &str, done: impl Fn(&str, &Value) -> bool) -> (String, i64) {
    for _ in 0..800 {
        let read = app.ctx.db.read_blocking(|db| {
            db.query_row(
                "SELECT state, COALESCE(last_turn, 'null'), (SELECT COUNT(*) FROM notification_log WHERE group_key = 'topic:b') FROM subject_attention WHERE subject = 'topic:b'",
                [],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?)),
            )
        });
        if let Ok((state, turn, told)) = read {
            if done(&state, &serde_json::from_str(&turn).unwrap_or(Value::Null)) {
                return (state, told);
            }
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("{what}: never");
}

/// @covers CHAT-CLOSE-02
/// 31/12: the last check was on a card and the chat had declared itself closable. «I still
/// see you waiting», and the answer to that took the declaration back.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chat_that_left_its_work_to_a_card_does_not_wait_for_it() {
    let app = world("whose-card").await;
    post(&app, "topic:c", "Make the video", json!({}), &person()).await;
    let card = json!({ "text": "Check the video", "status": "todo", "originTopicId": "c" });
    let (status, card) = ask(&app, "POST", "/api/boards/p/tasks", &person(), card).await;
    assert_eq!(status, 201, "{card}");
    assert!(waits(&app, "c").await.1.contains(&"card".to_string()), "opened, and nothing declared");
    tokio::time::sleep(Duration::from_millis(5)).await;
    let (status, said) = ask(&app, "PUT", "/api/sessions/topic%3Ac/close-state", &person(), json!({ "state": "closable", "reason": "the check is on its card" })).await;
    assert_eq!(status, 200, "{said}");
    post(&app, "topic:c", "I still see you waiting", json!({}), &person()).await;
    let (state, kinds) = waits(&app, "c").await;
    assert!(!kinds.contains(&"card".to_string()), "{state}");
    assert_eq!(state["handedCards"], json!([card["id"]]), "the windows leave that card out of their own list");
    // The one it names is a wait.
    let named = json!({ "state": "waiting", "reason": "r", "waits": [{ "kind": "card", "task_id": card["id"] }] });
    assert_eq!(ask(&app, "PUT", "/api/sessions/topic%3Ac/close-state", &person(), named).await.0, 200);
    assert!(waits(&app, "c").await.1.contains(&"card".to_string()));
}

/// @covers SUBAGENT-21, CHAT-CLOSE-02
/// 31/12: a chat of the person, given to another one as its child. Every turn its parent asked of it then ended
/// as news for the person: a lit row, a push, and its question to the parent as theirs.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_child_answers_its_parent_in_silence_and_still_lights_for_what_only_the_person_can_give() {
    let app = world("whose-child").await;
    sql(&app, "INSERT INTO subagents (id, parent_session_key, name, cwd, runtime, session_key, created_at, adopted_at, adopted_by, engaged_at) VALUES ('b', 'topic:a', 'Grips', '/work', 'topics', 'topic:b', 'x', 'x', 'human', 'x')".into()).await;
    post(&app, "topic:b", "Do the grips", json!({ "fromAgent": true }), &token_of("topic:a")).await;
    let (state, told) = light(&app, "the parent's turn ends", |state, turn| state != "working" && turn["id"].is_string()).await;
    assert_eq!((state.as_str(), told), ("idle", 0), "the parent has the result: nothing of it is the person's");
    let (state, kinds) = waits(&app, "b").await;
    assert!(!kinds.contains(&"question".to_string()), "{state}");

    // A permission is theirs to give, whoever opened the turn.
    let asked = {
        let app = app.clone();
        let body = json!({ "toolName": "Bash", "toolUseId": "tool1", "input": { "command": "ls" }, "legMs": 20_000 });
        tokio::spawn(async move { ask(&app, "POST", "/api/sessions/topic%3Ab/permission", &person(), body).await })
    };
    // The state is saved before the line of the log that tells it.
    let mut told = 0;
    for _ in 0..200 {
        told = light(&app, "a permission", |state, _| state == "needs-you").await.1;
        if told > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(told, 1);
    let allow = json!({ "toolCallId": "tool1", "decision": "allow" });
    assert_eq!(ask(&app, "POST", "/api/sessions/topic%3Ab/permission-response", &person(), allow).await.0, 200);
    asked.await.expect("the permission");
    light(&app, "the permission is given", |state, _| state == "idle").await;

    // Declaring that it waits for somebody asks the person nothing.
    let waiting = json!({ "state": "waiting", "reason": "r", "waits": [{ "kind": "person", "who": "whoever coordinates" }] });
    assert_eq!(ask(&app, "PUT", "/api/sessions/topic%3Ab/close-state", &person(), waiting).await.0, 200);
    assert_eq!(waits(&app, "b").await.1, ["parent"]);
    assert_eq!(light(&app, "a declared wait", |_, _| true).await.0, "idle");

    // So is a question it pins for them.
    let pinned = json!({ "class": "decision", "question": "Which colour?", "options": [{ "label": "Blue" }, { "label": "Red" }] });
    let (status, said) = ask(&app, "POST", "/api/sessions/topic%3Ab/open-questions", &person(), pinned).await;
    assert_eq!(status, 201, "{said}");
    assert_eq!(waits(&app, "b").await.1, ["question", "person"]);
    sql(&app, "UPDATE open_questions SET status = 'withdrawn'".into()).await;

    // And the answer to what they write there themselves.
    post(&app, "topic:b", "And the jump?", json!({}), &person()).await;
    light(&app, "the answer to the person", |state, _| state == "finished").await;
    assert_eq!(waits(&app, "b").await.1, ["person", "question"], "this one is asked of them");
}

/// @covers KANBAN-REVIEW-OPTIONS-01
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pinned_question_that_asks_nothing_is_refused_with_every_reason_and_nobody_waits() {
    let app = world("unreadable-question").await;
    let told = json!({ "question": "The margins of #437 go up.", "short": "The margins go up", "options": ["Yes", "No"] });
    let (status, said) = ask(&app, "POST", "/api/sessions/topic%3Ab/open-questions", &person(), told).await;
    let error = said["error"].as_str().unwrap_or_default();
    assert_eq!(status, 400, "{said}");
    for reason in ["declare its `class`", "question: holds a card or pull request number", "question: asks nothing", "short: asks nothing"] {
        assert!(error.contains(reason), "{reason}: {error}");
    }
    assert!(!waits(&app, "b").await.1.contains(&"question".to_string()));
}
