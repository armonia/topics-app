//! The connection to the model closes halfway through an answer, in the real turn host:
//! fewer bytes than announced, so the error is the one of `reqwest` on a truncated body.

use std::time::Duration;

use super::stall::{bench, Bench};
use super::*;

const LOST: &str = "stream dropped: error decoding response body";

/// Numbered pieces: one missing, out of order or come twice is seen.
fn pieces(numbers: std::ops::Range<u32>) -> String {
    numbers.map(|n| format!("<{n:03}>")).collect()
}

/// A whole answer that says those pieces, one delta each.
fn saying(numbers: std::ops::Range<u32>) -> String {
    let mut events = vec![
        json!({"type":"message_start","message":{"usage":{"input_tokens":1}}}),
        json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
    ];
    events.extend(numbers.map(|n| json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":format!("<{n:03}>")}})));
    events.push(json!({"type":"content_block_stop","index":0}));
    events.push(json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}));
    events.push(json!({"type":"message_stop"}));
    sse(&events)
}

/// The connection closes in the middle of the event that carries `mark`.
fn cut_at(body: String, mark: &str) -> Served {
    let sent = body.find(mark).unwrap();
    Served { body, sent }
}

/// Forty pieces of five characters, then nothing.
fn cut_after_two_hundred() -> Served {
    cut_at(saying(1..81), "<041>")
}

fn call(command: &str) -> String {
    answer(&[("bash", json!({ "command": command }))])
}

fn ran(bench: &Bench) -> String {
    std::fs::read_to_string(bench.base.join("work/ran")).unwrap_or_default()
}

/// @covers STREAMDROP-01
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_answer_cut_halfway_goes_on_from_there_and_nothing_comes_twice() {
    let _machine = MACHINE.lock().await;
    let (url, asked) = served(vec![cut_after_two_hundred(), saying(41..81).into()]).await;
    let bench = bench("cut-answer", &url).await;
    let end = bench.turn().await;
    assert_eq!(end["end"], "end_turn", "{end}");
    assert_eq!(bench.answer(), (pieces(1..81), false));

    let asked = asked.lock().unwrap();
    assert_eq!(asked.len(), 2);
    let [.., said, go_on] = asked[1].as_array().unwrap().as_slice() else { panic!("{}", asked[1]) };
    assert_eq!((&said["role"], &said["content"][0]["text"]), (&json!("assistant"), &json!(pieces(1..41))));
    assert!(go_on["role"] == "user" && go_on.to_string().contains("without repeating any of it"), "{go_on}");
}

/// @covers STREAMDROP-02
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_tool_that_already_ran_is_not_run_again_by_the_drop_after_it() {
    let _machine = MACHINE.lock().await;
    let (url, asked) = served(vec![call("echo once >> ran").into(), cut_after_two_hundred(), saying(41..81).into()]).await;
    let bench = bench("cut-after-tool", &url).await;
    let end = bench.turn().await;
    assert_eq!(end["end"], "end_turn", "{end}");
    assert_eq!(ran(&bench), "once\n");
    assert!(bench.answer().0.ends_with(&pieces(1..81)), "{:?}", bench.answer());
    assert_eq!(asked.lock().unwrap()[2].to_string().matches("\"tool_result\"").count(), 1);
}

/// A reasoning block with half its signature and a call with half its arguments: the API
/// refuses both, and neither goes back to it.
/// @covers STREAMDROP-02
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_cut_while_it_was_written_is_asked_again_and_runs_once() {
    let _machine = MACHINE.lock().await;
    let thinking = sse(&[
        json!({"type":"message_start","message":{"usage":{"input_tokens":1}}}),
        json!({"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"let me see"}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"half"}}),
        json!({"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"cut","name":"bash","input":{}}}),
        json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"command\":\"echo on"}}),
        json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"LOST"}}),
    ]);
    let (url, asked) = served(vec![cut_at(thinking, "LOST"), call("echo once >> ran").into(), answer(&[]).into()]).await;
    let bench = bench("cut-call", &url).await;
    let end = bench.turn().await;
    assert_eq!(end["end"], "end_turn", "{end}");
    assert_eq!(ran(&bench), "once\n");
    let asked = asked.lock().unwrap();
    assert_eq!(asked.len(), 3);
    let again = asked[1].to_string();
    assert!(!again.contains("tool_use") && !again.contains("thinking"), "{again}");
}

/// @covers STREAMDROP-03
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn three_drops_in_a_row_end_the_turn_with_the_error() {
    let _machine = MACHINE.lock().await;
    let cut = |from: u32| cut_at(saying(from..from + 9), &format!("<{:03}>", from + 5));
    let (url, asked) = served(vec![cut(1), cut(6), cut(11), saying(16..20).into()]).await;
    let bench = bench("cut-thrice", &url).await;
    let end = bench.turn().await;
    assert_eq!(end["end"], "error", "{end}");
    assert!(end["detail"].as_str().is_some_and(|d| d.contains(LOST)), "{end}");
    assert_eq!(asked.lock().unwrap().len(), 3);
    assert!(bench.answer().0.starts_with(&pieces(1..16)), "what was said stays, once: {:?}", bench.answer());
}

/// @covers STREAMDROP-03
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_while_it_waits_to_go_on_ends_the_turn() {
    let _machine = MACHINE.lock().await;
    let (url, asked) = served(vec![cut_at(saying(1..9), "<003>"), cut_at(saying(3..9), "<005>"), saying(5..9).into()]).await;
    let bench = bench("cut-stop", &url).await;
    let stop = async {
        let second = async {
            while asked.lock().unwrap().len() < 2 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(20), second).await.expect("the turn did not go on after the first drop");
        // The second wait lasts 750 ms at least.
        tokio::time::sleep(Duration::from_millis(150)).await;
        crate::wire::chat_api::turn::stop_for_person(&bench.app, "topic:s").await;
    };
    let (end, ()) = tokio::join!(bench.turn(), stop);
    assert_eq!(end["end"], "cancelled", "{end}");
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert_eq!(asked.lock().unwrap().len(), 2, "a stopped turn asked again");
    assert!(!bench.answer().0.contains("<005>"), "{:?}", bench.answer());
}

/// @covers STREAMDROP-01
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_drop_before_the_first_word_is_a_plain_retry() {
    let _machine = MACHINE.lock().await;
    let (url, asked) = served(vec![cut_at(saying(1..5), "content_block_start"), saying(1..5).into()]).await;
    let bench = bench("cut-first", &url).await;
    let end = bench.turn().await;
    assert_eq!(end["end"], "end_turn", "{end}");
    assert_eq!(bench.answer(), (pieces(1..5), false));
    let asked = asked.lock().unwrap();
    assert_eq!((asked.len(), &asked[0]), (2, &asked[1]), "the same question, asked again");
}
