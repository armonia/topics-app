//! One address of a provider that does not answer must not hold the request
//! (MP-DIAL-01). Real sockets on loopback, the resolver replaced. Linux only:
//! there a listener with a full queue drops the SYN, as a blocked address does.
#![cfg(target_os = "linux")]

use std::net::{Ipv4Addr, SocketAddr};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpSocket, TcpStream};
use tokio::time::{sleep, timeout, Instant};
use topics_server_claude_code::ports::provider::{AnthropicHttp, HttpRequest};
use topics_server_claude_code::provider::anthropic_http::ReqwestHttp;

/// A provider that answers after `delay`.
async fn answering(delay: Duration) -> SocketAddr {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = server.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut tcp, _)) = server.accept().await {
            tokio::spawn(async move {
                let _ = tcp.read(&mut [0u8; 4096]).await;
                sleep(delay).await;
                let _ = tcp.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n").await;
            });
        }
    });
    addr
}

/// The status of one request through the transport of the provider, and its cost.
async fn asked(addrs: &[SocketAddr]) -> (Result<u16, String>, Duration) {
    let http = ReqwestHttp::resolving("provider.test", addrs);
    let request = HttpRequest {
        method: "POST",
        url: format!("http://provider.test:{}/v1/messages", addrs[0].port()),
        headers: Vec::new(),
        body: Some("{}".into()),
        // Longer than the cure: a red run says how long the address really held.
        timeout_ms: 30_000,
    };
    let start = Instant::now();
    let got = http.send(request).await.map(|r| r.status).map_err(|e| format!("{e:?}"));
    (got, start.elapsed())
}

/// @covers MP-DIAL-01
#[tokio::test]
async fn a_request_to_the_provider_passes_an_address_that_drops_the_syn() {
    let good = answering(Duration::ZERO).await;
    let dead = SocketAddr::from((Ipv4Addr::new(127, 0, 0, 2), good.port()));
    let socket = TcpSocket::new_v4().unwrap();
    socket.bind(dead).unwrap();
    let _listener = socket.listen(1).unwrap();
    let mut queued = Vec::new();
    while let Ok(s) = timeout(Duration::from_millis(500), TcpStream::connect(dead)).await {
        queued.push(s.unwrap());
        assert!(queued.len() < 16, "the listener never went silent");
    }

    let (got, took) = asked(&[dead, good]).await;
    assert_eq!(got, Ok(200), "after {took:?}");
    assert!(took < Duration::from_secs(10), "held for {took:?}");
}

/// The ceiling is on opening: an answer that takes longer is still waited for.
/// @covers MP-DIAL-01
#[tokio::test]
async fn a_slow_answer_is_waited_for_beyond_the_ceiling_on_opening() {
    let slow = answering(Duration::from_secs(10)).await;
    let (got, took) = asked(&[slow]).await;
    assert_eq!(got, Ok(200), "after {took:?}");
    assert!(took >= Duration::from_secs(10), "{took:?}");
}
