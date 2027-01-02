use serde_json::{json, Value};

use super::fake::{FakePort, FakeRoute, FakeSeam};
use super::*;
use crate::ports::{IntakePort, ProviderInfo};

fn topic() -> Value {
    json!({ "id": "t1", "sessionKey": "topic:t1", "provider": "topics" })
}

fn world(extra: Value) -> Value {
    let mut world = json!({ "topic": topic(), "providers": { "topics": { "name": "topics", "streaming": true } }, "provider": { "name": "topics", "streaming": true } });
    if let (Some(into), Some(from)) = (world.as_object_mut(), extra.as_object()) {
        into.extend(from.clone());
    }
    world
}

fn request(body: Value) -> ChatRequest {
    ChatRequest { body: Some(body), ..ChatRequest::default() }
}

fn say(text: &str) -> Value {
    json!({ "sessionKey": "topic:t1", "messages": [{ "role": "user", "content": text }] })
}

fn run(extra: Value, body: Value) -> (Outcome, FakePort) {
    let port = FakePort::new(world(extra));
    let outcome = intake(&port, &IntakeState::default(), request(body));
    (outcome, port)
}

fn answered(outcome: Outcome) -> (u16, Value) {
    match outcome {
        Outcome::Answer(Answer::Json { status, body }) | Outcome::Queued { answer: Answer::Json { status, body }, .. } => (status, body),
        other => panic!("not a JSON answer: {other:?}"),
    }
}

fn names(port: &FakePort) -> Vec<String> {
    port.recorded().iter().map(|e| e[0].as_str().unwrap_or("").to_string()).collect()
}

/// The CLI opened a turn by itself, and before its stream was there to see a restart's pick-up
/// of the same turn came in: two streams on one row.
/// @covers TIMEDOUT-03
#[test]
fn a_woken_turn_holds_its_chat_until_it_is_there_to_see() {
    let provider = json!({ "name": "claude-code", "streaming": true, "canReattach": true });
    let port = FakePort::new(world(json!({ "providers": { "claude-code": provider }, "provider": provider })));
    let state = IntakeState::default();
    let of_mode = |mode: &str| request(json!({ "sessionKey": "topic:t1", "messages": [], "mode": mode, "provider": "claude-code" }));
    let woken = intake(&port, &state, of_mode("woken"));
    assert!(state.room.is_opening("topic:t1"), "{woken:?}");
    let (status, answer) = answered(intake(&port, &state, of_mode("reattach")));
    assert_eq!((status, answer["code"].as_str()), (409, Some("stream_in_flight")));
    drop(woken);
    assert!(!state.room.is_opening("topic:t1"), "the chat stays taken");
}

/// The other way round: the wake came in while a restart's pick-up was opening, and went on all
/// the same.
/// @covers TIMEDOUT-03
#[test]
fn a_wake_does_not_open_a_second_stream_beside_a_pick_up_that_is_opening() {
    let provider = json!({ "name": "claude-code", "streaming": true, "canReattach": true });
    let port = FakePort::new(world(json!({ "providers": { "claude-code": provider }, "provider": provider })));
    let state = IntakeState::default();
    let of_mode = |mode: &str| request(json!({ "sessionKey": "topic:t1", "messages": [], "mode": mode, "provider": "claude-code" }));
    let picked_up = intake(&port, &state, of_mode("reattach"));
    assert!(state.room.is_opening("topic:t1"), "{picked_up:?}");
    let (status, answer) = answered(intake(&port, &state, of_mode("woken")));
    assert_eq!((status, answer["code"].as_str()), (409, Some("stream_in_flight")));
    assert!(state.room.is_opening("topic:t1"), "the refused wake freed a chat it did not hold");
    drop(picked_up);
    let woken = intake(&port, &state, of_mode("woken"));
    assert!(matches!(woken, Outcome::Proceed(_)), "the chat is free again: {woken:?}");
}

#[test]
fn holds_leave_no_row() {
    for (extra, code) in [
        (json!({ "quiet": true }), "quiet"),
        (json!({ "saving": { "held": true, "until": 1 } }), "saving_phase"),
        (json!({ "saving": { "released": true } }), "saving_phase_lifted"),
    ] {
        let mut body = say("hello");
        body["origin"] = "composer".into();
        let (outcome, port) = run(extra, body);
        let (status, answer) = answered(outcome);
        assert_eq!((status, answer["code"].as_str()), (202, Some(code)));
        assert!(!names(&port).contains(&"append".to_string()));
    }
}

