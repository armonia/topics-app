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

async fn asked(script: Value, tool: &str, id: &str) -> (Answer, Vec<String>) {
    let fake = Scripted::new(&script);
    let answer = post(&fake, "/api/sessions/a/permission", json!({ "toolName": tool, "toolUseId": id })).await;
    (answer, fake.names())
}

#[tokio::test]
async fn a_fixed_refusal_comes_before_every_consent() {
    let script = json!({ "sessionPolicy": [{ "free": true }], "fixedRefusal": ["no"], "decideGrantForTool": ["allow"] });
    let (answer, calls) = asked(script, "Bash", "fixed").await;
    assert_eq!(answer.body["cancelled"], true);
    assert!(!calls.iter().any(|n| n == "decideGrantForTool"));
}

#[tokio::test]
async fn under_review_a_saved_consent_never_covers_a_shell_and_a_card_has_nobody_to_ask() {
    let script = |verdict: &str, card: bool| json!({ "sessionPolicy": [{ "reviewing": true }], "reviewPermission": [{ "verdict": verdict, "reason": "why" }], "decideGrantForTool": ["allow"], "isCardSession": [card] });
    let (answer, calls) = asked(script("deny", false), "Bash", "deny").await;
    assert_eq!(answer.body["cancelled"], true);
    assert!(!calls.iter().any(|n| n == "decideGrantForTool"));
    assert_eq!(asked(script("allow", false), "Bash", "allow").await.0.body["decision"], "allow");
    let (answer, calls) = asked(script("flag", true), "Bash", "card").await;
    assert_eq!(answer.body["cancelled"], true);
    assert!(!calls.iter().any(|n| n == "beginPermission"));
    // A tool that is no shell keeps its saved consent.
    assert_eq!(asked(script("deny", false), "WebFetch", "grant").await.0.body["decision"], "allow");
}

#[tokio::test]
async fn under_review_a_saved_consent_does_not_cover_powershell() {
    let script = json!({ "sessionPolicy": [{ "reviewing": true }], "reviewPermission": [{ "verdict": "deny", "reason": "why" }], "decideGrantForTool": ["allow"], "isCardSession": [false] });
    let (answer, calls) = asked(script, "PowerShell", "powershell").await;
    assert_eq!(answer.body["cancelled"], true);
    assert!(!calls.iter().any(|n| n == "decideGrantForTool"));
}

#[tokio::test]
async fn a_grant_for_this_project_is_the_persons_too() {
    let fake = Scripted::new(&json!({ "personOnlyBody": [{ "error": "person only" }] }));
    let answer = post(&fake, "/api/sessions/a/permission-response", json!({ "toolCallId": "t", "decision": "allow_always_project" })).await;
    assert_eq!((answer.status, answer.body["code"].as_str()), (403, Some("person_only")));
    assert!(!fake.names().iter().any(|n| n == "resolvePendingPermission"));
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

/// SCHED-16: the click of the person switches on the jobs of the option, says it
/// under the answer, and an agent's own answer is only an answer.
#[tokio::test]
async fn an_answer_that_names_jobs_switches_them_on_only_for_the_person() {
    let run = |who: Value, label: &'static str| {
        let mut script = json!({
            "recentActiveRows": [[{ "id": "r1" }]], "rowCarryingTool": ["r1"], "rowCarryingAsk": ["r1"], "askStillPolled": [true], "routeAnswer": ["live"],
            "storedToolCall": [{ "startedAt": 7, "args": { "questions": [{ "question": "q", "options": [{ "label": "yes", "enable_job_ids": ["j"] }, { "label": "no" }] }] } }],
            "switchJobsOn": [[{ "jobId": "j", "name": "Nightly", "outcome": "switched_on" }]], "personOnlyBody": [{ "code": "person_only" }],
        });
        for (name, value) in who.as_object().into_iter().flatten() {
            script[name] = json!([value]);
        }
        let fake = Scripted::new(&script);
        async move {
            let body = json!({ "sessionKey": "a", "toolCallId": "t", "response": { "kind": "questions", "answers": { "q": label } } });
            let answer = tool_response::tool_response(Arc::new(fake.clone()), &RequestInfo::default(), &body).await;
            let call = |name: &str| fake.calls().into_iter().find(|c| c[0] == name);
            (answer, call("switchJobsOn"), call("deliverAnswer"))
        }
    };
    let person = json!({ "isPersonForOwnSetting": true, "isPersonByInterface": true });
    let (answer, switched, delivered) = run(person.clone(), "yes").await;
    assert_eq!(switched, Some(json!(["switchJobsOn", ["j"], 7.0])));
    assert_eq!(answer.body["jobSwitches"][0]["outcome"], "switched_on");
    assert_eq!(delivered.unwrap()[2]["q"], "yes\nAccesi: Nightly"); // allow-italian: line shown in the chat

    let (answer, switched, delivered) = run(person, "no").await;
    assert_eq!((answer.body.get("jobSwitches"), switched, delivered.is_some()), (None, None, true));

    // With a key registered the app is told to sign: nothing is delivered yet.
    let (answer, switched, delivered) = run(json!({ "isPersonByInterface": true }), "yes").await;
    assert_eq!((answer.status, answer.body["code"].as_str(), switched, delivered), (403, Some("person_only"), None, None));

    let (answer, switched, delivered) = run(json!({}), "yes").await;
    assert_eq!((answer.status, answer.body.get("jobSwitches"), switched), (200, None, None));
    assert_eq!(delivered.unwrap()[2]["q"], "yes");
}

