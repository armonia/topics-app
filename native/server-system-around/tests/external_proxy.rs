//! The proxy for Claude Code sessions outside Topics, over real sockets: the
//! cases of `server/services/external-proxy*.test.ts`. The fakes (engine,
//! Anthropic) are plain HTTP on the loopback; the client speaks TLS to the
//! proxy and trusts only the CA the proxy made.
//!
//! @covers EXTPROXY-01

use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::http::{Request, Response, StatusCode};
use futures_util::{SinkExt, StreamExt};
use http_body_util::BodyExt;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_rustls::client::TlsStream;
use tokio_rustls::rustls::pki_types::{pem::PemObject, CertificateDer, ServerName};
use tokio_rustls::rustls::{ClientConfig, RootCertStore};
use tokio_rustls::TlsConnector;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;
use topics_server_system_around::security::external_proxy::{self as proxy, ca, ExternalProxy, Options};

// ---- fixtures ----

struct Temp(PathBuf);

impl Temp {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!("external-proxy-{}-{}", std::process::id(), NEXT.fetch_add(1, SeqCst)));
        std::fs::create_dir_all(&dir).unwrap();
        Temp(dir)
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Clone, Debug)]
struct Seen {
    method: String,
    path: String,
    authorization: String,
    body: Vec<u8>,
}

#[derive(Clone, Copy)]
enum Behaviour {
    Answer(&'static str),
    /// Never answers, neither the call nor /health.
    Mute,
    /// Answers the call late, /health at once.
    Slow(u64),
    /// Three SSE pieces, 150 ms apart.
    Sse,
    Redirect,
}

struct Fake {
    port: u16,
    seen: Arc<Mutex<Vec<Seen>>>,
}

impl Fake {
    fn seen(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }
}

async fn fake(behaviour: Behaviour) -> Fake {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen: Arc<Mutex<Vec<Seen>>> = Arc::default();
    let kept = seen.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let kept = kept.clone();
            tokio::spawn(async move {
                let service = service_fn(move |request: Request<hyper::body::Incoming>| {
                    let kept = kept.clone();
                    async move {
                        let (parts, body) = request.into_parts();
                        let path = parts.uri.path_and_query().map(|p| p.to_string()).unwrap_or_default();
                        let authorization = parts.headers.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
                        let body = body.collect().await.map(|b| b.to_bytes().to_vec()).unwrap_or_default();
                        kept.lock().unwrap().push(Seen { method: parts.method.to_string(), path: path.clone(), authorization, body });
                        let health = path == "/health";
                        let text = |s: &'static str| Response::new(Body::from(s));
                        Ok::<_, Infallible>(match behaviour {
                            Behaviour::Answer(said) => text(said),
                            Behaviour::Mute => std::future::pending().await,
                            Behaviour::Slow(_) if health => text("ok"),
                            Behaviour::Slow(ms) => {
                                tokio::time::sleep(Duration::from_millis(ms)).await;
                                text("late")
                            }
                            Behaviour::Sse => {
                                let (tx, rx) = mpsc::channel::<Result<Bytes, Infallible>>(1);
                                tokio::spawn(async move {
                                    for n in 0..3 {
                                        let _ = tx.send(Ok(Bytes::from(format!("data: {n}\n\n")))).await;
                                        tokio::time::sleep(Duration::from_millis(150)).await;
                                    }
                                });
                                let stream = futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|item| (item, rx)) });
                                Response::new(Body::from_stream(stream))
                            }
                            Behaviour::Redirect if health => {
                                let mut response = Response::new(Body::empty());
                                *response.status_mut() = StatusCode::FOUND;
                                response.headers_mut().insert("location", "/elsewhere".parse().unwrap());
                                response
                            }
                            Behaviour::Redirect => std::future::pending().await,
                        })
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(stream), service).await;
            });
        }
    });
    Fake { port, seen }
}

async fn closed_port() -> u16 {
    TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap().port()
}

struct Bench {
    proxy: ExternalProxy,
    ca_pem: Vec<u8>,
    log: Arc<Mutex<Vec<String>>>,
    _home: Temp,
}

