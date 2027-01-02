//! The behaviour that must hold on the three systems, against fake endpoints on
//! 127.0.0.1. Equality with Bun is `parity.test.ts`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use topics_server_free_router::*;

/// A store kept in memory: the SQL one is held to Bun's by the parity test.
#[derive(Default)]
struct Memory(Mutex<Vec<(String, f64)>>);

impl FreeUsageStore for Memory {
    fn record(
        &self,
        channel: &str,
        usage: Option<TokenUsage>,
        estimate: f64,
        _: &str,
    ) -> Result<(), DbError> {
        let tokens = usage.map_or(estimate, |u| u.prompt_tokens + u.completion_tokens);
        self.0.lock().unwrap().push((channel.to_owned(), tokens));
        Ok(())
    }
    fn budget_take(
        &self,
        _: &FreeChannel,
        _: &Map<String, Value>,
        _: &str,
    ) -> Result<bool, DbError> {
        Ok(true)
    }
    fn rows(&self, _: &str) -> Result<HashMap<String, UsageRow>, DbError> {
        Ok(HashMap::new())
    }
}

struct Local {
    inner: HttpTransport,
    origin: String,
}

impl Transport for Local {
    fn post(
        &self,
        mut request: UpstreamRequest,
    ) -> BoxFuture<'_, Result<UpstreamResponse, TransportError>> {
        request.url = self.origin.clone();
        self.inner.post(request)
    }
}

/// Answers the n-th request with the n-th raw reply.
async fn upstream(replies: Vec<String>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}/", listener.local_addr().unwrap());
    tokio::spawn(async move {
        for reply in replies {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut piece = [0; 4096];
            // Headers and body: the body is a JSON object, so it ends with `}`.
            while !(request.windows(4).any(|w| w == b"\r\n\r\n") && request.ends_with(b"}")) {
                let n = socket.read(&mut piece).await.unwrap();
                if n == 0 {
                    break;
                }
                request.extend_from_slice(&piece[..n]);
            }
            socket.write_all(reply.as_bytes()).await.unwrap();
            socket.shutdown().await.ok();
        }
    });
    origin
}