#[test]
fn a_paused_project_keeps_the_body_to_send_again() {
    let extra = json!({ "origin": { "kind": "automation", "source": "cron" }, "projectId": "p", "projectPaused": true, "agentAuth": true });
    let (_, port) = run(extra, say("hello"));
    let held = port.recorded().into_iter().find(|e| e[0] == "hold").map(|e| e[1].clone()).unwrap_or_default();
    let replay: Value = serde_json::from_str(held["payload"].as_str().unwrap_or("")).unwrap_or_default();
    // A sender with no key gets one before the copy is written: sent twice after a kill, it is one row.
    let own = replay["clientMessageId"].as_str().unwrap_or_default();
    assert!(own.starts_with("held-"), "{own}");
    assert_eq!(held["key"], format!("chat:topic:t1:{own}"));
    assert_eq!((&replay["fromAgent"], &replay["originSource"]), (&json!(true), &json!("cron")));
}

/// A goal nudge is asked again before it is sent: nothing to show meanwhile.
#[test]
fn a_nudge_the_pause_holds_leaves_no_row() {
    let extra = json!({ "origin": { "kind": "automation", "source": "goal-nudge" }, "projectId": "p", "projectPaused": true });
    let mut body = say("go on");
    body["goalNudge"] = 1.into();
    // Only the server's own request may say it is a nudge.
    let port = FakePort::new(world(extra));
    let outcome = intake(&port, &IntakeState::default(), ChatRequest { server_built: true, ..request(body) });
    assert_eq!(answered(outcome).1["code"], "project_paused");
    assert!(!names(&port).contains(&"append".to_string()));
}

/// @covers TURN-CEILING-01
#[test]
fn a_held_message_the_disk_did_not_take_is_not_answered_as_held() {
    let paused = json!({ "origin": { "kind": "automation", "source": "cron" }, "projectId": "p", "projectPaused": true, "diskFull": true });
    let mut wake = say("a child ended");
    wake["subagentResults"] = json!([{}]);
    for (extra, request) in [(paused, request(say("hello"))), (json!({ "machineFull": true, "diskFull": true }), ChatRequest { server_built: true, ..request(wake) })] {
        let port = FakePort::new(world(extra));
        let (status, answer) = answered(intake(&port, &IntakeState::default(), request));
        assert_eq!((status, answer["code"].as_str()), (503, Some("waiting_not_saved")));
    }
}

#[test]
fn a_sub_agents_chat_refuses_other_agents() {
    let extra = json!({ "agentAuth": true, "subagent": { "id": "a1", "runtime": "topics" } });
    let (status, body) = answered(run(extra, say("x")).0);
    assert_eq!((status, body["code"].as_str()), (409, Some("subagent_chat")));
}

/// @covers TOPIC-DONE-01
#[test]
fn a_person_writing_into_a_chat_the_sweep_closed_reopens_it() {
    let closed = json!({ "topic": { "id": "t1", "sessionKey": "topic:t1", "provider": "topics", "archived": true }, "autoArchived": true });
    assert!(names(&run(closed.clone(), say("one more thing")).1).contains(&"reopen".to_string()));
    let mut by_agent = say("a report");
    by_agent["fromAgent"] = true.into();
    assert!(!names(&run(closed, by_agent).1).contains(&"reopen".to_string()), "nobody else brings it back");
}

#[test]
fn owed_answers_go_first_and_return_when_the_turn_does_not_start() {
    let owed = json!({ "relay": true, "owed": { "answers": [{ "content": "yes" }] } });
    let (outcome, port) = run(owed.clone(), say("then deploy"));
    let Outcome::Proceed(scope) = outcome else { panic!("should proceed") };
    assert_eq!(scope.turn_user_content, "yes\n\nthen deploy");
    assert_eq!(scope.carried.len(), 1);
    assert!(!names(&port).contains(&"notCarried".to_string()));
    // The insert of the person's row fails: the answers are owed again.
    let mut failing = owed;
    failing["appendError"] = "disk".into();
    let (_, port) = run(failing, say("then deploy"));
    assert!(names(&port).contains(&"notCarried".to_string()));
}