impl Bench {
    fn logged(&self, event: &str) -> bool {
        self.log.lock().unwrap().iter().any(|line| line.starts_with(event))
    }
}

async fn bench(engine: u16, upstream: u16, adjust: impl FnOnce(&mut Options)) -> Bench {
    let home = Temp::new();
    let leaf = ca::ensure_leaf(&ca::ca_dir(&home.0)).expect("openssl makes the CA");
    let ca_pem = std::fs::read(&leaf.ca_certificate).unwrap();
    let log: Arc<Mutex<Vec<String>>> = Arc::default();
    let kept = log.clone();
    let mut options = Options::new(0, Arc::new(move || format!("http://127.0.0.1:{engine}/v1/messages")));
    options.upstream_base = format!("http://127.0.0.1:{upstream}");
    options.tls = Some((leaf.cert_pem, leaf.key_pem));
    options.log = Arc::new(move |event, fields| kept.lock().unwrap().push(format!("{event} {fields:?}")));
    adjust(&mut options);
    let proxy = proxy::start(options).await.unwrap();
    Bench { proxy, ca_pem, log, _home: home }
}

/// The head the proxy answers, leaving the stream right after it.
async fn head_of(stream: &mut TcpStream) -> String {
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") && stream.read(&mut byte).await.unwrap_or(0) == 1 {
        head.push(byte[0]);
    }
    String::from_utf8_lossy(&head).into_owned()
}

async fn connect_to(port: u16, authority: &str) -> (TcpStream, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(format!("CONNECT {authority} HTTP/1.1\r\nhost: {authority}\r\n\r\n").as_bytes()).await.unwrap();
    let head = head_of(&mut stream).await;
    (stream, head)
}

