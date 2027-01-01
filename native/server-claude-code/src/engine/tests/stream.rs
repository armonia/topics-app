//! What a line of the CLI becomes for the handler.

use std::sync::Arc;

use super::harness::*;
use crate::ports::turn::ForkFrom;
use crate::turn::persistent_process::KillCause;

fn driven() -> (H, Arc<Tape>) {
    let h = H::new();
    h.stub("s");
    let t = Tape::new();
    h.pp("s", |pp| pp.stream_handler = Some(sink(&t)));
    (h, t)
}

fn pending(h: &H) -> tokio::sync::oneshot::Receiver<Result<String, Error>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    h.pp("s", |pp| pp.pending_send = Some(tx));
    rx
}

fn empty_result() -> Value {
    json!({ "type": "result", "subtype": "success", "is_error": false, "num_turns": 0, "result": "", "duration_ms": 48 })
}

fn notification() -> Value {
    json!({ "type": "system", "subtype": "task_notification", "task_id": "b", "status": "stopped" })
}

fn boundary() -> Value {
    json!({ "type": "system", "subtype": "compact_boundary", "compact_metadata": { "trigger": "manual", "pre_tokens": 90000 } })
}

/// `claude-code-resume-notification` (and its integration and ambient tests).
#[tokio::test(flavor = "multi_thread")]
async fn a_leftover_notifications_empty_result_is_not_the_persons_answer() {
    let (h, t) = driven();
    let mut waiting = pending(&h);
    h.feed("s", notification());
    h.feed("s", notification());
    h.feed("s", init());
    h.feed("s", empty_result());
    assert!(t.methods().is_empty() && waiting.try_recv().is_err());
    h.feed("s", result("pong."));
    assert_eq!(t.done().as_deref(), Some("pong."));
    assert!(waiting.try_recv().is_ok());

    for (lines, ends) in [
        (vec![empty_result()], 1),
        (vec![notification(), empty_result(), boundary(), empty_result()], 1),
        (vec![notification(), boundary(), empty_result()], 1),
        (vec![notification(), json!({ "type": "result", "is_error": true, "subtype": "error_during_execution", "num_turns": 0, "result": "" })], 1),
        (vec![notification(), empty_result(), empty_result()], 1),
        (vec![notification(), result("pong.")], 1),
    ] {
        let (h, t) = driven();
        lines.into_iter().for_each(|l| h.feed("s", l));
        assert_eq!(t.count("onDone"), ends);
    }
    let (h, t) = driven();
    h.pp("s", |pp| pp.replay_silent = true);
    h.feed("s", notification());
    h.feed("s", empty_result());
    assert!(t.methods().is_empty());
    h.pp("s", |pp| {
        pp.replay_silent = false;
        pp.notification_turn_pending = false;
        pp.replay_mute = true;
    });
    h.feed("s", notification());
    assert!(!h.pp("s", |pp| pp.notification_turn_pending));
}

/// @covers CCLI-05
/// `claude-code-compaction-result`.
#[tokio::test(flavor = "multi_thread")]
async fn an_empty_result_ends_the_turn_and_the_sentinel_does_not() {
    for (line, done) in [
        (empty_result(), Some("")),
        (result("waiting for message"), None),
        (result("fatto"), Some("fatto")),
        (json!({ "type": "result", "subtype": "error_during_execution", "is_error": true, "errors": ["x"], "result": "" }), Some("")),
    ] {
        let (h, t) = driven();
        let mut waiting = pending(&h);
        h.feed("s", line);
        assert_eq!(t.done().as_deref(), done);
        assert_eq!(waiting.try_recv().is_ok(), done.is_some());
        assert_eq!(h.pp("s", |pp| pp.stream_handler.is_none()), done.is_some());
    }
}