fn reply(status: u16, body: &str) -> String {
    format!("HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
}

fn router(origin: String, clock: Arc<AtomicI64>, usage: Arc<Memory>) -> FreeRouter {
    FreeRouter::new(FreeRouterDeps {
        usage,
        credential: Arc::new(|name| Some(format!("key-{}", name.as_str()))),
        transport: Arc::new(Local {
            inner: HttpTransport::new().unwrap(),
            origin,
        }),
        now: Arc::new(move || clock.load(Ordering::SeqCst)),
        log: Arc::new(|_| {}),
    })
}

fn ask() -> Map<String, Value> {
    json!({ "model": "free-auto", "messages": [] })
        .as_object()
        .unwrap()
        .clone()
}

fn channel(response: &ChatResponse) -> &str {
    response
        .headers
        .iter()
        .find(|(k, _)| *k == "X-Free-Router-Channel")
        .map_or("", |(_, v)| v)
}

const OK: &str = r#"{"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4}}"#;

#[tokio::test]
async fn skips_a_channel_in_429_or_5xx_until_its_bench_ends() {
    let origin = upstream(vec![
        reply(429, ""),
        reply(503, ""),
        reply(200, OK),
        reply(200, OK),
        reply(200, OK),
    ])
    .await;
    let (clock, usage) = (Arc::new(AtomicI64::new(0)), Arc::new(Memory::default()));
    let router = router(origin, clock.clone(), usage.clone());

    let response = router.chat(&ask()).await.unwrap();
    assert_eq!(channel(&response), "amd-glm-5.3-flash");
    assert_eq!(response.body.collect().await.unwrap(), OK.as_bytes());
    assert_eq!(
        router.benched("gemini-3.8-flash"),
        Some(BenchReason::RateLimited)
    );
    assert_eq!(
        router.benched("amd-deepseek-v4.1-flash"),
        Some(BenchReason::ServerError)
    );
    assert_eq!(
        usage.0.lock().unwrap().as_slice(),
        [("amd-glm-5.3-flash".to_owned(), 7.0)]
    );

    assert_eq!(
        channel(&router.chat(&ask()).await.unwrap()),
        "amd-glm-5.3-flash"
    );
    clock.store(BenchReason::ServerError.millis() + 1, Ordering::SeqCst);
    assert_eq!(
        channel(&router.chat(&ask()).await.unwrap()),
        "amd-deepseek-v4.1-flash"
    );
}

/// @covers FREE-02
#[tokio::test]
async fn a_genuine_4xx_goes_back_and_every_channel_down_is_a_503() {
    let mut replies = vec![reply(422, "nope")];
    replies.extend((0..free_channels().len()).map(|_| reply(500, "")));
    let router = router(upstream(replies).await, Arc::default(), Arc::default());

    let response = router.chat(&ask()).await.unwrap();
    assert_eq!(response.status, 422);
    assert_eq!(
        response.body.collect().await.unwrap(),
        br#"{"error":{"message":"[gemini-3.8-flash] nope"}}"#
    );
    let response = router.chat(&ask()).await.unwrap();
    assert_eq!(response.status, 503);
    let body = String::from_utf8(response.body.collect().await.unwrap()).unwrap();
    assert!(
        free_channels().iter().all(|c| body.contains(c.id.as_ref())),
        "{body}"
    );
}

#[tokio::test]
async fn a_stream_that_breaks_is_counted_and_not_retried() {
    let cut =
        "HTTP/1.1 200 X\r\nContent-Length: 100\r\nConnection: close\r\n\r\ndata: 1\n\n".to_owned();
    let usage = Arc::new(Memory::default());
    let router = router(upstream(vec![cut]).await, Arc::default(), usage.clone());
    let response = router.chat(&ask()).await.unwrap();
    assert_eq!(channel(&response), "gemini-3.8-flash");
    assert!(response.body.collect().await.is_err());
    assert_eq!(usage.0.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_member_of_the_js_object_prototype_is_an_error_not_a_panic() {
    let router = router(upstream(Vec::new()).await, Arc::default(), Arc::default());
    let body = json!({ "model": "constructor/x" })
        .as_object()
        .unwrap()
        .clone();
    let answer = router.chat(&body);
    fn sendable(_: &impl Send) {}
    sendable(&answer);
    assert!(matches!(answer.await, Err(ChatError::NoProviderBase)));
}

#[tokio::test]
async fn a_stream_that_keeps_talking_is_not_held_for_its_first_block() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}/", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let _ = socket.read(&mut [0; 4096]).await;
        let head = b"HTTP/1.1 200 X\r\nTransfer-Encoding: chunked\r\n\r\n";
        socket.write_all(head).await.unwrap();
        while socket.write_all(b"1\r\na\r\n").await.is_ok() {
            tokio::task::yield_now().await;
        }
    });
    let router = router(origin, Arc::default(), Arc::default());
    let body = ask();
    let patience = std::time::Duration::from_secs(5);
    let response = tokio::time::timeout(patience, router.chat(&body)).await;
    assert_eq!(channel(&response.unwrap().unwrap()), "gemini-3.8-flash");
}

#[test]
fn a_damaged_key_file_reads_as_no_keys() {
    let dir = std::env::temp_dir().join(format!("free-router-keys-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join(KEYS_FILE), "{broken").unwrap();
    assert!(read_free_credentials(&dir).is_empty());
    let entries = json!({ "groq": " g ", "other": "x" })
        .as_object()
        .unwrap()
        .clone();
    assert_eq!(
        save_free_credentials(&entries, &dir).unwrap(),
        [CredentialName::Groq]
    );
    assert_eq!(read_free_credentials(&dir).get("groq"), Some(&json!("g")));
    std::fs::remove_dir_all(&dir).unwrap();
    assert!(read_env_file_value(Path::new("does/not/exist"), "A").is_none());
}

#[test]
fn dates_and_usage_do_not_panic_on_hostile_input() {
    assert_eq!(utc_day(0).as_deref(), Some("1970-01-01"));
    assert_eq!(utc_day(i64::MIN), None);
    for data in [
        &b"\xff\xfe"[..],
        b"data: {",
        br#"{"usage":[1]}"#,
        br#""\ud800"#,
    ] {
        assert_eq!(extract_usage(data), None);
    }
}
