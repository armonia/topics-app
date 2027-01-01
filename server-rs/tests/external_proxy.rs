//! The proxy of the Claude sessions opened outside Topics: a real client through
//! it, with fake engine and fake Anthropic on the loopback.

use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::http::{HeaderMap, Uri};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use topics_server_rs::external_proxy::{self as proxy, targets, Options, Running};

struct Home(std::path::PathBuf);

impl Home {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("topics-extproxy-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Answers every request with its own name, path, authorization and body.
async fn fake(name: &'static str, delay: Duration, hits: Arc<AtomicUsize>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let app = axum::Router::new().fallback(move |uri: Uri, headers: HeaderMap, body: Bytes| {
        let hits = hits.clone();
        async move {
            if uri.path() == "/health" {
                return "ok".to_string();
            }
            hits.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(delay).await;
            let auth = headers.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or("-");
            format!("{name} {uri} {auth} {}", String::from_utf8_lossy(&body))
        }
    });
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    base
}

fn options(engine: String, upstream: String) -> Options {
    Options {
        messages_url: Arc::new(move || format!("{engine}/v1/messages")),
        upstream_base: upstream,
        silence: Duration::from_millis(200),
        health: Duration::from_millis(500),
        ..Options::production(0)
    }
}

/// A client that sends everything through the proxy and trusts the CA of `home`.
fn client(home: &Path, running: &Running) -> reqwest::Client {
    let ca = std::fs::read(home.join("external-proxy-ca/ca.pem")).unwrap();
    reqwest::Client::builder()
        .proxy(reqwest::Proxy::all(format!("http://127.0.0.1:{}", running.port)).unwrap())
        .add_root_certificate(reqwest::Certificate::from_pem(&ca).unwrap())
        .http1_only()
        .timeout(Duration::from_secs(20))
        .build()
        .unwrap()
}

async fn post(client: &reqwest::Client, path: &str) -> String {
    let url = format!("https://api.anthropic.com{path}");
    client.post(url).header("authorization", "Bearer mine").body("hi").send().await.unwrap().text().await.unwrap()
}

/// @covers RUSTSRV-30
#[tokio::test(flavor = "multi_thread")]
async fn messages_go_to_the_engine_and_the_rest_to_anthropic() {
    let home = Home::new("route");
    let hits = Arc::new(AtomicUsize::new(0));
    let engine = fake("engine", Duration::ZERO, hits.clone()).await;
    let upstream = fake("anthropic", Duration::ZERO, hits.clone()).await;
    let running = proxy::start(&home.0, options(engine, upstream), |_| async { true }).await.unwrap();
    let client = client(&home.0, &running);
    assert_eq!(post(&client, "/v1/messages?beta=true").await, "engine /v1/messages?beta=true Bearer mine hi");
    assert_eq!(post(&client, "/v1/messages/count_tokens").await, "engine /v1/messages/count_tokens Bearer mine hi");
    assert_eq!(post(&client, "/api/oauth/profile").await, "anthropic /api/oauth/profile Bearer mine hi");
}

/// @covers EXTPROXY-01
/// @covers RUSTSRV-30
#[tokio::test(flavor = "multi_thread")]
async fn a_dead_engine_fails_open_and_a_slow_one_is_waited_for() {
    let home = Home::new("failopen");
    let upstream_hits = Arc::new(AtomicUsize::new(0));
    let upstream = fake("anthropic", Duration::ZERO, upstream_hits.clone()).await;
    let dead = proxy::start(&home.0, options("http://127.0.0.1:9".into(), upstream.clone()), |_| async { true }).await.unwrap();
    assert_eq!(post(&client(&home.0, &dead), "/v1/messages").await, "anthropic /v1/messages Bearer mine hi");
    drop(dead);

    let engine_hits = Arc::new(AtomicUsize::new(0));
    let slow = fake("engine", Duration::from_millis(1200), engine_hits.clone()).await;
    let running = proxy::start(&home.0, options(slow, upstream), |_| async { true }).await.unwrap();
    assert_eq!(post(&client(&home.0, &running), "/v1/messages").await, "engine /v1/messages Bearer mine hi");
    assert_eq!((engine_hits.load(Ordering::SeqCst), upstream_hits.load(Ordering::SeqCst)), (1, 1), "a slow answer is never sent twice");
}