/// @covers CCLI-09
/// `claude-code-injected-text`.
#[tokio::test(flavor = "multi_thread")]
async fn injected_text_stays_out_of_the_answer() {
    let user = |text: &str, synthetic: bool| json!({ "type": "user", "isSynthetic": synthetic, "message": { "content": [{ "type": "text", "text": text }] } });
    let (h, t) = driven();
    for (id, name) in [("a", "alfa"), ("b", "beta")] {
        h.feed("s", tool_use(id, "Skill", json!({ "skill": name })));
    }
    h.feed("s", tool_result("a", "Launching skill: alfa"));
    h.feed("s", tool_result("b", "Launching skill: beta"));
    h.feed("s", user("Base directory for this skill: /tmp/x\n\nbody of alfa\n", true));
    h.feed("s", user("body of beta", true));
    h.feed("s", user("<system-reminder>x</system-reminder>", false));
    h.feed("s", json!({ "type": "user", "message": { "content": [{ "type": "thinking", "thinking": "injected" }] } }));
    h.feed("s", json!({ "type": "assistant", "message": { "content": [{ "type": "thinking", "thinking": "mine" }] } }));
    h.feed("s", said("PONG"));
    assert_eq!(t.text(), "PONG");
    assert_eq!(t.all("onThinkingDelta"), [[json!("mine")]]);
    let results: Vec<_> = t.all("onToolResult").iter().skip(2).map(|a| (a[0].clone(), a[1].clone())).collect();
    assert_eq!(results, [(json!("a"), json!("body of alfa")), (json!("b"), json!("body of beta"))]);

    // A skill without a body does not take the next injected text; an orphan body is dropped.
    let (h, t) = driven();
    h.feed("s", user("orphan", true));
    h.feed("s", tool_use("m", "Skill", json!({ "skill": "muta" })));
    h.feed("s", tool_result("m", "Launching skill: muta"));
    h.feed("s", said("Vado."));
    h.feed("s", user("later", true));
    assert_eq!((t.count("onToolResult"), t.text().as_str()), (1, "Vado."));

    // Blocks become text; a sub-agent's injected text stays out of its log.
    let (h, t) = driven();
    h.feed("s", tool_use("mcp", "mcp__topics__get_task", json!({})));
    h.feed("s", json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": "mcp", "content": [{ "type": "text", "text": "Task #12" }] }] } }));
    assert_eq!(t.all("onToolResult")[0][1], "Task #12");
    h.feed("s", tool_use("task", "Task", json!({ "description": "explore" })));
    let mut child = user("injected body", false);
    child["parent_tool_use_id"] = "task".into();
    h.feed("s", child);
    let mut child = said("found in a file");
    child["parent_tool_use_id"] = "task".into();
    h.feed("s", child);
    assert_eq!(h.pp("s", |pp| pp.sidechain.snapshot("task").unwrap().full_text), "found in a file");
}

fn call(id: &str, tools: &[&str], usage: Value) -> Value {
    let content: Vec<Value> = tools.iter().map(|t| json!({ "type": "tool_use", "id": t, "name": "Read", "input": {} })).collect();
    json!({ "type": "assistant", "message": { "id": id, "model": "m", "content": content, "usage": usage } })
}

/// `claude-code-tool-usage`, `claude-code-context-size`, `claude/call-billing`.
#[tokio::test(flavor = "multi_thread")]
async fn a_call_is_billed_once_and_split_between_its_actions() {
    let usage = |input: u64, output: u64| json!({ "input_tokens": input, "output_tokens": output, "cache_read_input_tokens": 800, "cache_creation_input_tokens": 100, "speed": "fast" });
    let (h, t) = driven();
    h.feed("s", call("msg_1", &[], usage(100, 40)));
    h.feed("s", call("msg_1", &["a", "b"], usage(100, 41)));
    h.feed("s", call("msg_1", &["b"], usage(100, 41)));
    h.feed("s", call("msg_2", &["b", "c"], usage(200, 20)));
    assert_eq!(t.count("onCallUsage"), 2);
    assert_eq!(t.all("onContextSize").iter().map(|a| a[0].clone()).collect::<Vec<_>>(), [1000, 1000, 1000, 1100].map(Value::from));
    let per_tool: Vec<_> = t.all("onToolUsage").iter().map(|a| (a[0].clone(), a[1]["inputTokens"].clone(), a[1]["outputTokens"].clone(), a[1]["fastMode"].clone())).collect();
    let row = |id: &str, input: u64, output: u64| (json!(id), json!(input), json!(output), json!(true));
    assert_eq!(per_tool, [row("a", 500, 20), row("b", 500, 20), row("c", 1100, 20)]);

    // A sub-session's usage and tools are its own; no usage, nothing to say.
    let (h, t) = driven();
    let mut child = call("msg_c", &["child"], usage(9999, 50));
    child["parent_tool_use_id"] = "parent".into();
    h.feed("s", child);
    h.feed("s", said("no usage"));
    assert_eq!((t.count("onContextSize"), t.count("onCallUsage"), t.count("onToolUsage")), (0, 0, 0));
}

/// `claude-code-streaming-granularity`, `claude-code-wire`.
#[tokio::test(flavor = "multi_thread")]
async fn deltas_go_out_at_once_and_the_snapshot_adds_the_rest() {
    let delta = |text: &str| json!({ "type": "stream_event", "event": { "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": text } } });
    let (h, t) = driven();
    h.feed("s", delta("Hel"));
    h.feed("s", delta("lo"));
    assert_eq!(t.count("onTextDelta"), 2);
    h.feed("s", said("Hello there"));
    assert_eq!(t.text(), "Hello there");
    for (command, silent) in [(Some("compact"), false), (None, true)] {
        let (h, t) = driven();
        h.pp("s", |pp| {
            pp.command_turn = command.map(str::to_owned);
            pp.replay_silent = silent;
        });
        h.feed("s", delta("x"));
        assert!(t.methods().is_empty());
    }
}

