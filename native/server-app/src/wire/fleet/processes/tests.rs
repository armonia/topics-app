//! The servers a chat started, as `GET /api/topics/streaming` lists them
//! (`services`, BGVIS-08): a real command that opens a real port.

use std::time::Duration;

use serde_json::{json, Value};
use topics_server_system_around::api::ServiceWatch;

use super::{loops, Installed};
use crate::wire::switch_on_tests::{ask, built};

#[tokio::test(flavor = "multi_thread")]
async fn a_server_a_chat_started_is_listed_with_its_address_and_how_it_ended() {
    let (_at, app) = built("services").await;
    let listen = "python3 -c 'import socket,time; s=socket.socket(); s.bind((\"127.0.0.1\",0)); s.listen(); time.sleep(120)'";
    let (status, started) = ask(&app, "POST", "/api/sessions/topic:t/commands/run", json!({ "command": listen, "wake": false }), false).await;
    assert_eq!(status, 200, "{started}");
    let services = || async { ask(&app, "GET", "/api/topics/streaming", json!({}), false).await.1["services"].clone() };
    assert_eq!(services().await, json!([]), "nothing is a server before its port is seen");

    let fleet = app.services.get::<Installed>().0.clone();
    let mut watch = ServiceWatch::new();
    let mut found = Value::Null;
    for _ in 0..100 {
        tokio::task::block_in_place(|| loops::watch_pass(&fleet, &mut watch));
        found = services().await;
        if found != json!([]) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let row = &found[0];
    assert_eq!((&row["topicId"], &row["sessionKey"]), (&json!("t"), &json!("topic:t")), "{found}");
    let service = &row["services"][0];
    assert_eq!(service["processId"], started["processId"]);
    assert_eq!(service["listen"][0]["host"], "127.0.0.1", "{found}");
    assert!(service["listen"][0]["port"].as_u64().is_some_and(|p| p > 0), "{found}");
    assert!(service["startedAt"].is_i64() && service["command"].as_str().is_some_and(|c| c.starts_with("python3")), "{found}");
    assert_eq!(service.get("ended"), None);

    let stop = format!("/api/sessions/topic:t/scripts/{}/stop", started["processId"].as_str().unwrap());
    let (status, body) = ask(&app, "POST", &stop, json!({}), false).await;
    assert_eq!(status, 200, "{body}");
    let mut ended = Value::Null;
    for _ in 0..100 {
        ended = services().await[0]["services"][0]["ended"].clone();
        if !ended.is_null() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!((&ended["stopped"], &ended["exitCode"]), (&json!(true), &Value::Null), "{ended}");
}
