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

/// A chat on «Approva per me», with a row to paint the panel on.
fn reviewing(extra: Value) -> Scripted {
    let mut script = json!({
        "sessionPolicy": [{ "reviewing": true, "free": false, "projectPath": "/work/repo", "agentCwd": "/work/repo" }],
        "beginPermission": [true],
        "recentActiveRows": [[{ "id": "r1" }]],
        "rowCarryingTool": ["r1"],
        "decidePermissionPaint": [{ "targetId": "t" }],
        "waitForDecision": [{ "$throw": "leg", "code": "timeout" }],
    });
    script.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    Scripted::new(&script)
}

fn asked(tool: &str, id: &str) -> Value {
    json!({ "toolName": tool, "toolUseId": id, "input": { "command": "bun test", "cwd": "sub" } })
}

#[tokio::test]
async fn the_reviewers_allow_and_deny_are_final_and_asked_once() {
    let fake = reviewing(json!({ "reviewPermission": [{ "verdict": "allow" }] }));
    for _ in 0..2 {
        assert_eq!(post(&fake, "/api/sessions/rv-allow/permission", asked("Edit", "a1")).await.body["decision"], "allow");
    }
    assert_eq!(fake.names().iter().filter(|n| *n == "reviewPermission").count(), 1);
    let fake = reviewing(json!({ "reviewPermission": [{ "verdict": "deny", "reason": "leaks a key" }] }));
    let answer = post(&fake, "/api/sessions/rv-deny/permission", asked("Edit", "d1")).await;
    assert_eq!(answer.body["reason"], "permission for Edit refused by the reviewer: leaks a key");
    assert!(!fake.names().iter().any(|n| n == "waitForDecision"));
}

#[tokio::test]
async fn a_flag_asks_the_person_with_the_reviewers_note_and_refuses_on_a_card() {
    let flag = json!({ "reviewPermission": [{ "verdict": "flag", "reason": "a deploy" }] });
    let fake = reviewing(flag.clone());
    assert_eq!(post(&fake, "/api/sessions/rv-flag/permission", asked("Bash", "f1")).await.body["pending"], true);
    let frame = fake.calls().into_iter().find(|c| c[1]["type"] == "stream:tool_permission_required").unwrap();
    assert_eq!(frame[1]["request"]["reviewerNote"], "a deploy");
    let mut card = flag;
    card["dispatched"] = json!([true]);
    let fake = reviewing(card);
    let answer = post(&fake, "/api/sessions/rv-card/permission", asked("Bash", "f2")).await;
    assert!(answer.body["reason"].as_str().unwrap().contains("nobody can approve it here: a deploy"));
}

#[tokio::test]
async fn a_saved_consent_does_not_switch_the_reviewer_off_and_a_fixed_rule_beats_both() {
    let fake = reviewing(json!({ "decideGrantForTool": ["allow"], "reviewPermission": [{ "verdict": "deny", "reason": "no" }] }));
    for (tool, id) in [("Bash", "g1"), ("Read", "g2")] {
        assert_eq!(post(&fake, "/api/sessions/rv-grant/permission", asked(tool, id)).await.body["cancelled"], true);
    }
    assert!(!fake.names().iter().any(|n| n == "decideGrantForTool"));
    assert_eq!(post(&fake, "/api/sessions/rv-grant/permission", asked("Edit", "g3")).await.body["decision"], "allow");
    let fake = reviewing(json!({ "decideGrantForTool": ["allow"], "fixedRefusal": ["not yours"] }));
    let answer = post(&fake, "/api/sessions/rv-fixed/permission", asked("Edit", "x1")).await;
    assert_eq!(answer.body["reason"], "permission for Edit refused by a fixed rule: not yours");
}

#[tokio::test]
async fn a_run_command_is_judged_in_its_own_folder_and_remembered_for_its_start() {
    let fake = reviewing(json!({ "confineCommandCwd": ["/work/repo", "/work/repo/sub"], "fixedRefusal": [null], "reviewPermission": [{ "verdict": "allow" }] }));
    post(&fake, "/api/sessions/rv-run/permission", asked("mcp__topics__run_command", "c1")).await;
    // The first confine is the asked folder, the second the agent's: they differ here.
    let remembered = fake.calls().into_iter().find(|c| c[0] == "rememberReviewedCommand").unwrap();
    assert_eq!(remembered, json!(["rememberReviewedCommand", "rv-run", "bun test", "/work/repo"]));
}

#[tokio::test]
async fn a_grant_for_the_project_is_the_persons_and_is_written_with_the_tool_on_the_row() {
    let fake = Scripted::new(&json!({ "personOnlyBody": [{ "error": "person only" }] }));
    let body = json!({ "toolCallId": "t", "decision": "allow_always_project" });
    assert_eq!(post(&fake, "/api/sessions/a/permission-response", body.clone()).await.status, 403);
    let fake = Scripted::new(&json!({
        "isVerifiedPerson": [true], "isPermissionDecision": [true], "resolvePendingPermission": ["t"],
        "recentActiveRows": [[{ "id": "r1" }]], "rowCarryingTool": ["r1"], "toolNameOnRow": ["Edit"],
    }));
    assert_eq!(post(&fake, "/api/sessions/a/permission-response", body).await.status, 200);
    assert!(fake.calls().contains(&json!(["addProjectToolGrant", "a", "Edit"])));
    assert!(!fake.names().iter().any(|n| n == "addToolGrant"));
}
