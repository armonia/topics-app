//! The cloud provider against a fake sessions API on loopback. With the base
//! moved, no real token is ever read and nothing leaves the machine.

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::{deps, sql, FakeHost, Heard, Scratch};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use topics_server_providers::api::{AbortReason, Provider, SendOptions};
use topics_server_remote_agents::adapter::Adapter;
use topics_server_remote_agents::cloud::creds::Endpoints;
use topics_server_remote_agents::cloud::session::Timings;
use topics_server_remote_agents::cloud::ClaudeCloudProvider;

/// `(request line, headers, body)` of everything received; `pages` served in order.
async fn fake_api(pages: Vec<Vec<Value>>) -> (String, Arc<Mutex<Vec<(String, String, String)>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let seen: Arc<Mutex<Vec<(String, String, String)>>> = Arc::default();
    let pages = Arc::new(Mutex::new(std::collections::VecDeque::from(pages)));
    let record = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let (record, pages) = (record.clone(), pages.clone());
            tokio::spawn(async move {
                let mut bytes = Vec::new();
                let mut chunk = [0u8; 4096];
                let (head, body) = loop {
                    let Ok(n) = stream.read(&mut chunk).await else { return };
                    if n == 0 {
                        return;
                    }
                    bytes.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&bytes).into_owned();
                    let Some((head, body)) = text.split_once("\r\n\r\n") else { continue };
                    let wanted = head
                        .lines()
                        .find_map(|l| l.to_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap()))
                        .unwrap_or(0);
                    if body.len() >= wanted {
                        break (head.to_string(), body.to_string());
                    }
                };
                let line = head.lines().next().unwrap_or("").to_string();
                record.lock().unwrap().push((line.clone(), head.to_lowercase(), body));
                let answer = if line.starts_with("GET /v1/environment_providers") {
                    json!({"environments": [{"environment_id": "env_x", "kind": "anthropic_cloud", "state": "active"}]})
                } else if line.starts_with("POST /v1/sessions ") {
                    json!({"id": "session_t"})
                } else if line.starts_with("GET /v1/sessions/session_t/events") {
                    let data = pages.lock().unwrap().pop_front().unwrap_or_default();
                    let last = data.last().map(|e: &Value| e["uuid"].clone()).unwrap_or(Value::Null);
                    json!({"data": data, "has_more": false, "last_id": last})
                } else {
                    json!({})
                };
                let answer = answer.to_string();
                let reply = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}", answer.len());
                let _ = stream.write_all(reply.as_bytes()).await;
            });
        }
    });
    (base, seen)
}

fn git_host() -> FakeHost {
    FakeHost {
        scripts: vec![
            (vec!["remote", "get-url"], 0, "git@github.com:o/r.git\n".into()),
            (vec!["rev-parse"], 0, "topic/x\n".into()),
            (vec!["ls-remote"], 0, "".into()),
            (vec!["symbolic-ref"], 0, "origin/trunk\n".into()),
        ],
        ..Default::default()
    }
}

async fn provider(scratch: &Scratch, pages: Vec<Vec<Value>>) -> (Adapter, Arc<Mutex<Vec<(String, String, String)>>>) {
    let (base, seen) = fake_api(pages).await;
    let endpoints = Arc::new(Endpoints::default());
    endpoints.set_api(Some(&base));
    let deps = deps(scratch, git_host());
    sql(scratch, &format!("INSERT INTO topics VALUES ('topic:1', '{}', NULL, NULL)", scratch.0.to_string_lossy()));
    let timings = Timings { poll: Duration::from_millis(10), stall: Duration::from_secs(20) };
    let provider = Adapter::new(Arc::new(ClaudeCloudProvider::new(None, Some("claude-code:sonnet".into()), endpoints, deps, timings)));
    provider.start();
    (provider, seen)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_turn_creates_the_session_streams_and_answers_permissions() {
    let scratch = Scratch::new("cloud-turn");
    let pages = vec![
        vec![
            json!({"type": "user", "uuid": "e0", "message": {"content": "the echo"}}),
            json!({"type": "assistant", "uuid": "a1", "message": {"content": [{"type": "text", "text": "ok"}, {"type": "tool_use", "id": "tu1", "name": "Bash", "input": {"command": "ls"}}]}}),
            json!({"type": "control_request", "uuid": "c1", "request_id": "q1", "request": {"subtype": "can_use_tool", "tool_name": "AskUserQuestion"}}),
        ],
        vec![
            json!({"type": "user", "uuid": "u1", "message": {"content": [{"type": "tool_result", "tool_use_id": "tu1", "content": [{"type": "text", "text": "a b"}]}]}}),
            json!({"type": "result", "uuid": "r1", "subtype": "success", "result": "ok", "duration_ms": 5}),
        ],
        // The second turn: the drain, then its events.
        vec![],
        vec![json!({"type": "result", "uuid": "r2", "subtype": "error_max_turns"})],
    ];
    let (provider, seen) = provider(&scratch, pages).await;
    let heard = Heard::default();
    let outcome = provider.send_chat("topic:1", "do it", heard.handler(), SendOptions::default()).await.unwrap();
    assert!(outcome.run_id.is_some());
    heard.wait("done").await;
    assert_eq!(heard.kinds(), ["textDelta", "toolStart", "toolResult", "done"]);
    assert_eq!(heard.all()[3]["message"]["durationMs"], 5.0);

    let requests = seen.lock().unwrap().clone();
    let create = requests.iter().find(|(line, _, _)| line.starts_with("POST /v1/sessions ")).unwrap();
    assert!(create.1.contains("authorization: bearer e2e-fake"));
    let body: Value = serde_json::from_str(&create.2).unwrap();
    assert_eq!(body["session_context"]["sources"][0], json!({"type": "git_repository", "url": "https://github.com/o/r", "revision": "trunk"}));
    assert_eq!(body["session_context"]["outcomes"][0]["git_info"]["branches"][0], "claude/chat-topic-1");
    assert_eq!(body["session_context"]["model"], "claude-sonnet-newest");
    assert!(requests.iter().any(|(_, _, b)| b.contains("set_permission_mode")));
    assert!(requests.iter().any(|(_, _, b)| b.contains(r#""behavior":"deny""#) && b.contains("q1")));

    let second = Heard::default();
    provider.send_chat("topic:1", "more", second.handler(), SendOptions::default()).await.unwrap();
    assert_eq!(second.wait("error").await["error"], "sessione cloud: turno finito con error_max_turns");
    let requests = seen.lock().unwrap().clone();
    assert_eq!(requests.iter().filter(|(line, _, _)| line.starts_with("POST /v1/sessions ")).count(), 1);
    assert!(requests.iter().any(|(line, _, _)| line.contains("after_id=r1")));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_ends_the_polling_and_a_chat_outside_github_is_told_why() {
    let scratch = Scratch::new("cloud-stop");
    let (provider, _) = provider(&scratch, vec![]).await;
    let heard = Heard::default();
    provider.send_chat("topic:1", "wait", heard.handler(), SendOptions::default()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    provider.abort("topic:1", None, AbortReason::User).await.unwrap();
    heard.wait("aborted").await;

    let other = Heard::default();
    let outcome = provider.send_chat("topic:none", "hi", other.handler(), SendOptions::default()).await.unwrap();
    assert!(outcome.run_id.is_none());
    assert!(other.wait("error").await["error"].as_str().unwrap().contains("origin su GitHub"));
    assert!(provider.complete(vec![], Default::default()).await.is_err());
    provider.stop().await;
}
