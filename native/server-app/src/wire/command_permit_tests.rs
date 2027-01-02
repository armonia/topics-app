//! The one-time permission of a command (AGENT-PERMIT-01) through the server's own
//! routes: the question on its row, the click, and the permission a CLI asks.

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_core::js::now_ms;
use topics_server_shared::server::command_permit::{ApprovedCommand, COMMAND_PERMITS};

use super::switch_on_tests::{ask, built};
use crate::App;

const TAKE: &str = "/api/chat/command-permit/take";

/// A row of the chat that carries this call, as its turn writes it.
async fn row(app: &Arc<App>, session: &str, call: Value) {
    let (session, id, calls) = (session.to_string(), format!("row-{}", call["id"].as_str().unwrap()), json!([call]).to_string());
    app.ctx
        .db
        .write(move |db| {
            db.execute(
                "INSERT INTO messages (id, session_key, role, content, tool_calls, partial, timestamp, sort_order) VALUES (?1, ?2, 'assistant', '', ?3, 0, 'x', (SELECT COUNT(*) FROM messages))",
                [id, session, calls],
            )
        })
        .await
        .unwrap();
}

/// The permission a CLI asks for a shell line, once the line is on the chat's row.
async fn bash(app: &Arc<App>, session: &str, id: &str, command: &str) -> Value {
    row(app, session, json!({ "id": id, "name": "Bash", "status": "running", "args": { "command": command } })).await;
    asked(app, session, id, command).await
}

async fn asked(app: &Arc<App>, session: &str, id: &str, command: &str) -> Value {
    let body = json!({ "toolName": "Bash", "toolUseId": id, "input": { "command": command }, "legMs": 100 });
    ask(app, "POST", &format!("/api/sessions/{session}/permission"), body, true).await.1
}

/// The question on its row, and an answer to it: the person's, or an agent's.
async fn answered(app: &Arc<App>, id: &str, command: &str, answer: &str, agent: bool) {
    answered_from(app, id, command, answer, agent, json!([command])).await;
}

/// `drawn`: the commands of the options pressed, as the panel that answers drew them.
async fn answered_from(app: &Arc<App>, id: &str, command: &str, answer: &str, agent: bool, drawn: Value) {
    let options = json!([{ "label": "Delete them", "approve_command": command }, { "label": "Leave them" }]);
    row(app, "topic:t", json!({ "id": id, "name": "ask_user_question", "status": "waiting_for_input", "args": { "questions": [{ "question": id, "class": "irreversible", "options": options }] } })).await;
    let body = json!({ "sessionKey": "topic:t", "toolCallId": id, "response": { "kind": "questions", "answers": { id: answer }, "approves": drawn } });
    let (status, said) = ask(app, "POST", "/api/chat/tool-response", body, agent).await;
    assert_eq!(status, 200, "{said}");
}

fn passed(answer: &Value) -> bool {
    answer["decision"] == "allow"
}

/// @covers AGENT-PERMIT-01
#[tokio::test(flavor = "multi_thread")]
async fn a_click_lets_the_command_on_the_panel_run_once_in_its_chat() {
    let (_at, app) = built("permit-click").await;
    let command = "find /opt/permit-click/shots /opt/permit-click/clips -delete";
    let before = bash(&app, "topic:t", "b1", command).await;
    assert!(before["reason"].as_str().is_some_and(|r| r.contains("Comando bloccato") && r.contains("approve_command")), "{before}"); // allow-italian: the refusal the model reads

    for (id, answer, agent) in [("q1", "Leave them", false), ("q2", "Delete them, go on", false), ("q3", "I say: Delete them", false), ("q4", "Delete them", true)] {
        answered(&app, id, command, answer, agent).await;
        assert!(!passed(&bash(&app, "topic:t", &format!("after-{id}"), command).await), "{answer} by {agent}");
    }

    answered(&app, "q5", command, "Delete them", false).await;
    assert!(!passed(&bash(&app, "topic:t", "b2", "find /opt/permit-click/shots /opt/permit-click/clipz -delete").await), "one letter changed");
    assert!(!passed(&bash(&app, "topic:u", "b3", command).await), "another chat");
    assert!(!passed(&asked(&app, "topic:t", "nobody-said", command).await), "a call the chat's turn never made");
    assert_eq!(bash(&app, "topic:t", "b4", command).await, json!({ "decision": "allow" }));
    assert!(!passed(&bash(&app, "topic:t", "b5", command).await), "the second time");
}