fn child_tool(id: usize) -> Value {
    let mut e = tool_use(&format!("c{id}"), "Bash", json!({ "command": "ls" }));
    e["parent_tool_use_id"] = "task".into();
    e
}

/// @covers SUBAGENT-01, SUBAGENT-02
/// `claude-code-subagent-coalesce`, `claude-code-subagent-agent-name`.
#[tokio::test(flavor = "multi_thread")]
async fn sub_agent_updates_are_coalesced_and_the_last_state_arrives() {
    for name in ["Task", "Agent"] {
        let (h, t) = driven();
        h.feed("s", tool_use("task", name, json!({ "subagent_type": "explorer", "description": "look" })));
        (0..50).for_each(|i| h.feed("s", child_tool(i)));
        assert!(t.count("onSubAgentUpdate") < 5);
        pause(250).await;
        let last = t.all("onSubAgentUpdate").pop().unwrap();
        // Read at the send, not at the queueing.
        assert_eq!((last[1]["actions"].as_array().unwrap().len(), last[1]["subAgentType"].clone()), (50, json!("explorer")));
        let before = t.count("onSubAgentUpdate");
        h.feed("s", child_tool(50));
        h.feed("s", tool_result("task", "done"));
        let last = t.all("onSubAgentUpdate").pop().unwrap();
        assert_eq!(last[1]["finished"], true);
        assert!(t.count("onSubAgentUpdate") > before);
        // A queued update of the finished sub-agent finds nothing to send.
        let after = t.count("onSubAgentUpdate");
        pause(250).await;
        assert!(t.count("onSubAgentUpdate") == after && !h.pp("s", |pp| pp.sidechain.has("task")));
    }
    // Announced by the partials: the block stop fills the description.
    let (h, _t) = driven();
    let ev = |e: Value| json!({ "type": "stream_event", "event": e });
    h.feed("s", ev(json!({ "type": "content_block_start", "index": 1, "content_block": { "type": "tool_use", "id": "p", "name": "Agent" } })));
    h.feed("s", ev(json!({ "type": "content_block_delta", "index": 1, "delta": { "type": "input_json_delta", "partial_json": "{\"description\":\"d\"}" } })));
    h.feed("s", ev(json!({ "type": "content_block_stop", "index": 1 })));
    assert_eq!(h.pp("s", |pp| pp.sidechain.snapshot("p").unwrap().description), Some("d".into()));
}