async fn tls(bench: &Bench) -> TlsStream<TcpStream> {
    let (stream, head) = connect_to(bench.proxy.port, "api.anthropic.com:443").await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    let mut roots = RootCertStore::empty();
    for certificate in CertificateDer::pem_slice_iter(&bench.ca_pem) {
        roots.add(certificate.unwrap()).unwrap();
    }
    let config = ClientConfig::builder_with_provider(Arc::new(tokio_rustls::rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    TlsConnector::from(Arc::new(config)).connect(ServerName::try_from("api.anthropic.com").unwrap(), stream).await.expect("the leaf is trusted")
}

async fn send(bench: &Bench, method: &str, path: &str, body: Vec<u8>) -> Response<hyper::body::Incoming> {
    let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(tls(bench).await)).await.unwrap();
    tokio::spawn(connection);
    let request = Request::builder()
        .method(method)
        .uri(path)
        .header("host", "api.anthropic.com")
        .header("authorization", "Bearer app-token")
        .body(Body::from(body))
        .unwrap();
    sender.send_request(request).await.unwrap()
}

async fn text(response: Response<hyper::body::Incoming>) -> (u16, String) {
    let status = response.status().as_u16();
    (status, String::from_utf8_lossy(&response.into_body().collect().await.unwrap().to_bytes()).into_owned())
}

fn quick(options: &mut Options) {
    options.silence = Duration::from_millis(200);
    options.health = Duration::from_millis(200);
}

// ---- forwarding ----

#[tokio::test]
async fn messages_go_to_the_engine_and_the_rest_to_anthropic_intact() {
    let (engine, anthropic) = (fake(Behaviour::Answer("engine")).await, fake(Behaviour::Answer("anthropic")).await);
    let bench = bench(engine.port, anthropic.port, |_| {}).await;
    assert_eq!(text(send(&bench, "POST", "/v1/messages?beta=true", b"{\"a\":1}".to_vec()).await).await, (200, "engine".into()));
    assert_eq!(text(send(&bench, "POST", "/v1/messages/count_tokens", b"{}".to_vec()).await).await.1, "engine");
    assert_eq!(text(send(&bench, "GET", "/api/oauth/profile", Vec::new()).await).await.1, "anthropic");
    assert_eq!(text(send(&bench, "POST", "/v1/messages/batches", Vec::new()).await).await.1, "anthropic");
    let got = engine.seen();
    assert_eq!(got.len(), 2);
    assert_eq!((got[0].method.as_str(), got[0].path.as_str()), ("POST", "/v1/messages?beta=true"));
    assert_eq!((got[0].authorization.as_str(), got[0].body.as_slice()), ("Bearer app-token", b"{\"a\":1}".as_slice()));
    assert_eq!(got[1].path, "/v1/messages/count_tokens");
    assert_eq!(bench.proxy.stats().via_engine.load(SeqCst), 2);
}

#[tokio::test]
async fn with_no_engine_on_this_machine_messages_pass_straight_through() {
    let anthropic = fake(Behaviour::Answer("anthropic")).await;
    let port = anthropic.port;
    let bench = bench(port, port, |_| {}).await;
    assert_eq!(text(send(&bench, "POST", "/v1/messages", b"{}".to_vec()).await).await.1, "anthropic");
    assert_eq!((bench.proxy.stats().fail_open.load(SeqCst), bench.proxy.stats().direct.load(SeqCst)), (0, 1));
}

#[tokio::test]
async fn a_body_above_the_cap_never_reaches_the_engine() {
    let engine = fake(Behaviour::Answer("engine")).await;
    let bench = bench(engine.port, closed_port().await, |o| o.max_body_bytes = 1024).await;
    assert_eq!(send(&bench, "POST", "/v1/messages", vec![b'x'; 2048]).await.status(), 413);
    assert!(engine.seen().is_empty());
}

#[tokio::test]
async fn sse_arrives_piece_by_piece() {
    let engine = fake(Behaviour::Sse).await;
    let bench = bench(engine.port, closed_port().await, |_| {}).await;
    let mut body = send(&bench, "POST", "/v1/messages", b"{}".to_vec()).await.into_body();
    let mut pieces = Vec::new();
    while let Some(frame) = body.frame().await {
        if let Ok(data) = frame.unwrap().into_data() {
            pieces.push(String::from_utf8_lossy(&data).into_owned());
        }
    }
    assert_eq!(pieces, ["data: 0\n\n", "data: 1\n\n", "data: 2\n\n"]);
}

// ---- fail-open ----

#[tokio::test]
async fn an_engine_that_is_down_is_bypassed_with_the_app_headers() {
    let anthropic = fake(Behaviour::Answer("anthropic")).await;
    let bench = bench(closed_port().await, anthropic.port, |_| {}).await;
    assert_eq!(text(send(&bench, "POST", "/v1/messages", b"{}".to_vec()).await).await.1, "anthropic");
    assert_eq!(anthropic.seen()[0].authorization, "Bearer app-token");
    assert_eq!(bench.proxy.stats().fail_open.load(SeqCst), 1);
    assert!(bench.logged("fail-open"));
}

#[tokio::test]
async fn a_mute_engine_is_bypassed_and_a_slow_one_is_waited_for() {
    let anthropic = fake(Behaviour::Answer("anthropic")).await;
    let mute = fake(Behaviour::Mute).await;
    let muted = bench(mute.port, anthropic.port, quick).await;
    assert_eq!(text(send(&muted, "POST", "/v1/messages", b"{}".to_vec()).await).await.1, "anthropic");

    let slow = fake(Behaviour::Slow(900)).await;
    let waiting = bench(slow.port, anthropic.port, quick).await;
    assert_eq!(text(send(&waiting, "POST", "/v1/messages", b"{}".to_vec()).await).await.1, "late");
    assert_eq!(slow.seen().iter().filter(|s| s.method == "POST").count(), 1);
    assert_eq!(anthropic.seen().len(), 1);
}

#[tokio::test]
async fn a_redirect_from_health_is_not_followed() {
    let engine = fake(Behaviour::Redirect).await;
    let bench = bench(engine.port, closed_port().await, quick).await;
    let pending = tokio::time::timeout(Duration::from_millis(900), send(&bench, "POST", "/v1/messages", b"{}".to_vec())).await;
    assert!(pending.is_err(), "a 302 means alive: the call is waited for");
    assert!(engine.seen().iter().all(|s| s.path != "/elsewhere"));
}

// ---- tunnel and guard ----

async fn echo() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let (mut r, mut w) = stream.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            });
        }
    });
    port
}