/// @covers RUSTSRV-30
#[tokio::test(flavor = "multi_thread")]
async fn a_websocket_is_relayed_after_anthropic_accepts_it() {
    let home = Home::new("ws");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut head = [0u8; 4096];
        let n = stream.read(&mut head).await.unwrap();
        assert!(String::from_utf8_lossy(&head[..n]).starts_with("GET /socket?a=1 "));
        stream.write_all(b"HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n").await.unwrap();
        let (mut reading, mut writing) = stream.split();
        let _ = tokio::io::copy(&mut reading, &mut writing).await;
    });
    let running = proxy::start(&home.0, options("http://127.0.0.1:9".into(), upstream), |_| async { true }).await.unwrap();
    let request = client(&home.0, &running).get("https://api.anthropic.com/socket?a=1").header("connection", "Upgrade").header("upgrade", "websocket");
    let answer = request.send().await.unwrap();
    assert_eq!(answer.status(), 101);
    let mut socket = answer.upgrade().await.unwrap();
    socket.write_all(b"\x81\x05hello").await.unwrap();
    let mut echoed = [0u8; 7];
    socket.read_exact(&mut echoed).await.unwrap();
    assert_eq!(&echoed, b"\x81\x05hello");
}

async fn first_line(port: u16, request: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut answer = [0u8; 256];
    let n = tokio::time::timeout(Duration::from_secs(20), stream.read(&mut answer)).await.unwrap().unwrap();
    String::from_utf8_lossy(&answer[..n]).lines().next().unwrap_or_default().to_string()
}

/// @covers RUSTSRV-30
#[tokio::test(flavor = "multi_thread")]
async fn this_machine_and_private_networks_are_not_tunnelled() {
    let home = Home::new("refuse");
    let running = proxy::start(&home.0, options("http://127.0.0.1:9".into(), "http://127.0.0.1:9".into()), |_| async { true }).await.unwrap();
    let own = targets::interface_addresses();
    let mut refused: Vec<String> = ["127.0.0.1", "localhost", "10.1.2.3", "100.100.1.1", "192.168.1.1", "[::1]", "[::ffff:127.0.0.1]", "box.ts.net", "0.0.0.0"].map(String::from).into();
    refused.extend(own.iter().filter(|a| a.is_ipv4()).map(ToString::to_string));
    for host in refused {
        let line = first_line(running.port, &format!("CONNECT {host}:443 HTTP/1.1\r\n\r\n")).await;
        assert!(line.contains(" 403 "), "{host}: {line}");
    }
    let line = first_line(running.port, "GET http://10.1.2.3/ HTTP/1.1\r\nHost: 10.1.2.3\r\n\r\n").await;
    assert!(line.contains(" 403 "), "{line}");
    let public = "203.0.113.7".parse().unwrap();
    assert!(!targets::is_local_or_private(public, &own));
    assert!(targets::is_local_or_private(public, &[public]), "an address of an interface is this machine");

    // A plain request to the loopback is the one exception: the MCP gateway.
    let gateway = fake("gateway", Duration::ZERO, Arc::default()).await;
    let line = first_line(running.port, &format!("GET {gateway}/mcp HTTP/1.1\r\nHost: x\r\n\r\n")).await;
    assert!(line.contains(" 200 "), "{line}");
}

/// @covers RUSTSRV-30
#[tokio::test(flavor = "multi_thread")]
async fn an_untrusted_ca_only_tunnels_and_the_ca_is_never_rebuilt() {
    let home = Home::new("untrusted");
    let state = home.0.join("external-proxy.json");
    let read = || serde_json::from_slice::<serde_json::Value>(&std::fs::read(&state).unwrap()).unwrap();
    let nowhere = || options("http://127.0.0.1:9".into(), "http://127.0.0.1:9".into());
    let running = proxy::start(&home.0, nowhere(), |_| async { false }).await.unwrap();
    assert_eq!((read()["intercepting"].as_bool(), read()["caTrusted"].as_bool()), (Some(false), Some(false)));
    assert_eq!(read()["port"], running.port);
    let ca = std::fs::read(home.0.join("external-proxy-ca/ca.pem")).unwrap();
    drop(running);
    assert!(!state.exists(), "the state file goes with the proxy");
    let _again = proxy::start(&home.0, nowhere(), |_| async { true }).await.unwrap();
    assert_eq!(read()["intercepting"], true);
    assert_eq!(std::fs::read(home.0.join("external-proxy-ca/ca.pem")).unwrap(), ca, "a new CA would lose the trust the person gave");
}
