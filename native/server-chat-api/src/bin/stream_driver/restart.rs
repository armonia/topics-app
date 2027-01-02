//! A turn driven through the seam, cut by a server restart halfway and taken up
//! again: every piece of the answer is on the row, once.

use super::*;
use topics_server_chat_api::api::{drive_turn, DriveEnd, SendMode, SendPlan, TurnMessage, TurnScope};
use topics_server_chat_api::intake::fake::FakePort;
use tokio::sync::{mpsc, oneshot};

const PIECES: [&str; 14] = ["p0 ", "p1 ", "p2 ", "p3 ", "p4 ", "p5 ", "p6 ", "p7 ", "p8 ", "p9 ", "p10 ", "p11 ", "p12 ", "p13 "];

fn fake(cfg: Value) -> Arc<Fake> {
    Arc::new(Fake { cfg, world: Mutex::new(World { now: START, ..World::default() }) })
}

fn input(reattach: bool) -> TurnInput {
    TurnInput { session_key: "agent:main:t1".into(), body: json!({}), provider_name: "p".into(), is_reattach: reattach, ..TurnInput::default() }
}

fn plan() -> SendPlan {
    SendPlan { mode: SendMode::Send, user_content: json!("hi"), options: json!({}), rekey_from: None, marked_inline: false, sent_epoch: None }
}

fn text(piece: &str) -> TurnMessage {
    TurnMessage::Provider(ProviderEvent::TextDelta(piece.into()))
}

fn sse_text(fake: &Fake) -> String {
    fake.world()
        .sse
        .iter()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter_map(|v| v["choices"][0]["delta"]["content"].as_str().map(str::to_string))
        .collect()
}

#[tokio::test]
async fn a_shutdown_writes_every_piece_and_the_reattach_loses_none() {
    // The server goes down after the thirteenth piece: past the last periodic save.
    let first = fake(json!({}));
    let stream = ChatStream::start(first.clone(), input(false), Windows::default());
    let (tx, rx) = mpsc::unbounded_channel();
    for piece in &PIECES[..13] {
        tx.send(text(piece)).unwrap();
    }
    let (ack, acked) = oneshot::channel();
    tx.send(TurnMessage::Shutdown(ack)).unwrap();
    let port = FakePort::new(json!({}));
    drive_turn(stream, &port, TurnScope::default(), plan(), std::future::pending::<Option<DriveEnd>>(), rx).await;
    acked.await.unwrap();
    let saved = first.world().saved.clone().unwrap().0;
    assert_eq!(saved, PIECES[..13].concat());

    // The next server takes the same row up: the broker replays from the start, then goes on.
    let row = json!({ "content": saved, "blocksJson": json!([{ "kind": "text", "text": saved }]).to_string() });
    let second = fake(json!({ "reusedBody": true, "row": row }));
    let stream = ChatStream::start(second.clone(), input(true), Windows::default());
    let (tx, rx) = mpsc::unbounded_channel();
    for piece in PIECES {
        tx.send(text(piece)).unwrap();
    }
    tx.send(TurnMessage::Provider(ProviderEvent::Done(json!({})))).unwrap();
    drop(tx);
    let done = std::future::ready(Some(DriveEnd::Done { run_id: None, not_sent: false }));
    // Deferred work of the end is due only if the clock moves past it.
    let driven = drive_turn(stream, &port, TurnScope::default(), plan(), done, rx);
    let clock = async {
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
            second.world().now += 10;
        }
    };
    tokio::select! { () = driven => {}, () = clock => {} }

    assert_eq!(sse_text(&second), PIECES.concat());
    let world = second.world();
    let closed = world.log.iter().rev().find(|e| e["c"] == "updateMessage" && e["a"][1]["content"].is_string()).unwrap();
    assert_eq!(closed["a"][1]["content"], PIECES.concat());
    assert_eq!(world.sse.iter().filter(|l| *l == "[DONE]").count(), 1);
}