/// @covers SUBAGENT-45
#[test]
fn results_kept_back_go_before_the_words_of_any_turn_but_the_one_that_brings_results() {
    let kept = json!({ "heldResults": { "id": 7, "text": "<subagent-result>" } });
    let taken = |mut body: Value, server_built: bool| {
        if server_built {
            body["fromAgent"] = Value::Null;
        }
        let port = FakePort::new(world(kept.clone()));
        let outcome = intake(&port, &IntakeState::default(), ChatRequest { server_built, ..request(body) });
        let Outcome::Proceed(scope) = outcome else { panic!("should proceed") };
        (scope.turn_user_content.clone(), scope.held_results.is_some(), scope.last_user_msg["content"].clone())
    };
    assert_eq!(taken(say("go on"), false), (json!("<subagent-result>\n\ngo on"), true, json!("go on")), "the model reads both, the chat keeps the words");
    let mut exit = say("a command ended");
    exit["processExit"] = json!({ "processId": "x" });
    assert!(taken(exit, true).1, "a wake for another reason takes them too");
    let mut results = say("a child ended");
    results["subagentResults"] = json!([{}]);
    assert!(!taken(results, true).1);
    assert!(!taken(say("/compact"), false).1, "a command goes alone");

    // The turn does not start: they are owed again.
    let mut failing = kept.clone();
    failing["appendError"] = "disk".into();
    let (_, port) = run(failing, say("go on"));
    assert!(names(&port).contains(&"resultsLost".to_string()));
}

#[test]
fn what_a_mention_cites_is_told_to_the_model_and_not_stored() {
    let text = "ask [@cleanup](/tab/chat/c1)";
    let (outcome, _) = run(json!({}), say(text));
    let Outcome::Proceed(scope) = outcome else { panic!("should proceed") };
    let told = scope.turn_user_content.as_str().unwrap_or_default();
    assert!(told.starts_with(text) && told.contains("(topic_id: c1): read it with read_chat_messages"), "{told}");
    assert_eq!(scope.last_user_msg["content"], text);
}

#[test]
fn a_steered_message_carries_what_it_cites_to_the_running_turn() {
    let mut body = say("ask [@cleanup](/tab/chat/c1)");
    body["steer"] = true.into();
    let (_, port) = run(json!({ "streaming": { "messageId": "m1" }, "steerId": "s1" }), body);
    let meta = port.recorded().into_iter().find(|e| e[0] == "steerMeta").map(|e| e[1].clone()).unwrap_or_default();
    let prompt = meta["prompt"].as_str().unwrap_or_default();
    assert!(prompt.contains("(topic_id: c1): read it with read_chat_messages"), "{meta}");
}

/// What the store was asked to keep; `full` refuses every write.
#[derive(Debug, Default)]
struct Disk {
    kept: std::sync::Mutex<Vec<String>>,
    full: bool,
}

impl WaitingStore for Disk {
    fn save(&self, _session_key: &str, waiting: &Waiting) -> Result<(), String> {
        if self.full {
            return Err("disk full".into());
        }
        self.kept.lock().unwrap_or_else(|p| p.into_inner()).push(waiting.text.clone());
        Ok(())
    }

    fn delete(&self, _session_key: &str, _key: &str) {
        self.kept.lock().unwrap_or_else(|p| p.into_inner()).clear();
    }
}

/// A server killed before the turn reads it sends it at the next start.
/// @covers CHAT-QUEUE-10
#[test]
fn a_steered_message_is_on_disk_until_the_turn_reads_it() {
    let mut body = say("turn left");
    body["steer"] = true.into();
    let port = FakePort::new(world(json!({ "streaming": { "messageId": "m1" }, "steerId": "s1" })));
    let disk = std::sync::Arc::new(Disk::default());
    let mut state = IntakeState::default();
    state.room = WaitingRoom::stored(disk.clone());
    assert_eq!(answered(intake(&port, &state, request(body))).0, 202);
    // Never taken off the disk before the turn reads it.
    assert_eq!(disk.kept.lock().unwrap().last().map(String::as_str), Some("turn left"));
}

/// @covers CHAT-QUEUE-10
#[test]
fn a_line_the_disk_refuses_is_not_answered_with_202() {
    for (field, extra) in [("steer", json!({ "streaming": { "messageId": "m1" }, "steerId": "s1" })), ("deliverWhenIdle", json!({ "streaming": { "messageId": "m1" } }))] {
        let mut body = say("turn left");
        body[field] = true.into();
        let port = FakePort::new(world(extra));
        let mut state = IntakeState::default();
        state.room = WaitingRoom::stored(std::sync::Arc::new(Disk { full: true, ..Disk::default() }));
        let (status, answer) = answered(intake(&port, &state, request(body)));
        assert_eq!((status, answer["code"].as_str()), (503, Some("waiting_not_saved")), "{field}");
    }
}

#[test]
fn an_answer_already_carried_is_refused() {
    let mut body = say("yes");
    body["questionAnswer"] = json!({ "toolCallId": "c1" });
    let (status, answer) = answered(run(json!({ "relay": true }), body).0);
    assert_eq!((status, answer["code"].as_str()), (409, Some("answer_not_owed")));
}

