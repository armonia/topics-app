//! A pane's heavy answer over a real socket: the message limit lives in the
//! upgrade, which no test over channels goes through.

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;
use topics_server_core::{Bun, Caller, Ctx, Db, Events};

use super::serve::{router, MAX_MESSAGE_BYTES};
use super::tests::setup;

/// Serves the pane socket, answers one `browser_screenshot` with `bytes` of
/// image, and returns what the agent got and whether the pane is still there.
async fn screenshot_of(bytes: usize) -> (Value, bool) {
    let (hub, _) = setup();
    let home = std::env::temp_dir();
    let bun = Bun::new(1, "test");
    let ctx = Ctx { db: Db::new(None, []), home: home.clone(), data_dir: home, caller: Caller::unknown(), events: Events::new(bun.clone()), bun };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/ws/browser/c?executor=1", listener.local_addr().unwrap());
    let app = router(hub.clone()).with_state(ctx);
    tokio::spawn(async move { axum::serve(listener, app).await });

    let (mut pane, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    pane.send(Message::text(json!({ "type": "register_native_executor" }).to_string())).await.unwrap();
    while !hub.delegates().is_delegated("c") {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let delegates = hub.delegates().clone();
    let asked = tokio::spawn(async move { delegates.delegate_op("c", "browser_screenshot", json!({})).await });
    let op = loop {
        let frame = pane.next().await.expect("the pane is asked").unwrap();
        let Ok(text) = frame.to_text() else { continue };
        let frame: Value = serde_json::from_str(text).unwrap_or_default();
        if frame["type"] == "browser_op" {
            break frame["opId"].clone();
        }
    };
    let answer = json!({ "type": "browser_op_result", "opId": op, "result": { "base64": "A".repeat(bytes) } });
    // Over the limit the server hangs up before it has read it all.
    let _ = pane.send(Message::text(answer.to_string())).await;
    let got = asked.await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    let attached = hub.delegates().is_delegated("c");
    (got, attached)
}

/// @covers NATDEL-08
#[tokio::test]
async fn a_three_megabyte_screenshot_arrives_whole_and_the_pane_stays() {
    let bytes = 3 * 1024 * 1024;
    let (got, attached) = screenshot_of(bytes).await;
    assert_eq!(got["base64"].as_str().map(str::len), Some(bytes), "{}", got["error"]);
    assert!(attached);
}

/// @covers NATDEL-08
#[tokio::test]
async fn an_answer_over_the_limit_says_so() {
    let (got, _) = screenshot_of(MAX_MESSAGE_BYTES).await;
    assert!(got["error"].as_str().is_some_and(|e| e.contains("over the 32 MB limit")), "{}", got["error"]);
}
