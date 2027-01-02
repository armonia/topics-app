//! The detached turn and the provider against a broker held in memory: the
//! cases of `detached-turn.test.ts`, `turn-supersede.test.ts`,
//! `provider-restart.test.ts` and `turn-host-binary.test.ts` that need no real
//! host, plus the wiring of the engine to the real modules.

#[path = "support/session_fakes.rs"]
mod fakes;

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use fakes::*;
use serde_json::{json, Value};
use topics_server_native_agent::api::{AbortSignal, StopCause};
use topics_server_native_agent::host::adapter::Contract;
use topics_server_native_agent::ports::Broker;
use topics_server_native_agent::session::detached::{ReattachOutcome, RunOptions, NEVER_STARTED_MESSAGE};
use topics_server_native_agent::session::host_binary::{Lookup, TurnHost};
use topics_server_native_agent::session::provider::SendOptions;
use topics_server_native_agent::session::{NativeProvider, TurnError};
use topics_server_providers::api as contract;

const ID: &str = "native:topic:t1";

fn spec() -> Value {
    json!({ "v": 1, "sessionKey": "topic:t1", "workspace": "" })
}

#[tokio::test]
async fn a_whole_turn_is_heard_and_the_broker_forgets_it() {
    let w = World::new();
    w.broker.answer_with(vec![answer("hi")]);
    let heard = Heard::new();
    let r = w.detached.run(&spec(), heard.clone(), RunOptions::default()).await.unwrap();
    assert_eq!(heard.names(), ["onTextDelta", "onDone"]);
    assert_eq!(r.end.unwrap()["history"][1]["content"], "hi");
    assert!(w.broker.killed(ID));
}

/// The conversation of a turn that says when it is freed.
struct Spec(Value, Arc<std::sync::atomic::AtomicBool>);

impl std::borrow::Borrow<Value> for Spec {
    fn borrow(&self) -> &Value {
        &self.0
    }
}