/// @covers CHAT-QUEUE-09
#[test]
fn an_idle_delivery_is_queued() {
    let mut body = say("later");
    body["deliverWhenIdle"] = true.into();
    let (outcome, _) = run(json!({ "streaming": { "messageId": "m" }, "lastUserText": "later" }), body);
    let Outcome::Queued { item, answer } = outcome else { panic!("should queue") };
    assert_eq!(item.id, "idle-uuid");
    assert_eq!(answer, Answer::json(202, json!({ "queued": true, "steerId": "idle-uuid", "code": "queued_until_idle" })));
}

#[test]
fn the_row_of_a_waiting_message_keeps_that_a_person_dispatched_it() {
    let port = FakePort::new(world(json!({ "recordMarks": true })));
    let state = IntakeState::default();
    let sender = json!({ "byPerson": true });
    state.room.join("topic:t1", Waiting { id: "w1".into(), key: "k1".into(), text: "from the card".into(), sender, ..Waiting::default() }).unwrap();
    assert!(matches!(intake(&port, &state, request(say("go"))), Outcome::Proceed(_)));
    let marks: Vec<Value> = port.recorded().into_iter().filter(|e| e[0] == "marks").map(|e| e[1]["byPerson"].clone()).collect();
    assert_eq!(marks.first(), Some(&json!(true)), "{marks:?}");
}

#[test]
fn a_resend_of_a_pending_steer_gets_the_same_answer() {
    let port = FakePort::new(world(json!({ "streaming": { "messageId": "m" }, "steerId": "s1", "steerStates": { "topic:t1 s1": { "state": "pending" } } })));
    let state = IntakeState::default();
    let mut body = say("more");
    body["steer"] = true.into();
    body["clientMessageId"] = "k".into();
    assert_eq!(answered(intake(&port, &state, request(body.clone()))).1["steerId"], "s1");
    assert_eq!(answered(intake(&port, &state, request(body))).1["duplicate"], true);
}

#[test]
fn the_first_turn_pins_the_provider_and_a_checkpoint_is_marked() {
    let mut t = topic();
    t["provider"] = Value::Null;
    t["projectPath"] = "/p".into();
    let port = FakePort::new(world(json!({ "topic": t, "checkpoints": true })));
    let Outcome::Proceed(mut scope) = intake(&port, &IntakeState::default(), request(say("  fix\n\n the  bug  "))) else { panic!("should proceed") };
    assert_eq!(scope.turn_checkpoint_mark, Some(("/p".into(), "fix the bug".into())));
    assert!(resolve_turn_provider(&port, &mut scope).is_none());
    assert!(names(&port).contains(&"saveTopic".to_string()));
}

fn turn(provider: &str) -> TurnScope {
    TurnScope {
        session_key: "topic:t1".into(),
        matched_topic: Some(topic()),
        topic_provider: ProviderInfo { name: provider.into(), ..ProviderInfo::default() },
        ..TurnScope::default()
    }
}

/// @covers NATIVE-MEM-02
#[tokio::test]
async fn the_send_options_and_the_nudge() {
    let port = FakePort::new(world(json!({ "ceiling": { "action": "nudge" }, "recall": "note", "claudeSessionId": "c" })));
    let mut scope = turn("topics");
    scope.override_model = Some("m".into());
    scope.carried = vec![("r".into(), "a".into())];
    let envelope = json!({ "userMessage": { "content": "hi" } });
    let plan = prepare_send(&port, &scope, &envelope, "p", Some("turn")).await;
    // The recall is appended to the person's words, replacing the nudge, as Bun does.
    assert_eq!(plan.user_content, "hi\n\n<memory-recall>\nnote\n</memory-recall>");
    assert_eq!(plan.options, json!({ "rowId": "p", "turnId": "turn", "model": "m", "messageRows": 2 }));
    assert_eq!((plan.mode, plan.rekey_from.as_deref(), plan.marked_inline), (SendMode::Send, Some("c#0"), true));
}