/// `ask-user-flow`.
#[tokio::test(flavor = "multi_thread")]
async fn a_question_is_registered_answered_and_refused() {
    let (h, t) = driven();
    let ask = |h: &H, id: &str| h.feed("s", tool_use(id, "AskUserQuestion", json!({ "questions": [{ "question": "Q?" }] })));
    ask(&h, "toolu_xyz");
    assert_eq!(t.count("onUserInputRequired"), 1);
    assert!(h.p.pending_input_since("s").is_some());
    let resume = |id: &'static str, response: Value| {
        let p = h.p.clone();
        async move { crate::api::ClaudeCode::resume_with_tool_response(&p, "s", id, response).await }
    };
    assert_eq!(resume("unknown", json!({ "kind": "raw", "text": "x" })).await.unwrap_err().0, "claude-code: no pending input for tool unknown");
    resume("toolu_xyz", json!({ "kind": "questions", "answers": { "Q?": "yes" } })).await.unwrap();
    let line: Value = serde_json::from_str(&h.broker.written("s")[0]).unwrap();
    assert_eq!(line["message"]["content"][0]["content"][0]["text"], r#"{"answers":{"Q?":"yes"}}"#);
    assert_eq!(h.p.pending_input_since("s"), None);
    ask(&h, "toolu_raw");
    resume("toolu_raw", json!({ "kind": "raw", "text": "go" })).await.unwrap();
    assert!(h.broker.written("s")[1].contains(r#""text":"go""#));
    // A failed result closes the ask too.
    ask(&h, "toolu_err");
    h.feed("s", json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": "toolu_err", "is_error": true, "content": "lost" }] } }));
    assert_eq!(lock(&h.host.ended_asks).clone(), ["s"]);
    ask(&h, "toolu_clear");
    assert!(h.p.clear_pending_input("s", "toolu_clear") && !h.p.clear_pending_input("s", "toolu_clear"));
    h.pp("s", |pp| pp.alive = false);
    assert_eq!(resume("toolu_clear", json!({ "kind": "raw", "text": "x" })).await.unwrap_err().0, "claude-code: no live process for s");
}

fn retry() -> Value {
    json!({ "type": "system", "subtype": "api_retry", "attempt": 2, "max_retries": 10, "retry_delay_ms": 500, "error_status": 529, "error": "overloaded" })
}

/// `claude-code-api-outage`.
#[tokio::test(flavor = "multi_thread")]
async fn the_apis_health_reaches_the_turn_and_the_hold() {
    let (h, t) = driven();
    h.feed("s", retry());
    assert_eq!(t.all("onRetry"), [[json!({ "attempt": 2, "maxAttempts": 10, "delayMs": 500, "reason": "API 529" })]]);
    assert_eq!(lock(&h.host.api_down).clone(), ["hold"]);
    h.stub("other");
    h.feed("other", json!({ "type": "stream_event", "event": { "type": "message_start" } }));
    assert_eq!(lock(&h.host.api_down).clone(), ["hold", "lift"]);

    // The watchdog's cut of a retrying child is the API's fault, and holds again.
    let h = H::with(|o| o.timing.turn_watchdog_ms = 150);
    let t = Tape::new();
    let send = h.send("r", "go", &t);
    h.wrote("r", 1).await;
    // A child still retrying is not killed.
    for _ in 0..6 {
        h.broker.line("r", &retry());
        pause(50).await;
    }
    assert_eq!(t.count("onAborted"), 0);
    send.await.unwrap();
    assert_eq!((t.aborted()[0]["end"].clone(), t.aborted()[0]["cause"].clone()), (json!("error"), json!("api-unavailable")));
}

/// `claude-code-fork-spawn`: consumed by the first init, and a refused fork recovers.
#[tokio::test(flavor = "multi_thread")]
async fn a_fork_is_spent_by_its_first_start() {
    let h = H::new();
    h.stub("f");
    let fork = ForkFrom { session_id: "parent".into(), at_uuid: "at".into() };
    h.pp("f", |pp| {
        pp.spawn_meta.fork_from = Some(fork.clone());
        pp.spawn_meta.is_new_session = false;
    });
    h.feed("f", init());
    h.feed("f", init());
    assert_eq!(lock(&h.host.consumed_forks).clone(), ["f"]);

    let refusal = "No message found with message.uuid";
    for (key, forking, recovers) in [("refused", true, true), ("plain", false, false)] {
        h.stub(key);
        h.pp(key, |pp| pp.spawn_meta.fork_from = forking.then(|| fork.clone()));
        h.broker.stderr(key, refusal);
        assert_eq!(h.pp(key, |pp| pp.recovering), recovers, "{key}");
    }
}

/// `fork_point` and `discard_ephemeral_session`.
#[tokio::test(flavor = "multi_thread")]
async fn a_btw_session_and_its_transcript_are_discarded() {
    let h = H::new();
    let dir = std::env::temp_dir().join(format!("engine-btw-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let h2 = H::with(|o| o.config.workspace = Some(dir.display().to_string()));
    assert_eq!(h2.p.fork_point("b", None), None);
    let t = Tape::new();
    let send = h2.send("b", "hi", &t);
    h2.wrote("b", 1).await;
    h2.broker.line("b", &result("ok"));
    send.await.unwrap();
    let id = h2.inner().peek_session_id("b").unwrap();
    let transcript = dir.join(format!("{id}.jsonl"));
    std::fs::write(&transcript, "answer\n").unwrap();
    assert_eq!(h2.p.fork_point("b", None), Some((id, "uuid-1".into(), "answer".into())));
    h2.p.discard_ephemeral_session("b").await.unwrap();
    assert!(!transcript.exists() && h2.inner().peek_session_id("b").is_none() && !h2.pooled("b"));
    h.p.discard_ephemeral_session("never").await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

/// A kill ends an adopted turn nobody's send waits on.
#[tokio::test(flavor = "multi_thread")]
async fn a_kill_ends_an_adopted_turn() {
    let (h, t) = driven();
    h.kill("s", KillCause::Shutdown);
    assert_eq!(t.aborted(), [json!({ "end": "cancelled", "cause": "server-shutdown" })]);
}

/// `claude/call-billing`: identical usage of two calls, a new turn, no id.
#[tokio::test(flavor = "multi_thread")]
async fn billing_is_by_call_id_and_per_turn() {
    let usage = json!({ "input_tokens": 5, "output_tokens": 1 });
    let (h, t) = driven();
    for id in ["a", "b", "a"] {
        h.feed("s", call(id, &[], usage.clone()));
    }
    let unnamed = json!({ "type": "assistant", "message": { "content": [], "usage": usage } });
    h.feed("s", unnamed.clone());
    h.feed("s", unnamed);
    assert_eq!(t.count("onCallUsage"), 4);
    h.feed("s", result("ok"));
    let next = Tape::new();
    let _send = h.send("s", "again", &next);
    h.wrote("s", 1).await;
    h.feed("s", call("a", &[], usage));
    assert_eq!(next.count("onCallUsage"), 1);
}

/// `background-probes`: what the chat names while work runs.
#[tokio::test(flavor = "multi_thread")]
async fn the_background_detail_names_the_listed_tasks() {
    let h = H::new();
    h.stub("b");
    let listed = |tasks: Value| json!({ "type": "system", "subtype": "background_tasks_changed", "tasks": tasks });
    h.feed("b", listed(json!([{ "task_id": "a1", "task_type": "local_agent", "description": "Check build" }, { "task_id": "b2", "task_type": "local_bash", "description": "" }])));
    let detail = |h: &H| crate::api::ClaudeCode::background_work_detail(&h.p, "b");
    let found = detail(&h).unwrap();
    let names: Vec<_> = found["tasks"].as_array().unwrap().iter().map(|t| t["description"].clone()).collect();
    assert_eq!(names, [json!("Check build"), json!("local_bash")]);
    assert!(found["lastSignalAt"].is_i64());
    assert_eq!(h.p.background_session_keys(), ["b"]);
    assert_eq!(h.p.attention_background("b").count, 2);
    // Past the bound and only the wake left: named as work, with no task.
    h.pp("b", |pp| {
        let work = pp.background.as_mut().unwrap();
        work.last_signal_at = now() - 3 * 60 * 60_000;
        work.wake_queued_at = Some(now());
    });
    assert_eq!(h.p.background_state("b"), crate::api::BackgroundState::WakeQueued);
    assert_eq!(detail(&h).unwrap()["tasks"], json!([]));
}

/// Counts what a call written for four seconds puts on the wire, at the host's pace.
struct Pace(i64);

impl crate::ports::turn::InputHost for Pace {
    fn partial_args_emit_ms(&self) -> i64 {
        self.0
    }
    fn extract_partial_tool_args(&self, _: &str, buf: &str) -> Option<serde_json::Map<String, Value>> {
        let text = buf.strip_prefix("{\"command\":\"")?.trim_end_matches("\"}");
        (!text.is_empty()).then(|| serde_json::Map::from_iter([("command".to_owned(), text.into())]))
    }
    fn detect_user_input_request(&self, _: &str, _: &Value) -> Option<Value> {
        None
    }
    fn is_spawned_child_session(&self, _: &str) -> bool {
        false
    }
}

/// One delta every 20 ms for four seconds, then the end of the block: when each
/// update went out, and the characters of argument it carried.
fn written_for_four_seconds(pace: i64) -> Vec<(i64, usize)> {
    use crate::turn::partial_input::{handle_partial_stream_event, InputContext};
    let (host, tape) = (Pace(pace), Tape::new());
    let handler = sink(&tape);
    let mut pp = crate::turn::persistent_process::PersistentProcess::default();
    let key_of = |_: &crate::turn::persistent_process::PersistentProcess| None;
    let mut sent = Vec::new();
    let mut step = |at: i64, event: Value| {
        let ctx = InputContext { events: &super::super::adapters::Decoder, host: &host, session_key_of: &key_of, now: 1_000 + at };
        let before = tape.count("onToolArgsUpdate");
        handle_partial_stream_event(&mut pp, &json!({ "type": "stream_event", "event": event }), Some(&handler), ctx);
        if tape.count("onToolArgsUpdate") > before {
            let args = tape.all("onToolArgsUpdate").pop().expect("an update");
            sent.push((at, args[1]["command"].as_str().unwrap_or_default().len()));
        }
    };
    let delta = |chunk: &str| json!({ "type": "content_block_delta", "index": 1, "delta": { "type": "input_json_delta", "partial_json": chunk } });
    step(0, json!({ "type": "content_block_start", "index": 1, "content_block": { "type": "tool_use", "id": "t1", "name": "Bash" } }));
    step(0, delta("{\"command\":\""));
    for i in 1..200 {
        step(i * 20, delta("abcdefgh"));
    }
    step(4_000, delta("\"}"));
    step(4_001, json!({ "type": "content_block_stop", "index": 1 }));
    sent
}

// @covers CHAT-TOOL-19 CHAT-NTOOL-06
#[test]
fn a_call_being_written_is_sent_twice_a_second_with_its_first_and_last_words_at_once() {
    let (before, after) = (written_for_four_seconds(50), written_for_four_seconds(500));
    let chars = |sent: &[(i64, usize)]| sent.iter().map(|s| s.1).sum::<usize>();
    println!("pace 50: {} updates, {} chars; pace 500: {} updates, {} chars", before.len(), chars(&before), after.len(), chars(&after));
    // The first words do not wait for the pace.
    assert!(after[0].0 <= 100, "first words at {} ms", after[0].0);
    // Then at most two a second.
    let paced = &after[..after.len() - 1];
    assert!(paced.windows(2).all(|w| w[1].0 - w[0].0 >= 500), "{after:?}");
    // The whole command leaves with the end of the block, one millisecond after the last delta.
    assert_eq!(after.last(), Some(&(4_001, 199 * 8)), "{after:?}");
    assert!(after.len() <= 10, "{} updates", after.len());
}
