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