#[tokio::test]
async fn how_a_drive_settles() {
    let port = FakePort::new(world(json!({})));
    let plan = prepare_send(&port, &turn("claude"), &json!({ "userMessage": { "content": "x" } }), "p", None).await;
    let mut seam = FakeSeam::default();
    drive_outcome(&port, &mut seam, &turn("claude"), &plan, "p", DriveEnd::Done { run_id: None, not_sent: true }).await;
    assert_eq!(seam.calls, ["undo"]);
    let mut woken = turn("claude");
    woken.is_woken = true;
    let mut seam = FakeSeam::default();
    drive_outcome(&port, &mut seam, &woken, &plan, "p", DriveEnd::Failed("WOKEN_TURN_GONE".into())).await;
    assert_eq!(seam.calls, ["undo", "[DONE]", "close"]);
    assert!(seam.finalized);
    let mut seam = FakeSeam::default();
    drive_outcome(&port, &mut seam, &turn("claude"), &plan, "p", DriveEnd::Failed("boom".into())).await;
    assert_eq!(seam.calls.len(), 6);
    assert_eq!(seam.calls[1], "fail p");
    assert!(seam.calls[2].contains("failed: boom"));
}

#[tokio::test]
async fn a_streaming_fallback_opens_the_row_and_hands_the_body_over() {
    let port = FakePort::new(world(json!({ "http": { "status": 200, "contentType": "text/event-stream" } })));
    let mut scope = turn("x");
    scope.topic_provider.has_stream_http = true;
    run_http_fallback(&port, &scope, &json!([])).await.unwrap_or_else(|_| panic!("fallback"));
    let seen = names(&port);
    for step in ["startStream", "broadcast", "register", "consume"] {
        assert!(seen.contains(&step.to_string()), "{step}");
    }
    let tools = GatewayTools { port: &port, session_key: "topic:t1", topic_id: Some("t1".into()), partial_id: "partial-1" };
    tools.tool_start("c", "Read", None, 3);
    tools.tool_update("c", "half");
    tools.tool_result("c", "done");
    gateway_done(&port, &scope, "partial-1", "text");
    assert!(names(&port).contains(&"unread".to_string()));
}

fn item() -> SteerItem {
    SteerItem { id: "s1".into(), text: "more".into(), meta: SteerMeta { dispatched: true, ..SteerMeta::default() } }
}

#[tokio::test(start_paused = true)]
async fn a_returned_steer_is_sent_again_and_gives_up_after_five_refusals() {
    let port = FakePort::new(world(json!({})));
    let route = FakeRoute::default();
    if let Ok(mut answers) = route.answers.lock() {
        answers.extend((0..5).map(|_| Ok(Answer::json(400, json!({ "code": "bad_request" })))));
    }
    let state = IntakeState::default();
    assert_eq!(replay_returned_steer(&port, &state, &route, "topic:t1", &item()).await, ReplayOutcome::GaveUp);
    // Said on its status, and the copy stays for the chat's next turn.
    assert!(state.room.get("topic:t1", "s1").is_some());
    let asked = route.asked.lock().map(|a| a.clone()).unwrap_or_default();
    assert_eq!(asked.len(), 5);
    assert_eq!((&asked[0]["clientMessageId"], &asked[0]["dispatched"]), (&json!("s1"), &json!(true)));
    let route = FakeRoute::default();
    if let Ok(mut answers) = route.answers.lock() {
        answers.push(Ok(Answer::json(409, json!({ "code": "stream_in_flight" }))));
        answers.push(Ok(Answer::Sse { body: String::new() }));
    }
    assert_eq!(replay_returned_steer(&port, &state, &route, "topic:t1", &item()).await, ReplayOutcome::Sent);
}

/// An engine that is away for longer than a minute says nothing about the message.
/// @covers CHAT-QUEUE-10
#[tokio::test(start_paused = true)]
async fn a_returned_steer_outlives_an_engine_that_is_away_for_minutes() {
    let port = FakePort::new(world(json!({})));
    let route = FakeRoute::default();
    if let Ok(mut answers) = route.answers.lock() {
        answers.extend((0..12).map(|_| Ok(Answer::json(503, json!({ "code": "provider_unavailable" })))));
        answers.push(Ok(Answer::Sse { body: String::new() }));
    }
    let started = tokio::time::Instant::now();
    let state = IntakeState::default();
    assert_eq!(replay_returned_steer(&port, &state, &route, "topic:t1", &item()).await, ReplayOutcome::Sent);
    assert!(started.elapsed() > std::time::Duration::from_secs(60), "{:?}", started.elapsed());
}