/// The option's command runs once only for the person who picked that very option and signed.
///
/// @covers AGENT-PERMIT-01
#[tokio::test]
async fn an_answer_approves_a_command_only_for_the_person_who_picked_it_and_signed() {
    let run = |who: &[&str], label: &'static str, option: Value, drawn: bool| {
        let drawn = if drawn { json!([option["approve_command"]]) } else { json!([]) };
        let mut script = json!({
            "recentActiveRows": [[{ "id": "r1" }]], "rowCarryingTool": ["r1"], "rowCarryingAsk": ["r1"], "askStillPolled": [true], "routeAnswer": ["live"],
            "storedToolCall": [{ "args": { "questions": [{ "question": "q", "options": [option, { "label": "no" }] }] } }],
            "switchJobsOn": [[{ "jobId": "j", "name": "Nightly", "outcome": "switched_on" }]], "personOnlyBody": [{ "code": "person_only" }],
        });
        for name in who {
            script[name.trim_start_matches('!')] = json!([!name.starts_with('!')]);
        }
        let fake = Scripted::new(&script);
        async move {
            // What the window says of the command counts for nothing.
            let response = json!({ "kind": "questions", "answers": { "q": label }, "approves": drawn, "approve_command": "other", "options": [{ "label": label, "approve_command": "other" }] });
            let body = json!({ "sessionKey": "a", "toolCallId": "t", "response": response });
            let answer = tool_response::tool_response(Arc::new(fake.clone()), &RequestInfo::default(), &body).await;
            let calls = fake.calls();
            let call = |name: &str| calls.iter().find(|c| c[0] == name).cloned();
            (answer.status, call("grantCommand"), call("deliverAnswer").map(|c| c[2]["q"].clone()), call("switchJobsOn").is_some(), fake.names())
        }
    };
    let yes = json!({ "label": "yes", "approve_command": "rm -rf /a/b", "approve_command_cwd": "/a" });
    let granted = Some(json!(["grantCommand", "a", "rm -rf /a/b", "/a"]));
    let approved = Some(json!("yes\nComando approvato: passa una volta sola, entro un'ora.")); // allow-italian: line shown in the chat
    let unsigned = Some(json!("yes\nComando non approvato: manca la firma della persona, quindi resta bloccato.")); // allow-italian: line shown in the chat
    let signed = ["isSignedByPerson", "personCanSign", "isPersonByInterface"];
    let (status, grant, delivered, _, names) = run(&signed, "yes", yes.clone(), true).await;
    assert_eq!((status, grant, delivered), (200, granted.clone(), approved));
    assert!(!names.iter().any(|n| n == "isPersonForOwnSetting"), "a second reading would find the signature spent");
    for typed in ["no", "yes, go on", "I pick yes", "YES"] {
        let (status, grant, delivered, ..) = run(&signed, typed, yes.clone(), true).await;
        assert_eq!((status, grant, delivered), (200, None, Some(json!(typed))), "{typed}");
    }

    // What stands for the person elsewhere (no key, protection switched off) approves no command: an answer, and it says so.
    let (status, grant, delivered, ..) = run(&["isPersonForOwnSetting", "isPersonByInterface"], "yes", yes.clone(), true).await;
    assert_eq!((status, grant, delivered), (200, None, unsigned.clone()));
    // An agent, or a request with no interface mark.
    for who in [&[][..], &["personCanSign"], &["personCanSign", "isPersonForOwnSetting"]] {
        let (status, grant, delivered, ..) = run(who, "yes", yes.clone(), true).await;
        assert_eq!((status, grant, delivered), (200, None, unsigned.clone()), "{who:?}");
    }
    // Where a signature can be given the app is told to sign: nothing is delivered yet.
    for who in [&["personCanSign", "isPersonByInterface"][..], &["personCanSign", "isPersonByInterface", "isPersonForOwnSetting"]] {
        let (status, grant, delivered, ..) = run(who, "yes", yes.clone(), true).await;
        assert_eq!((status, grant, delivered), (403, None, None), "{who:?}");
    }
    // A device that cannot sign names no command: its answer arrives, whoever else can sign.
    let (status, grant, delivered, ..) = run(&["personCanSign", "isPersonByInterface", "isPersonForOwnSetting"], "yes", yes.clone(), false).await;
    assert_eq!((status, grant, delivered), (200, None, unsigned));

    // One signature covers both things an option does.
    let mut both = yes;
    both["enable_job_ids"] = json!(["j"]);
    let (status, grant, delivered, switched, names) = run(&signed, "yes", both.clone(), true).await;
    assert_eq!((status, grant, switched), (200, granted, true));
    assert_eq!(names.iter().filter(|n| *n == "isSignedByPerson" || *n == "isPersonForOwnSetting").count(), 1);
    assert!(delivered.and_then(|d| d.as_str().map(str::to_string)).is_some_and(|d| d.contains("Nightly") && d.ends_with("entro un'ora."))); // allow-italian: line shown in the chat
    // An `ssh` whose host nobody can name any more.
    both["enable_job_ids"] = Value::Null;
    let (status, _, delivered, ..) = run(&["isSignedByPerson", "!grantCommand"], "yes", both.clone(), true).await;
    assert_eq!(status, 200);
    assert!(delivered.and_then(|d| d.as_str().map(str::to_string)).is_some_and(|d| d.starts_with("yes\nComando non approvato: non si legge dove arriva"))); // allow-italian: line shown in the chat
    both["enable_job_ids"] = json!(["j"]);
    // The jobs keep their own rule (SCHED-16).
    let (status, grant, _, switched, _) = run(&["isPersonForOwnSetting", "isPersonByInterface"], "yes", both, true).await;
    assert_eq!((status, grant, switched), (200, None, true));
}