#[tokio::test]
async fn another_host_is_a_byte_tunnel() {
    let port = echo().await;
    let bench = bench(1, 1, |o| o.allow_local_targets = true).await;
    let (mut stream, head) = connect_to(bench.proxy.port, &format!("127.0.0.1:{port}")).await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    let sent: Vec<u8> = (0..=255u8).cycle().take(70_000).collect();
    stream.write_all(&sent).await.unwrap();
    let mut back = vec![0u8; sent.len()];
    stream.read_exact(&mut back).await.unwrap();
    assert_eq!(back, sent);
    assert_eq!(bench.proxy.stats().tunnel.load(SeqCst), 1);
}

#[tokio::test]
async fn this_machine_and_private_networks_are_refused_and_nothing_is_opened() {
    let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = target.local_addr().unwrap().port();
    let public_of_mine = "203.0.113.9";
    let bench = bench(1, 1, |o| o.interfaces = Arc::new(move || vec![public_of_mine.parse().unwrap()])).await;
    let hosts = ["127.0.0.1", "localhost", "[::1]", "10.1.2.3", "192.168.1.1", "169.254.1.1", "100.64.0.1", "mac.tail.ts.net", public_of_mine];
    for host in hosts {
        let (_, head) = connect_to(bench.proxy.port, &format!("{host}:{port}")).await;
        assert!(head.starts_with("HTTP/1.1 403"), "{host}: {head}");
    }
    assert!(tokio::time::timeout(Duration::from_millis(200), target.accept()).await.is_err());
    assert_eq!(bench.proxy.stats().refused.load(SeqCst), hosts.len() as u64);
    assert_eq!(bench.proxy.stats().tunnel.load(SeqCst), 0);
}

#[tokio::test]
async fn a_plain_http_request_to_loopback_is_relayed_and_a_private_one_refused() {
    let gateway = fake(Behaviour::Answer("gateway")).await;
    let bench = bench(1, 1, |_| {}).await;
    let front = bench.proxy.port;
    let ask = |line: String| async move {
        let mut stream = TcpStream::connect(("127.0.0.1", front)).await.unwrap();
        stream.write_all(format!("{line} HTTP/1.1\r\nhost: x\r\nproxy-connection: keep-alive\r\n\r\n").as_bytes()).await.unwrap();
        let mut answer = Vec::new();
        let _ = stream.read_to_end(&mut answer).await;
        String::from_utf8_lossy(&answer).into_owned()
    };
    let answer = ask(format!("GET http://127.0.0.1:{}/mcp?x=1", gateway.port)).await;
    assert!(answer.contains("gateway"), "{answer}");
    assert_eq!(gateway.seen()[0].path, "/mcp?x=1");
    assert!(ask("GET http://10.0.0.1/".into()).await.starts_with("HTTP/1.1 403"));
    assert!(ask("GET /other".into()).await.starts_with("HTTP/1.1 501"));
    let health = ask("GET /health".into()).await;
    assert!(health.contains("\"intercepting\":true") && health.contains("\"plain\":1"), "{health}");
}

#[tokio::test]
async fn without_a_ca_the_proxy_only_tunnels() {
    let bench = bench(1, 1, |o| {
        o.tls = None;
        o.allow_local_targets = true;
    })
    .await;
    assert!(!bench.proxy.intercepting);
    assert_eq!(bench.proxy.stats().intercepted.load(SeqCst), 0);
}

// ---- WebSocket ----

type Upstream = WebSocketStream<TcpStream>;
type Client = WebSocketStream<TlsStream<TcpStream>>;

/// An Anthropic that accepts upgrades, picking the LAST subprotocol offered.
async fn ws_upstream() -> (u16, mpsc::Receiver<(Upstream, String)>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (tx, rx) = mpsc::channel(64);
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let mut authorization = String::new();
            let callback = |request: &tokio_tungstenite::tungstenite::handshake::server::Request, mut response: tokio_tungstenite::tungstenite::handshake::server::Response| {
                authorization = request.headers().get("authorization").and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
                if let Some(offered) = request.headers().get("sec-websocket-protocol").and_then(|v| v.to_str().ok()) {
                    let chosen = offered.rsplit(',').next().unwrap().trim();
                    response.headers_mut().insert("sec-websocket-protocol", chosen.parse().unwrap());
                }
                Ok(response)
            };
            if let Ok(socket) = tokio_tungstenite::accept_hdr_async(stream, callback).await {
                let _ = tx.send((socket, authorization)).await;
            }
        }
    });
    (port, rx)
}