#[tokio::test]
async fn a_client_that_goes_away_does_not_stop_the_turn() {
    let fake = fake(json!({}));
    let stream = ChatStream::start(fake.clone(), input(false), Windows::default());
    let (tx, rx) = mpsc::unbounded_channel();
    tx.send(text(PIECES[0])).unwrap();
    tx.send(TurnMessage::ClientGone).unwrap();
    tx.send(text(PIECES[1])).unwrap();
    let (ack, _acked) = oneshot::channel();
    tx.send(TurnMessage::Shutdown(ack)).unwrap();
    drive_turn(stream, &FakePort::new(json!({})), TurnScope::default(), plan(), std::future::pending::<Option<DriveEnd>>(), rx).await;
    assert_eq!(sse_text(&fake), PIECES[0]);
    assert_eq!(fake.world().saved.clone().unwrap().0, PIECES[..2].concat());
}

#[tokio::test]
async fn a_send_that_fails_closes_the_stream_with_the_error_and_done() {
    let fake = fake(json!({}));
    let stream = ChatStream::start(fake.clone(), input(false), Windows::default());
    let (tx, rx) = mpsc::unbounded_channel::<TurnMessage>();
    drop(tx);
    let failed = std::future::ready(Some(DriveEnd::Failed("boom".into())));
    drive_turn(stream, &FakePort::new(json!({})), TurnScope::default(), plan(), failed, rx).await;
    let world = fake.world();
    assert!(world.sse.iter().any(|l| l.contains("\"end\":\"error\"")));
    assert_eq!(world.sse.iter().rev().take(2).collect::<Vec<_>>(), ["<closed>", "[DONE]"]);
}

/// A provider on a key of its own ends its turn right after asking for a tool: what the
/// browser answers later is on the row and in front of the person all the same.
///
/// @covers BROWSER-CHAT-04
#[tokio::test]
async fn a_tool_the_route_runs_answers_on_the_row_of_a_turn_already_closed() {
    let fake = fake(json!({}));
    let asked = TurnInput { provider_name: "openai".into(), topic: Some(json!({ "id": "t1" })), has_browser_service: true, ..input(false) };
    let stream = ChatStream::start(fake.clone(), asked, Windows::default());
    let (tx, rx) = mpsc::unbounded_channel();
    let args = json!({ "url": "https://example.com" });
    tx.send(TurnMessage::Provider(ProviderEvent::ToolStart { id: "call-1".into(), name: "browser_open".into(), args: Some(args.clone()) })).unwrap();
    tx.send(TurnMessage::Provider(ProviderEvent::Done(json!({})))).unwrap();
    // The clock of the turn runs on, so its deferred work is over long before the browser answers.
    let clock = async {
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
            fake.world().now += 100;
        }
    };
    let slow = async {
        while !fake.world().sse.iter().any(|l| l == "[DONE]") {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        let outcome = Ok(json!({ "url": "https://example.com/", "title": "Example" }));
        let _ = tx.send(TurnMessage::BrowserToolDone { id: "call-1".into(), name: "browser_open".into(), args, outcome });
        std::future::pending::<()>().await;
    };
    let done = std::future::ready(Some(DriveEnd::Done { run_id: None, not_sent: false }));
    let port = FakePort::new(json!({}));
    let driven = drive_turn(stream, &port, TurnScope::default(), plan(), done, rx);
    let late = tokio::time::sleep(std::time::Duration::from_secs(20));
    tokio::select! { () = driven => {}, () = clock => {}, () = slow => {}, () = late => panic!("the turn never ends") }

    let world = fake.world();
    let answers: Vec<&Value> = world.log.iter().filter(|e| e["c"] == "toolResult").map(|e| &e["a"][2]).collect();
    assert!(answers.last().is_some_and(|a| a.as_str().is_some_and(|a| a.contains("Example"))), "{answers:?}");
}