/// @covers AGENT-PERMIT-01
#[tokio::test]
async fn a_refused_command_runs_with_the_persons_yes_and_else_says_how_to_ask() {
    let run = |permit: Value| async move {
        let fake = Scripted::new(&json!({ "fixedRefusal": ["No."], "commandPermit": [permit], "sessionPolicy": [{ "reviewing": true }] }));
        let answer = post(&fake, "/api/sessions/a/permission", json!({ "toolName": "Bash", "toolUseId": "t", "input": { "command": "x" } })).await;
        (answer.body, fake.names())
    };
    let (body, calls) = run(json!(true)).await;
    assert_eq!(body, json!({ "decision": "allow" }));
    assert!(!calls.iter().any(|n| n == "beginPermission"), "nobody is asked twice");
    assert_eq!(run(json!(false)).await.0, json!({ "cancelled": true, "reason": "permission for Bash refused by a fixed rule: No. Ask." }));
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

/// @covers OPENQ-12
// OPENQ-12
#[tokio::test]
async fn a_question_with_no_person_class_is_refused_and_opens_no_wait() {
    for classes in [vec![Value::Null], vec![json!("technical")], vec![json!("money"), json!("system")]] {
        let fake = Scripted::new(&json!({}));
        let questions: Vec<Value> = classes.into_iter().map(|class| json!({ "question": "Spend 40?", "class": class })).collect();
        let answer = post(&fake, "/api/sessions/a/ask-user", json!({ "questions": questions, "legMs": 100 })).await;
        assert_eq!((answer.status, answer.body["cancelled"].as_bool()), (200, Some(true)));
        assert!(answer.body["reason"].as_str().is_some_and(|r| r.starts_with("question refused: declare its `class`")));
        assert!(!fake.names().iter().any(|n| n == "beginAsk" || n == "waitForAnswer" || n == "routeAskToTaskThread"));
    }
}

/// @covers OUTBOUND-06
#[tokio::test]
async fn a_late_click_on_an_expired_google_confirmation_never_reaches_the_provider() {
    let call = json!({ "name": "mcp__topics__google_call", "status": "waiting_for_input", "askerGone": true });
    let fake = Scripted::new(&json!({
        "recentActiveRows": [[{ "id": "r1" }]], "rowCarryingTool": ["r1"], "askStillPolled": [false],
        "answerMailFromChat": ["none"], "storedToolCall": [call],
    }));
    let body = json!({ "sessionKey": "topic:a", "toolCallId": "g1", "response": { "kind": "questions", "answers": { "q": "Annulla" } } });
    let request = RequestInfo { method: "POST".into(), target: "/api/chat/tool-response".into(), ..Default::default() };
    let answer = tool_response::tool_response(std::sync::Arc::new(fake.clone()), &request, &body).await;
    assert_eq!((answer.status, answer.body["code"].as_str()), (409, Some("confirm_expired")));
    let calls = fake.names();
    assert!(calls.iter().any(|n| n == "updateToolCallFields"));
    assert!(!calls.iter().any(|n| n == "resumeWithToolResponse" || n == "resolveProvider"));
}

/// An answer given in the chat closes the card's question, even on a later leg than the one that opened it.
///
/// @covers OPENQ-12
#[tokio::test]
async fn superseded_question_answered_in_the_chat_is_closed_by_any_leg() {
    let fake = Scripted::new(&json!({ "routeAskToTaskThread": [{ "askId": "q1", "created": false }], "waitForAnswer": [{ "Which?": "Blue" }] }));
    let answer = post(&fake, "/api/sessions/a/ask-user", json!({ "questions": [{ "question": "Which?", "class": "visual" }], "legMs": 100 })).await;
    assert_eq!(answer.status, 200, "{:?}", answer.body);
    assert!(fake.names().iter().any(|n| n == "clearRoutedAsk"));
}