async fn upgrade(bench: &Bench, protocols: Option<&str>) -> Result<(Client, Option<String>), u16> {
    let mut request = "ws://api.anthropic.com/v1/sessions/ws".into_client_request().unwrap();
    request.headers_mut().insert("authorization", "Bearer app-token".parse().unwrap());
    if let Some(protocols) = protocols {
        request.headers_mut().insert("sec-websocket-protocol", protocols.parse().unwrap());
    }
    match tokio_tungstenite::client_async(request, tls(bench).await).await {
        Ok((socket, response)) => Ok((socket, response.headers().get("sec-websocket-protocol").map(|v| v.to_str().unwrap().to_string()))),
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => Err(response.status().as_u16()),
        Err(error) => panic!("{error}"),
    }
}

fn closing(code: u16, reason: &str) -> Message {
    Message::Close(Some(CloseFrame { code: CloseCode::from(code), reason: reason.to_string().into() }))
}

async fn close_seen<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(socket: &mut WebSocketStream<S>) -> Option<(u16, String)> {
    loop {
        match socket.next().await {
            Some(Ok(Message::Close(frame))) => return frame.map(|f| (f.code.into(), f.reason.to_string())),
            Some(Ok(_)) => {}
            _ => return None,
        }
    }
}

#[tokio::test]
async fn an_upgrade_carries_messages_headers_and_the_chosen_subprotocol_both_ways() {
    let (port, mut accepted) = ws_upstream().await;
    let bench = bench(1, port, |_| {}).await;
    let (mut client, protocol) = upgrade(&bench, Some("first, second")).await.unwrap();
    let (mut upstream, authorization) = accepted.recv().await.unwrap();
    assert_eq!((protocol.as_deref(), authorization.as_str()), (Some("second"), "Bearer app-token"));
    client.send(Message::text("up")).await.unwrap();
    assert_eq!(upstream.next().await.unwrap().unwrap(), Message::text("up"));
    upstream.send(Message::binary(vec![0, 255, 1])).await.unwrap();
    assert_eq!(client.next().await.unwrap().unwrap(), Message::binary(vec![0, 255, 1]));
    upstream.send(closing(4001, "bye")).await.unwrap();
    assert_eq!(close_seen(&mut client).await, Some((4001, "bye".into())));
}

#[tokio::test]
async fn close_codes_travel_and_an_abnormal_end_stays_one() {
    let (port, mut accepted) = ws_upstream().await;
    let bench = bench(1, port, |_| {}).await;

    let (mut client, _) = upgrade(&bench, None).await.unwrap();
    let (mut upstream, _) = accepted.recv().await.unwrap();
    client.send(closing(4002, "done")).await.unwrap();
    assert_eq!(close_seen(&mut upstream).await, Some((4002, "done".into())));

    let (mut client, _) = upgrade(&bench, None).await.unwrap();
    let (upstream, _) = accepted.recv().await.unwrap();
    drop(upstream);
    assert_eq!(close_seen(&mut client).await.map(|c| c.0), Some(1011));

    let (client, _) = upgrade(&bench, None).await.unwrap();
    let (mut upstream, _) = accepted.recv().await.unwrap();
    drop(client);
    let last = upstream.next().await;
    assert!(!matches!(last, Some(Ok(Message::Close(_)))), "{last:?}");
}

#[tokio::test]
async fn a_refused_handshake_is_a_502_never_a_101() {
    let anthropic = fake(Behaviour::Answer("no upgrade here")).await;
    let bench = bench(1, anthropic.port, |_| {}).await;
    assert_eq!(upgrade(&bench, None).await.err(), Some(502));
    assert_eq!(bench.proxy.stats().websocket.load(SeqCst), 0);
}