/// @covers TURN-CEILING-01
#[tokio::test]
async fn a_held_turn_is_over_when_the_route_answers_not_while_the_chat_is_busy() {
    let route = FakeRoute::default();
    let cases = [
        (Ok(Answer::json(409, json!({ "code": "stream_in_flight" }))), HeldSend::Busy),
        (Ok(Answer::json(409, json!({ "code": "duplicate_message" }))), HeldSend::Done),
        (Ok(Answer::json(202, json!({}))), HeldSend::Done),
        (Ok(Answer::json(202, json!({ "code": "project_paused" }))), HeldSend::Paused),
        (Ok(Answer::Sse { body: String::new() }), HeldSend::Done),
        (Ok(Answer::json(403, json!({}))), HeldSend::Done),
        (Ok(Answer::json(409, json!({ "code": "topics_routing_incompatible", "error": "no engine" }))), HeldSend::Failed("HTTP 409 no engine".into())),
        (Ok(Answer::json(503, json!({ "code": "provider_unavailable", "error": "no engine" }))), HeldSend::Failed("HTTP 503 no engine".into())),
        (Ok(Answer::Thrown("closing".into())), HeldSend::Failed("closing".into())),
        (Err("closing".into()), HeldSend::Failed("closing".into())),
    ];
    for (answer, over) in cases {
        if let Ok(mut answers) = route.answers.lock() {
            answers.push(answer);
        }
        assert_eq!(resend_held_chat(&route, "topic:t1", "{\"sessionKey\":\"topic:t1\"}", None).await, over);
    }
}

#[test]
fn a_taken_steer_writes_its_row_and_the_hold_writes_its_panel() {
    let port = FakePort::new(world(json!({})));
    steered_taken(&port, &IntakeState::default(), "topic:t1", &item());
    assert!(names(&port).contains(&"steerRow".to_string()));
    assert!(store_user_row(&port, "topic:t1", "x", Some("k"), None).is_some());
    assert!(paint_panel(&port, "topic:t1", &json!({ "id": "c" })).is_some());
    settle_panel(&port, "topic:t1", &json!({ "rowId": "r", "toolCallId": "c", "question": "q" }), "yes");
    assert!(names(&port).contains(&"toolFields".to_string()));
    assert_eq!(port.is_streaming("topic:t1"), None);
}

#[test]
fn a_crashed_turn_is_closed_and_answers_502() {
    let port = FakePort::new(world(json!({})));
    let answer = close_crashed_turn(&port, &turn("x"), Some("p"), "boom");
    assert_eq!(answer, Answer::json(502, json!({ "error": "Gateway WS error: boom" })));
    for step in ["endStream", "crashed", "turnEnded"] {
        assert!(names(&port).contains(&step.to_string()), "{step}");
    }
}

#[tokio::test]
async fn owed_answers_come_back_when_the_provider_or_the_fallback_fails() {
    let extra = json!({ "relay": true, "owed": { "answers": [{ "content": "yes" }] }, "providers": {}, "topic": null, "provider": { "name": "x" }, "completeError": "down" });
    for woken_refusal in [true, false] {
        let port = FakePort::new(world(extra.clone()));
        let Outcome::Proceed(mut scope) = intake(&port, &IntakeState::default(), request(say("go"))) else { panic!("should proceed") };
        if woken_refusal {
            scope.is_woken = true;
            assert!(resolve_turn_provider(&port, &mut scope).is_some());
        } else {
            assert!(run_http_fallback(&port, &scope, &json!([])).await.is_err());
        }
        assert!(names(&port).contains(&"notCarried".to_string()));
    }
}

#[test]
fn over_the_machine_ceiling_a_turn_nobody_typed_waits_and_a_persons_message_starts() {
    let full = json!({ "machineFull": true });
    assert!(matches!(run(full.clone(), say("typed")).0, Outcome::Proceed(_)));

    let mut wake = say("a child ended");
    wake["subagentResults"] = json!([{}]);
    let port = FakePort::new(world(full.clone()));
    let outcome = intake(&port, &IntakeState::default(), ChatRequest { server_built: true, ..request(wake.clone()) });
    let (status, body) = answered(outcome);
    assert_eq!((status, body["code"].as_str()), (202, Some("machine_busy")));
    let parked = port.recorded().into_iter().find(|e| e[0] == "park").map(|e| e[1].clone()).unwrap_or_default();
    let replay: Value = serde_json::from_str(parked["payload"].as_str().unwrap_or("")).unwrap_or_default();
    assert_eq!((replay["origin"].as_str(), replay["clientMessageId"].as_str()), (Some("automation"), Some("held-uuid")));
    assert!(!names(&port).contains(&"append".to_string()));

    // A request the server built waits in place, its sender keeps the copy.
    let mut internal = full.clone();
    internal["internal"] = true.into();
    let port = FakePort::new(world(internal));
    let outcome = intake(&port, &IntakeState::default(), ChatRequest { server_built: true, ..request(wake) });
    assert!(matches!(outcome, Outcome::WaitPlace { session_key, .. } if session_key == "topic:t1"));
}

