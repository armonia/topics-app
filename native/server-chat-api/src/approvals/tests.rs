//! The cases of Bun's `permission.test.ts` and `topics.tool-response-row.test.ts`
//! that decide something in these files, over the scripted ports.

use std::sync::Arc;

use serde_json::{json, Value};

use super::scripted::Scripted;
use super::{permission, tool_response, Answer};
use crate::ports::RequestInfo;
use crate::terminal::bridge_messages::{decode_base64, BridgeMessages};
use crate::terminal::session_create::{create_session, SessionRequest};

async fn post(fake: &Scripted, path: &str, body: Value) -> Answer {
    let request = RequestInfo { method: "POST".into(), target: path.into(), ..Default::default() };
    permission::route(fake, &request, path, &body).await.unwrap().unwrap()
}

#[tokio::test]
async fn widening_what_agents_may_do_needs_the_person_and_leaves_the_request_pending() {
    for decision in ["allow_always", "allow_free"] {
        let fake = Scripted::new(&json!({ "personOnlyBody": [{ "error": "person only" }] }));
        let answer = post(&fake, "/api/sessions/topic%3Aa/permission-response", json!({ "toolCallId": "t", "decision": decision })).await;
        assert_eq!((answer.status, answer.body["code"].as_str()), (403, Some("person_only")));
        assert!(!fake.names().iter().any(|n| n == "resolvePendingPermission" || n == "deliverDecision"));
    }
    let fake = Scripted::new(&json!({}));
    assert_eq!(post(&fake, "/api/tool-grants", json!({ "pattern": "Bash" })).await.status, 403);
    assert!(!fake.names().iter().any(|n| n == "addToolGrant"));
}

#[tokio::test]
async fn an_unknown_decision_is_neither_a_yes_nor_a_no() {
    let fake = Scripted::new(&json!({}));
    let answer = post(&fake, "/api/sessions/a/permission-response", json!({ "toolCallId": "t", "decision": "yes" })).await;
    assert_eq!(answer.status, 400);
    assert!(!fake.names().iter().any(|n| n == "deliverDecision"));
}

#[tokio::test]
async fn a_tool_no_turn_announced_is_refused_after_the_grace() {
    let fake = Scripted::new(&json!({
        "beginPermission": [true],
        "recentActiveRows": [[]],
        "decidePermissionPaint": [{ "targetId": "t" }],
        "permissionAgeMs": [15000],
    }));
    let answer = post(&fake, "/api/sessions/a/permission", json!({ "toolName": "Bash", "toolUseId": "t" })).await;
    assert_eq!(answer.body["cancelled"], true);
    assert!(!fake.names().iter().any(|n| n == "waitForDecision"));
}

#[tokio::test]
async fn an_answer_nobody_collects_becomes_the_next_message() {
    let fake = Scripted::new(&json!({
        "recentActiveRows": [[{ "id": "r1" }]],
        "rowCarryingTool": ["r1"],
        "hasPendingAsk": [true],
        "askStillPolled": [true],
        "routeAnswer": ["live"],
        "answerAsNextMessage": ["quoted"],
    }));
    let body = json!({ "sessionKey": "a", "toolCallId": "t", "response": { "kind": "questions", "answers": { "q": "yes" } } });
    let answer = tool_response::tool_response(Arc::new(fake.clone()), &RequestInfo::default(), &body).await;
    assert_eq!(answer.status, 200);
    assert!(!fake.names().iter().any(|n| n == "enqueue"));
    fake.unclaimed();
    let names = fake.names();
    assert!(names.iter().any(|n| n == "markAnswerOwed") && names.iter().any(|n| n == "enqueue"));
}

#[test]
fn three_spawn_errors_recycle_the_bridge_and_a_duplicate_create_does_not_count() {
    let fake = Scripted::new(&json!({}));
    let handler = BridgeMessages::default();
    for code in ["exists", "x", "exists", "x"] {
        handler.handle(&fake, &json!({ "type": "error", "code": code }));
    }
    assert!(!fake.names().iter().any(|n| n == "recycleBridge"));
    handler.handle(&fake, &json!({ "type": "error" }));
    assert!(fake.names().iter().any(|n| n == "recycleBridge"));
    assert_eq!(decode_base64("aGVsbG8="), b"hello");
}

#[tokio::test(start_paused = true)]
async fn a_codex_pane_captures_the_id_of_its_rollout() {
    let fake = Scripted::new(&json!({
        "resolveCodexBin": ["/bin/codex"],
        "createPty": [42],
        "sessionsGet": [{ "id": "s", "type": "codex" }],
        "discoverCodexSessionId": [null, "rollout-1"],
    }));
    let request = SessionRequest { id: "s".into(), session_type: "codex".into(), cwd: "/w".into(), ..Default::default() };
    create_session(Arc::new(fake.clone()), request).await.unwrap();
    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    assert!(fake.names().iter().any(|n| n == "updateResumePointer"));
}