#[tokio::test]
async fn a_client_that_pauses_loses_nothing() {
    let (port, mut accepted) = ws_upstream().await;
    let bench = bench(1, port, |_| {}).await;
    let (mut client, _) = upgrade(&bench, None).await.unwrap();
    let (mut upstream, _) = accepted.recv().await.unwrap();
    let writing = tokio::spawn(async move {
        for n in 0..160u32 {
            let mut message = vec![0u8; 256 * 1024];
            message[..4].copy_from_slice(&n.to_be_bytes());
            upstream.send(Message::binary(message)).await.unwrap();
        }
        upstream
    });
    tokio::time::sleep(Duration::from_secs(2)).await;
    for n in 0..160u32 {
        let message = client.next().await.unwrap().unwrap().into_data();
        assert_eq!((message.len(), &message[..4]), (256 * 1024, n.to_be_bytes().as_slice()));
    }
    writing.await.unwrap();
}

/// Sends numbered messages of 256 KB until the relay says it gave up.
async fn flood(bench: &Bench, upstream: &mut Upstream) {
    for n in 0..400u32 {
        let mut message = vec![0u8; 256 * 1024];
        message[..4].copy_from_slice(&n.to_be_bytes());
        let sent = tokio::time::timeout(Duration::from_millis(500), upstream.send(Message::binary(message))).await;
        if bench.logged("ws-backpressure") || sent.map_or(true, |r| r.is_err()) {
            break;
        }
    }
}