#[test]
fn a_message_the_ceiling_held_is_said_taken_once_its_own_turn_carries_it() {
    let state = IntakeState::default();
    let mut round = say("is the job stuck?");
    round["clientMessageId"] = "channels-turn-1".into();
    round["dispatched"] = true.into();
    round["turnKind"] = "auto".into();
    let (status, held) = answered(intake(&FakePort::new(world(json!({ "machineFull": true }))), &state, request(round.clone())));
    assert_eq!((status, held["code"].as_str()), (202, Some("machine_busy")));

    let port = FakePort::new(world(json!({})));
    let again = ChatRequest { server_built: true, from_waiting: true, ..request(round) };
    let Outcome::Proceed(scope) = intake(&port, &state, again) else { panic!("should proceed") };
    let taken: Vec<Value> = port.recorded().into_iter().filter(|e| e[0] == "waitingTaken").map(|e| e[1].clone()).collect();
    assert_eq!(taken, [json!([held["steerId"], scope.lead_row])]);
}

#[test]
fn a_dispatched_turn_waits_only_when_no_person_wrote_it() {
    let full = json!({ "machineFull": true, "streaming": { "messageId": "m" } });
    let mut channel = say("cron round");
    channel["dispatched"] = true.into();
    channel["turnKind"] = "auto".into();
    channel["steer"] = true.into();
    let (status, body) = answered(run(full.clone(), channel).0);
    assert_eq!((status, body["code"].as_str()), (409, Some("machine_busy")));

    // The dispatcher's own turns are gated by the dispatcher.
    let mut card = say("work the card");
    card["dispatched"] = true.into();
    assert!(matches!(run(json!({ "machineFull": true }), card).0, Outcome::Proceed(_)));
}

/// The line's table: what a restarted server reads back.
#[derive(Debug, Default)]
struct Shelf(std::sync::Mutex<Vec<(String, Waiting)>>);

impl Shelf {
    fn all(&self) -> Vec<(String, Waiting)> {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }
}

impl WaitingStore for Shelf {
    fn save(&self, session_key: &str, waiting: &Waiting) -> Result<(), String> {
        let mut rows = self.0.lock().unwrap_or_else(|p| p.into_inner());
        // As the table: who holds a message is not written.
        let waiting = &Waiting { taken: false, ..waiting.clone() };
        match rows.iter_mut().find(|r| r.0 == session_key && r.1.key == waiting.key) {
            Some(row) => row.1 = waiting.clone(),
            None => rows.push((session_key.to_string(), waiting.clone())),
        }
        Ok(())
    }

    fn delete(&self, session_key: &str, key: &str) {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).retain(|r| !(r.0 == session_key && r.1.key == key));
    }
}

fn shelved(shelf: &std::sync::Arc<Shelf>) -> IntakeState {
    let mut state = IntakeState::default();
    state.room = WaitingRoom::stored(shelf.clone());
    state
}

const HELD: &str = "review every slide from 41";
const ASKED: &str = "I sent a request and cannot find it";

/// An agent writes to a chat of a paused project; what the pause keeps to send again.
fn agent_writes_while_paused(state: &IntakeState) -> (FakePort, String) {
    let extra = json!({ "origin": { "kind": "automation", "source": "agent-chat" }, "projectId": "p", "projectPaused": true, "agentAuth": true });
    let port = FakePort::new(world(extra));
    let (status, answer) = answered(intake(&port, state, request(say(HELD))));
    assert_eq!((status, answer["code"].as_str()), (202, Some("project_paused")));
    let payload = port.recorded().iter().find(|e| e[0] == "hold").and_then(|e| e[1]["payload"].as_str().map(str::to_string)).unwrap_or_default();
    (port, payload)
}

fn resend(payload: &str) -> ChatRequest {
    ChatRequest { server_built: true, from_waiting: true, ..request(serde_json::from_str(payload).unwrap_or_default()) }
}

fn appended(port: &FakePort) -> Vec<Value> {
    port.recorded().iter().filter(|e| e[0] == "append").map(|e| e[1]["content"].clone()).collect()
}

