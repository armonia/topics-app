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

/// BGVIS-08: a dev server left on does not keep its chat «in progress».
#[tokio::test(flavor = "multi_thread")]
async fn a_shell_that_opened_a_port_is_not_work_of_its_chat() {
    use topics_server_attention::api::{topic_subject, AttentionStore, TaskMap};
    use topics_server_fleet::api::commands::NewShell;
    let (_at, app) = built("server-task").await;
    let fleet = app.services.get::<Installed>().0.clone();
    let id = fleet.commands.register_background_shell(NewShell {
        session_key: "topic:t".into(), topic_id: Some("t".into()), shell_id: "bg1".into(),
        command: "serve".into(), cwd: "/tmp".into(), owner_pid: None, output_path: None,
    });
    let store = app.services.get::<std::sync::Mutex<AttentionStore>>();
    let held = || {
        let mut tasks = TaskMap::new();
        tasks.insert("bg1".into(), json!({ "kind": "shell" }));
        let mut store = store.lock().unwrap();
        store.set_background_tasks(&topic_subject("t"), &tasks);
        store.get_attention(&topic_subject("t"))["background"].as_array().map_or(0, Vec::len)
    };
    assert_eq!(tokio::task::block_in_place(held), 1, "a shell with no port is work");
    let port = serde_json::from_value(json!({ "host": "127.0.0.1", "port": 4000 })).unwrap();
    super::host::guard(&fleet.host.listen).insert(id, vec![port]);
    assert_eq!(tokio::task::block_in_place(held), 0, "a server is not");
}

/// The panel asks for ports every 15 seconds: opening it wakes the detector, staying open does not.
///
/// @covers PROC-PANEL-01
#[tokio::test(flavor = "multi_thread")]
async fn the_panel_wakes_the_detector_when_it_opens_not_at_every_request() {
    let (_at, app) = built("panel-opens").await;
    let fleet = app.services.get::<Installed>().0.clone();
    let woken = || async { tokio::time::timeout(Duration::from_millis(50), fleet.detect_now.notified()).await.is_ok() };
    ask(&app, "GET", "/api/scripts", json!({}), false).await;
    assert!(!woken().await, "a list without ports is not the panel");
    let (status, _) = ask(&app, "GET", "/api/scripts?ports=1", json!({}), false).await;
    assert_eq!(status, 200);
    assert!(woken().await, "the panel opens");
    ask(&app, "GET", "/api/scripts?ports=1", json!({}), false).await;
    assert!(!woken().await, "the same panel asks again");

    let opened = topics_server_core::js::now_ms();
    for round in 1..=8 {
        fleet.panel_asked(opened + round * 15_000);
        assert!(!woken().await, "still open at its round {round}");
    }
    fleet.panel_asked(opened + 8 * 15_000 + 60_000);
    assert!(woken().await, "closed for a minute, then opened again");
}
