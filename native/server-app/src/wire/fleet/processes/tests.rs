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

/// The command ended, its row left a list full of rows that owe a wake, and who waited read «running» until the
/// time ran out, with the log cut where it was.
/// @covers CMDRUN-08
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wait_returns_when_its_command_ends_even_out_of_the_list() {
    use topics_server_fleet::api::commands::{CommandMeta, Commands, ScriptProcess};
    let (_at, app) = built("wait-dropped").await;
    let commands = app.services.get::<Commands>();
    for i in 0..10 {
        let id = format!("owed{i}");
        let cmd = CommandMeta { session_key: "topic:other".into(), topic_id: Some("other".into()), wake: true, ..Default::default() };
        commands.insert_running(ScriptProcess { process_id: id.clone(), script_name: id.clone(), started_at: "2026-01-01T00:00:00.000Z".into(), cmd: Some(cmd), ..Default::default() });
        commands.add_to_recent(&id);
    }
    let log = std::env::temp_dir().join(format!("followed-{}.log", std::process::id()));
    let file = log.display();
    let command = format!("(echo first; sleep 2; echo last) > {file} 2>&1; tail -1 {file}; echo over");
    let (status, started) = ask(&app, "POST", "/api/sessions/topic:t/commands/run", json!({ "command": command, "wake": false }), false).await;
    assert_eq!(status, 200, "{started}");
    let began = std::time::Instant::now();
    let path = format!("/api/sessions/topic:t/scripts/{}/wait?timeout_ms=20000", started["processId"].as_str().unwrap());
    let (_, body) = ask(&app, "GET", &path, Value::Null, false).await;
    let _ = std::fs::remove_file(&log);
    assert!(began.elapsed() < Duration::from_secs(7), "{:?}: {body}", began.elapsed());
    assert_eq!((&body["status"], &body["exitCode"]), (&json!("done"), &json!(0)), "{body}");
    assert!(body["output"].to_string().contains("over"), "{body}");
}