/// @covers CHAT-QUEUE-10
#[test]
fn a_persons_turn_carries_what_the_pause_holds_once() {
    let shelf = std::sync::Arc::new(Shelf::default());
    let state = shelved(&shelf);
    let (mut port, payload) = agent_writes_while_paused(&state);
    // Shown in the chat at once, with the reason.
    assert_eq!(appended(&port), [json!(HELD)]);
    let frame = port.recorded().into_iter().find(|e| e[0] == "broadcast" && e[1]["type"] == "message:new").map(|e| e[1].clone()).unwrap_or_default();
    assert_eq!(frame["blocks"], json!([{ "kind": "held", "reason": "project-paused" }]));

    port.world = world(json!({ "projectId": "p", "projectPaused": true }));
    let Outcome::Proceed(scope) = intake(&port, &state, request(say(ASKED))) else { panic!("should proceed") };
    let read = scope.turn_user_content.as_str().unwrap_or_default();
    assert_eq!(read, format!("{HELD}\n\n{ASKED}"));
    assert_eq!(appended(&port), [json!(HELD), json!(ASKED)]);
    scope.batch.as_ref().expect("the held message travels with the turn").confirm();
    drop(scope);
    assert!(shelf.all().is_empty());

    // The project goes on: the copy the pause kept starts no second turn.
    let key = serde_json::from_str::<Value>(&payload).unwrap_or_default()["clientMessageId"].as_str().unwrap_or_default().to_string();
    port.world = world(json!({ "storedKeys": { key: "row-1" } }));
    let (status, answer) = answered(intake(&port, &state, resend(&payload)));
    assert_eq!((status, answer["code"].as_str()), (409, Some("duplicate_message")));
    let Outcome::Proceed(next) = intake(&port, &state, request(say("and now?"))) else { panic!("should proceed") };
    assert_eq!(next.turn_user_content, "and now?");
}

/// @covers CHAT-QUEUE-10
#[test]
fn a_held_message_survives_a_restart() {
    let shelf = std::sync::Arc::new(Shelf::default());
    agent_writes_while_paused(&shelved(&shelf));
    let restarted = shelved(&shelf);
    let sends = restore_line(&restarted, shelf.all());
    // Sent by itself it is still an agent's, so the pause holds it again.
    assert_eq!(sends.iter().map(|s| s.1.meta.replay["origin"].clone()).collect::<Vec<_>>(), [json!("automation")]);
    let port = FakePort::new(world(json!({ "projectId": "p", "projectPaused": true })));
    let Outcome::Proceed(scope) = intake(&port, &restarted, request(say(ASKED))) else { panic!("should proceed") };
    assert_eq!(scope.turn_user_content, format!("{HELD}\n\n{ASKED}"));
    // Its row is the one written before the restart.
    assert_eq!(appended(&port), [json!(ASKED)]);
}

/// @covers CHAT-QUEUE-10
#[test]
fn a_held_message_sent_again_into_the_pause_is_still_one_row() {
    let shelf = std::sync::Arc::new(Shelf::default());
    let state = shelved(&shelf);
    let (mut port, payload) = agent_writes_while_paused(&state);
    port.world = world(json!({ "origin": { "kind": "automation", "source": "agent-chat" }, "projectId": "p", "projectPaused": true }));
    let (status, answer) = answered(intake(&port, &state, resend(&payload)));
    assert_eq!((status, answer["code"].as_str()), (202, Some("project_paused")));
    assert_eq!(appended(&port), [json!(HELD)]);
    // A turn adopted meanwhile started without it: it is not confirmed with that turn.
    assert!(state.room.adopt("topic:t1").is_empty());
    assert_eq!(shelf.all().len(), 1);
}

/// @covers CHAT-QUEUE-10
#[test]
fn a_message_held_by_the_ceiling_and_then_by_the_pause_is_said_taken_by_a_persons_turn() {
    let state = IntakeState::default();
    let mut round = say(HELD);
    round["clientMessageId"] = "channels-turn-1".into();
    round["dispatched"] = true.into();
    round["turnKind"] = "auto".into();
    let (_, full) = answered(intake(&FakePort::new(world(json!({ "machineFull": true }))), &state, request(round.clone())));
    assert_eq!(full["code"], "machine_busy");

    // A place frees, but the project is paused by then.
    let paused = json!({ "origin": { "kind": "automation", "source": "cron" }, "projectId": "p", "projectPaused": true });
    let again = ChatRequest { server_built: true, from_waiting: true, ..request(round) };
    assert_eq!(answered(intake(&FakePort::new(world(paused)), &state, again)).1["code"], "project_paused");

    let port = FakePort::new(world(json!({ "projectId": "p", "projectPaused": true })));
    let Outcome::Proceed(scope) = intake(&port, &state, request(say(ASKED))) else { panic!("should proceed") };
    let taken: Vec<Value> = port.recorded().into_iter().filter(|e| e[0] == "waitingTaken").map(|e| e[1].clone()).collect();
    assert_eq!(taken, [json!([full["steerId"], scope.carried[0].0])]);
}