/// @covers AGENT-PERMIT-01
#[tokio::test(flavor = "multi_thread")]
async fn a_click_lets_one_deletion_on_another_machine_run_once() {
    let (_at, app) = built("permit-ssh").await;
    let on = |host: &str, folders: &str| format!("ssh {host} 'rm -r {folders}'");
    let four = "/srv/a/one /srv/a/two /srv/a/three /srv/a/four";
    let command = on("host", four);
    let before = bash(&app, "topic:t", "s1", &command).await;
    assert!(!passed(&before) && before["reason"].as_str().is_some_and(|r| r.contains("approve_command")), "{before}");
    answered(&app, "s-q", &command, "Delete them", false).await;
    for (id, other) in [("s2", on("host", &format!("{four} /srv/a/five"))), ("s3", on("other", four)), ("s4", format!("ssh host rm -r {four}"))] {
        assert!(!passed(&bash(&app, "topic:t", id, &other).await), "{other}");
    }
    assert_eq!(bash(&app, "topic:t", "s5", &command).await, json!({ "decision": "allow" }));
    assert!(!passed(&bash(&app, "topic:t", "s6", &command).await), "the second time");

    let root = on("host", "/srv/a/one /root");
    answered(&app, "s-root", &root, "Delete them", false).await;
    assert!(!passed(&bash(&app, "topic:t", "s7", &root).await));
}

/// A place that answers without the command on screen only answers.
///
/// @covers AGENT-PERMIT-01
#[tokio::test(flavor = "multi_thread")]
async fn an_answer_from_where_the_command_is_not_shown_approves_nothing() {
    let (_at, app) = built("permit-unseen").await;
    let command = "rm -rf /opt/permit-unseen/x";
    for (n, drawn) in [Value::Null, json!([]), json!([null]), json!(["rm -rf /opt/permit-unseen/y"])].into_iter().enumerate() {
        answered_from(&app, &format!("q{n}"), command, "Delete them", false, drawn).await;
        assert!(!passed(&bash(&app, "topic:t", &format!("b{n}"), command).await));
    }
}

/// @covers AGENT-PERMIT-01
#[tokio::test(flavor = "multi_thread")]
async fn a_click_does_not_lift_what_is_not_the_persons_to_lift() {
    let (_at, app) = built("permit-beyond").await;
    let root = app.root.to_string_lossy().into_owned();
    for (n, command) in ["rm -rf /", "git reset --hard; rm -rf /", "pkill -f permit-beyond -P 1", "rm -rf /opt/permit-beyond; pkill -f permit-beyond -P 1", "rm -rf relative", "rm -rf $HOME"].iter().enumerate() {
        answered(&app, &format!("q{n}"), command, "Delete them", false).await;
        let said = bash(&app, "topic:t", &format!("b{n}"), command).await;
        assert!(!passed(&said) && !said["reason"].as_str().unwrap_or_default().contains("approve_command"), "{root}: {command}: {said}");
    }
}

/// @covers AGENT-PERMIT-01
#[tokio::test(flavor = "multi_thread")]
async fn a_ticket_without_the_daemon_token_spends_nothing() {
    let (_at, app) = built("permit-ticket").await;
    let command = "rm -rf /opt/permit-ticket";
    COMMAND_PERMITS.grant("topic:permit-ticket", &ApprovedCommand { command: command.into(), cwd: None }, now_ms());
    let ticket = COMMAND_PERMITS.open_turn("topic:permit-ticket").unwrap();
    let (status, body) = ask(&app, "POST", TAKE, json!({ "command": command, "sessionKey": "topic:permit-ticket", "ticket": ticket }), true).await;
    assert_eq!(status, 401, "{body}");
    assert!(COMMAND_PERMITS.holds("topic:permit-ticket", command, None, now_ms()));
}