impl Drop for Spec {
    fn drop(&mut self) {
        self.1.store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

/// @covers PERF-REATTACH-01
#[tokio::test]
async fn the_conversation_sent_to_the_host_is_not_held_while_the_turn_runs() {
    let w = World::new();
    let freed: Arc<std::sync::atomic::AtomicBool> = Arc::default();
    let (detached, sent) = (w.detached.clone(), Spec(spec(), freed.clone()));
    let running = tokio::spawn(async move { detached.run(sent, Heard::new(), RunOptions::default()).await });
    w.broker.spec_written().await;
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert!(!running.is_finished() && freed.load(std::sync::atomic::Ordering::SeqCst), "the turn holds the copy it has sent");
    // The text of it stays only until the host proves it has it.
    assert!(w.detached.keeps_opening("topic:t1"), "a spec lost with its socket could not be sent again");
    w.broker.feed(ID, &[json!({ "e": "text", "d": "a" })]);
    assert!(!w.detached.keeps_opening("topic:t1"), "the turn holds the line its host has heard");
    w.broker.feed(ID, &answer("hi"));
    running.await.unwrap().unwrap();
}

#[tokio::test]
async fn a_host_that_dies_without_its_ending_still_tells_the_chat() {
    let w = World::new();
    w.broker.answer_with(vec![vec![json!({ "e": "text", "d": "half" })]]);
    w.broker.exit_after_answer(Some(9));
    let heard = Heard::new();
    let r = w.detached.run(&spec(), heard.clone(), RunOptions::default()).await.unwrap();
    assert!(r.terminal.is_none() && r.end.is_none());
    assert_eq!(heard.last(), ("onError".into(), vec!["the turn's process ended without finishing (exit 9)".into()]));
}

#[tokio::test]
async fn a_dropped_socket_is_not_a_dead_turn_and_nothing_is_folded_twice() {
    let w = World::new();
    let heard = Heard::new();
    let (detached, handler) = (w.detached.clone(), heard.clone());
    let running = tokio::spawn(async move { detached.run(&spec(), handler, RunOptions::default()).await });
    w.broker.spec_written().await;
    w.broker.feed(ID, &[json!({ "e": "text", "d": "a" })]);
    w.broker.drop_socket();
    // Written while nobody listens.
    w.broker.feed(ID, &[json!({ "e": "text", "d": "b" })]);
    w.broker.reconnect();
    tokio::time::sleep(Duration::from_millis(20)).await;
    w.broker.feed(ID, &answer("c"));
    running.await.unwrap().unwrap();
    assert_eq!(heard.texts(), ["a", "b", "c"]);
}

fn soon<T>(running: tokio::task::JoinHandle<T>) -> impl std::future::Future<Output = T> {
    async { tokio::time::timeout(Duration::from_secs(5), running).await.expect("the turn never ended").unwrap() }
}

#[tokio::test]
async fn a_spec_that_died_with_the_socket_is_sent_on_the_new_one() {
    let w = World::new();
    w.broker.answer_with(vec![answer("hi")]);
    w.broker.lose_next_line();
    let heard = Heard::new();
    let (detached, handler) = (w.detached.clone(), heard.clone());
    let running = tokio::spawn(async move { detached.run(&spec(), handler, RunOptions::default()).await });
    w.broker.spec_written().await;
    w.broker.drop_socket();
    w.broker.reconnect();
    soon(running).await.unwrap();
    assert_eq!(heard.names(), ["onTextDelta", "onDone"]);
    assert_eq!(w.broker.specs().len(), 2);
}

#[tokio::test]
async fn a_host_that_never_starts_gets_the_turn_twice_more_then_the_chat_reads_why() {
    let w = World::new();
    let heard = Heard::new();
    let (detached, handler) = (w.detached.clone(), heard.clone());
    let running = tokio::spawn(async move { detached.run(&spec(), handler, RunOptions::default()).await });
    w.broker.spec_written().await;
    let now = topics_server_core::js::now_ms();
    // Just sent: it has its time to answer.
    assert!(w.detached.resync("topic:t1", now).await);
    assert_eq!(w.broker.specs().len(), 1);
    for minutes in 1..=2 {
        w.detached.resync("topic:t1", now + minutes * 60_000).await;
        assert_eq!(w.broker.specs().len(), 1 + minutes as usize);
    }
    assert!(heard.names().is_empty());
    w.detached.resync("topic:t1", now + 180_000).await;
    // The probe's own answer is enough: a list a silent broker leaves unanswered
    // is retried, and can recycle the socket every other chat is on.
    assert_eq!(w.broker.listed(), 0);
    let r = soon(running).await.unwrap();
    assert_eq!(r.terminal.unwrap()["msg"], NEVER_STARTED_MESSAGE);
    assert_eq!(heard.last(), ("onError".into(), vec![NEVER_STARTED_MESSAGE.into()]));
    assert!(w.broker.killed(ID));
    assert!(!w.detached.resync("topic:t1", now).await);
}

#[tokio::test]
async fn a_probe_while_the_host_is_being_started_does_not_end_the_turn() {
    let w = World::new();
    w.broker.answer_with(vec![answer("hi")]);
    w.broker.slow_spawn();
    let heard = Heard::new();
    let (detached, handler) = (w.detached.clone(), heard.clone());
    let running = tokio::spawn(async move { detached.run(&spec(), handler, RunOptions::default()).await });
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(!w.detached.resync("topic:t1", topics_server_core::js::now_ms()).await);
    soon(running).await.unwrap();
    assert_eq!(heard.names(), ["onTextDelta", "onDone"]);
}

#[tokio::test]
async fn a_turn_at_work_in_silence_is_never_sent_again_nor_closed() {
    let w = World::new();
    let heard = Heard::new();
    let (detached, handler) = (w.detached.clone(), heard.clone());
    let running = tokio::spawn(async move { detached.run(&spec(), handler, RunOptions::default()).await });
    w.broker.spec_written().await;
    w.broker.feed(ID, &[json!({ "e": "start", "v": 1 })]);
    for hours in 1..=6 {
        assert!(w.detached.resync("topic:t1", topics_server_core::js::now_ms() + hours * 3_600_000).await);
    }
    assert_eq!(w.broker.specs().len(), 1);
    assert!(!w.broker.killed(ID) && heard.names().is_empty());
    w.broker.feed(ID, &answer("done at last"));
    soon(running).await.unwrap();
    assert_eq!(heard.texts(), ["done at last"]);
}

#[tokio::test]
async fn a_journal_the_broker_cannot_read_back_is_not_an_empty_one() {
    let w = World::new();
    let heard = Heard::new();
    let (detached, handler) = (w.detached.clone(), heard.clone());
    let running = tokio::spawn(async move { detached.run(&spec(), handler, RunOptions::default()).await });
    w.broker.spec_written().await;
    w.broker.drop_socket();
    w.broker.feed(ID, &[json!({ "e": "start", "v": 1 })]);
    w.broker.unreadable();
    for hours in 1..=4 {
        assert!(w.detached.resync("topic:t1", topics_server_core::js::now_ms() + hours * 3_600_000).await);
    }
    assert_eq!(w.broker.specs().len(), 1);
    assert!(!w.broker.killed(ID) && heard.names().is_empty());
    running.abort();
}

#[tokio::test]
async fn a_turn_has_started_at_the_first_byte_of_its_journal_not_at_the_write() {
    let w = World::new();
    let started = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (detached, count) = (w.detached.clone(), started.clone());
    let on_started: Box<dyn FnOnce() + Send> = Box::new(move || {
        count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    });
    let options = RunOptions { on_started: Some(on_started), ..RunOptions::default() };
    let running = tokio::spawn(async move { detached.run(&spec(), Heard::new(), options).await });
    let times = || started.load(std::sync::atomic::Ordering::SeqCst);
    w.broker.spec_written().await;
    // A message written now waits in the server, which can still hand it back.
    assert_eq!(times(), 0);
    w.broker.feed(ID, &[json!({ "e": "start", "v": 1 })]);
    assert_eq!(times(), 1);
    w.broker.feed(ID, &answer("hi"));
    soon(running).await.unwrap();
    assert_eq!(times(), 1);
}

#[tokio::test]
async fn an_exit_before_the_tail_was_read_fetches_it_first() {
    let w = World::new();
    let heard = Heard::new();
    let (detached, handler) = (w.detached.clone(), heard.clone());
    let running = tokio::spawn(async move { detached.run(&spec(), handler, RunOptions::default()).await });
    w.broker.spec_written().await;
    w.broker.drop_socket();
    w.broker.feed(ID, &answer("tail"));
    w.broker.exit(ID, Some(0));
    let r = running.await.unwrap().unwrap();
    assert!(r.end.is_some());
    assert_eq!(heard.texts(), ["tail"]);
}

#[tokio::test]
async fn a_stop_is_written_to_the_turn_with_its_cause() {
    let w = World::new();
    let signal = AbortSignal::default();
    let (detached, stop) = (w.detached.clone(), signal.clone());
    let running = tokio::spawn(async move {
        detached.run(&spec(), Heard::new(), RunOptions { signal: Some(stop), ..RunOptions::default() }).await
    });
    w.broker.spec_written().await;
    signal.abort(Some(StopCause::User));
    w.broker.line_containing("\"t\":\"abort\"").await;
    assert_eq!(w.broker.lines().last().unwrap(), "{\"t\":\"abort\",\"cause\":\"user\"}\n");
    w.broker.feed(ID, &answer("stopped"));
    running.await.unwrap().unwrap();
}

#[tokio::test]
async fn a_host_that_does_not_start_fails_with_the_reason_and_spawns_nothing_twice() {
    let w = World::new();
    w.broker.refuse("no such file");
    let e = w.detached.run(&spec(), Heard::new(), RunOptions::default()).await.unwrap_err();
    assert!(matches!(&e, TurnError::Start(m) if m.contains("did not run (no such file)")), "{e}");
    w.broker.no_pid();
    let e = w.detached.run(&spec(), Heard::new(), RunOptions::default()).await.unwrap_err();
    assert!(matches!(&e, TurnError::Start(m) if m.contains("no process was created")), "{e}");
    w.broker.unreachable("connect ECONNREFUSED");
    let e = w.detached.run(&spec(), Heard::new(), RunOptions::default()).await.unwrap_err();
    assert_eq!(e, TurnError::Broker("connect ECONNREFUSED".into()));
}

#[tokio::test]
async fn a_turn_found_again_is_completed_live_awaiting_or_dead() {
    let w = World::new();
    let heard = Heard::new();
    let (outcome, done) = w.detached.reattach("topic:t1", Some(heard.clone()), None).await.unwrap();
    assert_eq!(outcome, ReattachOutcome::Dead);
    done.wait().await;
    assert_eq!(heard.names(), ["onError"]);

    w.broker.store(ID, &[json!({ "e": "ask", "id": "q", "name": "AskUserQuestion", "input": {} })], true);
    let (outcome, _) = w.detached.reattach("topic:t1", None, None).await.unwrap();
    assert_eq!(outcome, ReattachOutcome::AwaitingInput);

    w.broker.store(ID, &answer("done while away"), false);
    let heard = Heard::new();
    let (outcome, done) = w.detached.reattach("topic:t1", Some(heard.clone()), None).await.unwrap();
    assert_eq!(outcome, ReattachOutcome::Completed);
    assert!(done.wait().await.end.is_some());
    assert_eq!(heard.texts(), ["done while away"]);
}

#[tokio::test]
async fn a_turn_nobody_follows_is_adopted_before_the_next_one() {
    let w = World::new();
    w.broker.store(ID, &answer("work done after the restart"), false);
    w.broker.answer_with(vec![answer("next")]);
    let provider = w.provider();
    assert!(provider.send_chat("topic:t1", "go on", Heard::new(), SendOptions::default()).await);
    let sent: Value = serde_json::from_str(w.broker.specs().last().unwrap()).unwrap();
    assert_eq!(sent["history"][1]["content"], "work done after the restart");
    assert_eq!(sent["history"][2]["content"], "go on");
    assert_eq!(w.host.stray_answers(), ["work done after the restart"]);
}

/// The engine gives back the conversation its turn ended with: the rows are not read to rebuild
/// one that would be thrown away. Without it they are, as before.
/// @covers PERF-REATTACH-01
#[tokio::test]
async fn a_turn_found_again_hands_its_conversation_over_without_reading_the_rows() {
    let rows = vec![json!({ "id": "1", "role": "user", "content": "kept in the rows" }), json!({ "id": "2", "role": "assistant", "content": "told in the rows" }), json!({ "id": "3", "role": "user", "content": "q" })];
    let without = vec![json!({ "e": "text", "d": "no history" }), json!({ "e": "done" }), json!({ "e": "end" })];
    for (ending, reads_expected, first) in [(answer("done while away"), 0, "q"), (without, 1, "kept in the rows")] {
        let w = World::new();
        w.broker.store(ID, &ending, false);
        let (provider, reads) = w.provider_counting_reads(rows.clone());
        assert_eq!(provider.reattach("topic:t1", Heard::new()).await, ReattachOutcome::Completed);
        let ended = || w.host.turn_ends() > 0;
        for _ in 0..200 {
            if ended() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert!(ended(), "the end was never taken");
        assert_eq!(reads.load(std::sync::atomic::Ordering::SeqCst), reads_expected);
        w.broker.answer_with(vec![answer("next")]);
        assert!(provider.send_chat("topic:t1", "go on", Heard::new(), SendOptions::default()).await);
        let sent: Value = serde_json::from_str(w.broker.specs().last().unwrap()).unwrap();
        assert_eq!(sent["history"][0]["content"], first);
        assert_eq!(sent["history"].as_array().unwrap().last().unwrap()["content"], "go on");
    }
}

/// The options as the chat route writes them, down to the request of the model.
async fn asked_by_the_route(w: &World, engine: NativeProvider, message: &str, options: Value) -> Value {
    let options: contract::SendOptions = serde_json::from_value(options).unwrap();
    let engine: Arc<dyn contract::Provider> = Arc::new(Contract(engine));
    w.broker.answer_with(vec![answer("ok")]);
    engine.send_chat("topic:t1", message, Arc::new(|_: contract::StreamEvent| {}), options).await.unwrap();
    serde_json::from_str(w.broker.specs().last().unwrap()).unwrap()
}

#[tokio::test]
async fn the_context_of_the_route_is_in_the_system_prompt_of_the_model() {
    let w = World::new();
    let sent = asked_by_the_route(&w, w.provider(), "hi", json!({ "rowId": "r", "stableContext": "THE-RULES of the person" })).await;
    let system = sent["system"].as_str().unwrap();
    assert!(system.ends_with("\n\nTHE-RULES of the person"), "{system}");
}

#[tokio::test]
async fn the_context_of_a_skill_goes_before_the_bare_command() {
    let w = World::new();
    let sent = asked_by_the_route(&w, w.provider(), "/recap", json!({ "rowId": "r", "slashContext": "<context>\nX\n</context>" })).await;
    let expected = json!([{ "type": "text", "text": "<context>\nX\n</context>" }, { "type": "text", "text": "/recap" }]);
    assert_eq!(sent["history"].as_array().unwrap().last().unwrap()["content"], expected);
}

#[tokio::test]
async fn the_answers_carried_with_a_message_are_not_read_twice_from_its_rows() {
    let w = World::new();
    let row = |id: &str, role: &str, content: &str| json!({ "id": id, "role": role, "content": content });
    let engine = w.provider_over(vec![row("1", "user", "earlier"), row("2", "assistant", "done"), row("3", "user", "carried"), row("4", "user", "now")]);
    let sent = asked_by_the_route(&w, engine, "carried\n\nnow", json!({ "rowId": "r", "messageRows": 2 })).await;
    let said: Vec<&str> = sent["history"].as_array().unwrap().iter().filter(|m| m["role"] == "user").filter_map(|m| m["content"].as_str()).collect();
    assert_eq!(said, ["earlier", "carried\n\nnow"]);
}

#[tokio::test]
async fn the_turn_is_told_what_the_person_wrote_in_the_stored_thread() {
    let w = World::new();
    w.broker.answer_with(vec![answer("ok")]);
    let provider = w.provider_over(vec![
        json!({ "id": "1", "role": "user", "content": "wow", "timestamp": "2026-12-25T18:03:00.000Z" }),
        json!({ "id": "2", "role": "user", "content": "report", "blocks": [{ "kind": "subagent-result", "results": [] }] }),
    ]);
    provider.send_chat("topic:t1", "go on", Heard::new(), SendOptions::default()).await;
    let sent: Value = serde_json::from_str(w.broker.specs().last().unwrap()).unwrap();
    assert_eq!(sent["personWords"], json!([{ "at": "2026-12-25T18:03:00.000Z", "text": "wow" }]));
}

#[tokio::test]
async fn a_second_message_supersedes_the_turn_in_flight_and_waits_for_it() {
    let w = World::new();
    let provider = w.provider();
    let first = Heard::new();
    let (p, h) = (provider.clone(), first.clone());
    let one = tokio::spawn(async move { p.send_chat("topic:t1", "one", h, SendOptions::default()).await });
    w.broker.spec_written().await;
    assert!(provider.is_turn_process_alive("topic:t1"));
    let (p, h) = (provider.clone(), Heard::new());
    let two = tokio::spawn(async move { p.send_chat("topic:t1", "two", h, SendOptions::default()).await });
    w.broker.line_containing("\"cause\":\"superseded\"").await;
    // The second turn has not started while the first is alive.
    assert_eq!(w.broker.specs().len(), 1);
    w.broker.answer_with(vec![answer("second")]);
    w.broker.feed(ID, &[
        json!({ "e": "aborted", "m": { "turnEnd": { "end": "cancelled", "cause": "superseded" } } }),
        json!({ "e": "end", "history": [{ "role": "user", "content": "one" }, { "role": "assistant", "content": "cut" }] }),
    ]);
    assert!(one.await.unwrap() && two.await.unwrap());
    let sent: Value = serde_json::from_str(w.broker.specs().last().unwrap()).unwrap();
    assert_eq!(sent["history"].as_array().unwrap().len(), 3);
    assert!(!provider.is_turn_process_alive("topic:t1"));
}

/// @covers TIMEDOUT-01
#[tokio::test]
async fn a_turn_whose_checkout_is_being_made_counts_as_alive() {
    let w = World::new();
    let ready = Arc::new(tokio::sync::Notify::new());
    *w.host.checkout.lock().unwrap() = Some(ready.clone());
    let provider = w.provider();
    assert!(!provider.is_turn_process_alive("topic:t1"));
    let p = provider.clone();
    let turn = tokio::spawn(async move { p.send_chat("topic:t1", "hello", Heard::new(), SendOptions::default()).await });
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert!(w.broker.specs().is_empty(), "control: the checkout is not ready");
    assert!(provider.is_turn_process_alive("topic:t1"), "a turn that prepares reads as dead");
    w.broker.answer_with(vec![answer("hi")]);
    ready.notify_one();
    assert!(soon(turn).await);
    assert_eq!(w.broker.specs().len(), 1);
    assert!(!provider.is_turn_process_alive("topic:t1"), "it counts as alive after its end");
}

/// The Stop found no turn to tell, and the turn started once its checkout was ready.
/// @covers TIMEDOUT-01
#[tokio::test]
async fn a_stop_while_the_checkout_is_being_made_starts_no_turn() {
    let w = World::new();
    let ready = Arc::new(tokio::sync::Notify::new());
    *w.host.checkout.lock().unwrap() = Some(ready.clone());
    let (provider, heard) = (w.provider(), Heard::new());
    let (p, h) = (provider.clone(), heard.clone());
    let turn = tokio::spawn(async move { p.send_chat("topic:t1", "hello", h, SendOptions::default()).await });
    tokio::time::sleep(Duration::from_millis(20)).await;
    provider.abort("topic:t1", StopCause::User).await;
    w.broker.answer_with(vec![answer("hi"), answer("hi again")]);
    ready.notify_one();
    soon(turn).await;
    assert!(w.broker.specs().is_empty(), "a stopped turn started");
    assert_eq!(heard.names(), ["onAborted"]);
    // The next message is not stopped by it.
    *w.host.checkout.lock().unwrap() = None;
    assert!(provider.send_chat("topic:t1", "again", Heard::new(), SendOptions::default()).await);
    assert_eq!(w.broker.specs().len(), 1);
}

/// A Stop frees the chat at once: the person can write again while the checkout is still being made.
/// @covers TIMEDOUT-01
#[tokio::test]
async fn a_message_written_after_the_stop_is_not_stopped_with_it() {
    let w = World::new();
    let ready = Arc::new(tokio::sync::Notify::new());
    *w.host.checkout.lock().unwrap() = Some(ready.clone());
    let provider = w.provider();
    let send = |text: &'static str| {
        let (p, heard) = (provider.clone(), Heard::new());
        let h = heard.clone();
        (tokio::spawn(async move { p.send_chat("topic:t1", text, h, SendOptions::default()).await }), heard)
    };
    let (first, stopped) = send("hello");
    tokio::time::sleep(Duration::from_millis(20)).await;
    provider.abort("topic:t1", StopCause::User).await;
    let (second, answered) = send("do this instead");
    tokio::time::sleep(Duration::from_millis(20)).await;
    w.broker.answer_with(vec![answer("hi")]);
    ready.notify_waiters();
    soon(first).await;
    soon(second).await;
    assert_eq!(stopped.names(), ["onAborted"]);
    assert!(!answered.names().contains(&"onAborted".into()), "{:?}", answered.names());
    assert_eq!(w.broker.specs().len(), 1, "only the message that was not stopped starts a turn");
}

/// The stopped message came back last, and superseded the turn of the one written after it.
/// @covers TIMEDOUT-01
#[tokio::test]
async fn a_stopped_message_that_comes_back_late_leaves_the_next_turn_alone() {
    let w = World::new();
    let ready = Arc::new(tokio::sync::Notify::new());
    *w.host.checkout.lock().unwrap() = Some(ready.clone());
    let provider = w.provider();
    let stopped = Heard::new();
    let (p, h) = (provider.clone(), stopped.clone());
    let first = tokio::spawn(async move { p.send_chat("topic:t1", "hello", h, SendOptions::default()).await });
    tokio::time::sleep(Duration::from_millis(20)).await;
    provider.abort("topic:t1", StopCause::User).await;
    *w.host.checkout.lock().unwrap() = None;
    let p = provider.clone();
    let second = tokio::spawn(async move { p.send_chat("topic:t1", "do this instead", Heard::new(), SendOptions::default()).await });
    w.broker.spec_written().await;
    ready.notify_one();
    assert!(!soon(first).await);
    assert_eq!(stopped.names(), ["onAborted"]);
    assert!(!w.broker.lines().iter().any(|l| l.contains("superseded")), "the next turn was ended");
    assert!(provider.is_turn_process_alive("topic:t1"));
    w.broker.feed(ID, &[json!({ "e": "end", "history": [{ "role": "user", "content": "do this instead" }, { "role": "assistant", "content": "done" }] })]);
    assert!(soon(second).await);
}

#[tokio::test]
async fn an_idle_session_is_kept_warm_with_its_history_as_it_came() {
    let w = World::new();
    // Keys in an order no struct would write.
    let history = r#"[{"content":"q","role":"user"},{"role":"assistant","content":[{"text":"a","type":"text"}]}]"#;
    let end = format!("{{\"e\":\"end\",\"history\":{history}}}");
    w.broker.answer_with(vec![vec![json!({ "e": "done" }), serde_json::from_str(&end).unwrap()], answer("")]);
    // Wide apart: a Windows timer ticks every 16 ms, and a 30 ms ping could come after the 45 ms were over.
    let provider = w.provider_with_keep_alive(400, 600);
    provider.send_chat("topic:t1", "q", Heard::new(), SendOptions::default()).await;
    tokio::time::sleep(Duration::from_millis(1200)).await;
    let specs = w.broker.specs();
    // One ping: the next is due past the time an idle session is held warm.
    assert_eq!(specs.len(), 2);
    assert!(specs[1].contains("\"keepAlive\":true"));
    assert!(specs[1].contains(history), "{}", specs[1]);
}

#[tokio::test]
async fn a_shutdown_leaves_detached_turns_running() {
    let w = World::new();
    let provider = w.provider();
    let p = provider.clone();
    let running = tokio::spawn(async move { p.send_chat("topic:t1", "one", Heard::new(), SendOptions::default()).await });
    w.broker.spec_written().await;
    provider.stop();
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert!(!w.broker.killed(ID));
    assert!(!w.broker.lines().iter().any(|l| l.contains("abort")));
    assert!(w.broker.has_live_session(ID).await.unwrap());
    assert!(!provider.connected());
    running.abort();
}

#[tokio::test]
async fn a_completion_runs_in_the_host_through_the_runner() {
    let w = World::new();
    w.broker.answer_with(vec![vec![
        json!({ "e": "usage", "u": { "input": 3, "output": 2, "cacheRead": 0, "cacheWrite": 0, "cacheWrite1h": 0 } }),
        json!({ "e": "text", "d": "A title" }),
        json!({ "e": "done" }),
        json!({ "e": "end" }),
    ]]);
    let out = w.provider().complete(&[json!({ "role": "user", "content": "title?" })], &Default::default()).await.unwrap();
    assert_eq!(out["content"], "A title");
    assert_eq!(out["usage"]["promptTokens"], 3);
    assert_eq!(out["usage"]["costUsd"], 1);
}

#[cfg(unix)]
#[tokio::test]
async fn at_boot_a_missing_binary_is_built_and_a_build_that_fails_is_not_ready() {
    let tree = scratch("tree");
    std::fs::create_dir_all(tree.join("scripts")).unwrap();
    let script = tree.join("scripts/ensure-turn-host.sh");
    let lookup = Lookup { tree: tree.clone(), exec_path: "/nowhere/bun".into(), windows: false };
    std::fs::write(&script, "exit 1\n").unwrap();
    assert!(!TurnHost::new(lookup.clone()).boot(&BTreeMap::new(), true).await);
    std::fs::write(&script, "d=\"$1/native/turn-host/target/release\"\nmkdir -p \"$d\"\nprintf '#!/bin/sh\\nexit 0\\n' > \"$d/turn-host\"\nchmod +x \"$d/turn-host\"\n").unwrap();
    let host = Arc::new(TurnHost::new(lookup));
    let booting = {
        let host = host.clone();
        tokio::spawn(async move { host.boot(&BTreeMap::new(), true).await })
    };
    assert!(booting.await.unwrap());
    assert!(host.require(&BTreeMap::new(), None).await.unwrap().ends_with("turn-host"));
    let _ = std::fs::remove_dir_all(&tree);
}

/// The wiring runs real tool rounds of the engine with the real guards in front.
#[tokio::test]
async fn the_wired_engine_asks_the_guards_before_every_tool() {
    let api = FakeApi::start(vec![
        sse_tool("bash", "{\"command\":\"git reset --hard\"}"),
        sse_text("ok"),
    ])
    .await;
    let w = World::new();
    let heard = Heard::new();
    let ws = scratch("ws");
    run_wired_turn(&w, &api, &ws, heard.clone()).await;
    let results = heard.args_of("onToolResult");
    let expected = "Comando bloccato"; // allow-italian: the refusal the model reads
    assert!(results[0][1].as_str().is_some_and(|reason| reason.starts_with(expected)), "{results:?}");
    assert_eq!(results[0][2], true);
    let _ = std::fs::remove_dir_all(&ws);
}

#[tokio::test]
async fn the_wired_engine_runs_what_the_guards_allow() {
    let api = FakeApi::start(vec![
        sse_tool("read_file", "{\"path\":\"plain.txt\"}"),
        sse_text("ok"),
    ])
    .await;
    let w = World::new();
    let heard = Heard::new();
    let ws = scratch("ws-read");
    std::fs::write(ws.join("plain.txt"), "PLAIN").unwrap();
    run_wired_turn(&w, &api, &ws, heard.clone()).await;
    let results = heard.args_of("onToolResult");
    assert!(results[0][1].as_str().is_some_and(|read| read.contains("PLAIN")), "{results:?}");
    let _ = std::fs::remove_dir_all(&ws);
}