async fn until_logged(bench: &Bench, event: &str) {
    tokio::time::timeout(Duration::from_secs(20), async {
        while !bench.logged(event) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("never logged {event}"));
}

#[tokio::test]
async fn past_the_backlog_limit_the_client_gets_a_prefix_and_a_1013_never_a_hole() {
    let (port, mut accepted) = ws_upstream().await;
    let bench = bench(1, port, |o| o.relay_backlog_limit = 4 * 1024 * 1024).await;
    let (mut client, _) = upgrade(&bench, None).await.unwrap();
    let (mut upstream, _) = accepted.recv().await.unwrap();
    flood(&bench, &mut upstream).await;
    until_logged(&bench, "ws-backpressure").await;
    let mut n = 0u32;
    let code = loop {
        match client.next().await.expect("a close, not a cut").unwrap() {
            Message::Close(frame) => break frame.map(|f| u16::from(f.code)),
            message => {
                assert_eq!(message.into_data()[..4], n.to_be_bytes(), "a hole");
                n += 1;
            }
        }
    };
    assert_eq!(code, Some(1013));
    assert!(n > 0 && n < 400, "{n}");
}

#[tokio::test]
async fn a_client_that_never_reads_is_cut_after_the_grace_and_its_place_comes_back() {
    let (port, mut accepted) = ws_upstream().await;
    // Far more than the socket buffers of the loopback can take for a reader that never reads.
    let bench = bench(1, port, |o| {
        o.relay_backlog_limit = 32 * 1024 * 1024;
        o.close_grace = Duration::from_millis(300);
    })
    .await;
    let (_client, _) = upgrade(&bench, None).await.unwrap();
    let (mut upstream, _) = accepted.recv().await.unwrap();
    flood(&bench, &mut upstream).await;
    until_logged(&bench, "ws-closed").await;
    assert!(bench.logged("ws-close-forced"));
}

#[tokio::test]
async fn sixteen_megabytes_pass_and_one_byte_more_is_a_1009_that_never_arrives() {
    let (port, mut accepted) = ws_upstream().await;
    let bench = bench(1, port, |_| {}).await;
    let (mut client, _) = upgrade(&bench, None).await.unwrap();
    let (mut upstream, _) = accepted.recv().await.unwrap();
    let limit = 16 * 1024 * 1024;
    let reading = tokio::spawn(async move {
        let first = upstream.next().await.unwrap().unwrap().into_data().len();
        (first, close_seen(&mut upstream).await.map(|c| c.0))
    });
    client.send(Message::binary(vec![1u8; limit])).await.unwrap();
    client.send(Message::binary(vec![1u8; limit + 1])).await.unwrap();
    assert_eq!(close_seen(&mut client).await.map(|c| c.0), Some(1009));
    assert_eq!(reading.await.unwrap(), (limit, Some(1011)));
}

#[tokio::test]
async fn the_seventeenth_relay_is_a_503_before_anthropic_is_asked() {
    let (port, mut accepted) = ws_upstream().await;
    let bench = bench(1, port, |_| {}).await;
    let mut open = Vec::new();
    for _ in 0..16 {
        let (client, _) = upgrade(&bench, None).await.unwrap();
        open.push((client, accepted.recv().await.unwrap().0));
    }
    assert_eq!(upgrade(&bench, None).await.err(), Some(503));
    assert!(accepted.try_recv().is_err());
    let (mut client, mut upstream) = open.pop().unwrap();
    client.send(closing(1000, "")).await.unwrap();
    close_seen(&mut upstream).await;
    drop((client, upstream));
    tokio::time::timeout(Duration::from_secs(5), async {
        while !bench.logged("ws-closed") {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert!(upgrade(&bench, None).await.is_ok());
}

// ---- CA and state ----

#[test]
fn the_ca_is_for_one_host_its_keys_are_private_and_a_second_start_rebuilds_nothing() {
    let home = Temp::new();
    let dir = ca::ca_dir(&home.0);
    let first = ca::ensure_leaf(&dir).unwrap();
    let ca_first = std::fs::read(&first.ca_certificate).unwrap();
    let second = ca::ensure_leaf(&dir).unwrap();
    assert_eq!((second.cert_pem, std::fs::read(&second.ca_certificate).unwrap()), (first.cert_pem, ca_first));
    let text = std::process::Command::new("openssl").args(["x509", "-noout", "-text", "-in"]).arg(&second.ca_certificate).output().unwrap();
    let text = String::from_utf8_lossy(&text.stdout);
    assert!(text.contains("Name Constraints") && text.contains("DNS:api.anthropic.com"), "{text}");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(&dir), mode(&dir.join("ca-key.pem")), mode(&dir.join("leaf-api.anthropic.com-key.pem"))), (0o700, 0o600, 0o600));
    }
}

fn quiet(port: u16) -> Options {
    let mut options = Options::new(port, Arc::new(|| "http://127.0.0.1:1/v1/messages".into()));
    options.log = Arc::new(|_, _| {});
    options
}

#[tokio::test]
async fn boot_publishes_the_state_and_an_untrusted_ca_means_no_interception() {
    for trusted in [true, false] {
        let home = Temp::new();
        let booted = proxy::boot(&home.0, || quiet(0), move |_| trusted, "2026-01-01T00:00:00.000Z".into(), 0, Duration::ZERO).await.unwrap();
        let written: serde_json::Value = serde_json::from_slice(&std::fs::read(proxy::state_path(&home.0)).unwrap()).unwrap();
        assert_eq!(written, booted.state);
        assert_eq!((written["intercepting"].as_bool(), written["caTrusted"].as_bool()), (Some(trusted), Some(trusted)));
        assert_eq!((written["host"].as_str(), written["port"].as_u64()), (Some("127.0.0.1"), Some(u64::from(booted.proxy.port))));
        assert!(written["caCertificatePath"].as_str().unwrap().ends_with("ca.pem"));
        booted.close();
        assert!(!proxy::state_path(&home.0).exists());
    }
}

#[tokio::test]
async fn a_port_still_held_is_retried() {
    let home = Temp::new();
    let held = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = held.local_addr().unwrap().port();
    let path = home.0.clone();
    let booting = tokio::spawn(async move { proxy::boot(&path, move || quiet(port), |_| true, "now".into(), 40, Duration::from_millis(50)).await });
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert!(!proxy::state_path(&home.0).exists());
    drop(held);
    assert_eq!(booting.await.unwrap().unwrap().proxy.port, port);
}

#[test]
fn the_port_variable_unset_empty_or_invalid_means_off() {
    for raw in [None, Some(""), Some("abc"), Some("0"), Some("65536"), Some("3.5")] {
        assert_eq!(proxy::port_from(raw), None, "{raw:?}");
    }
    assert_eq!(proxy::port_from(Some("3350")), Some(3350));
}
