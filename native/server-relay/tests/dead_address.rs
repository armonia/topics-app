//! One address of the relay that does not answer must not keep the machine off
//! it (RELAY-E2E-17). Real sockets on loopback, the resolver replaced.

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::time::{sleep, timeout, Instant};
use tokio_tungstenite::tungstenite::Message as Frame;
use topics_server_relay::client::*;
use topics_server_relay::identity::create_identity;
use topics_server_relay::proxy::{Local, LocalRequest, LocalSocket, LocalSocketRequest, LocalTask, TaskId};

/// Longer than the cure, shorter than the wait of any system.
const GIVE_UP: Duration = Duration::from_secs(20);

struct NoStore;

impl ShareStore for NoStore {
    fn find_link(&self, _: &str) -> Option<ShareLink> {
        None
    }
    fn serve<'a>(&'a self, _: &'a ShareLink) -> ServeFuture<'a> {
        Box::pin(async { None })
    }
    fn mark_opened(&self, _: &str) {}
}

struct NoLocal;

impl Local for NoLocal {
    fn request(&mut self, _: TaskId, _: LocalRequest) -> Box<dyn LocalTask> {
        unreachable!("no guest joins in these tests")
    }
    fn socket(&mut self, _: TaskId, _: LocalSocketRequest) -> Option<Box<dyn LocalSocket>> {
        None
    }
}

/// A relay that upgrades and confirms every thread.
async fn relay() -> SocketAddr {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = server.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((tcp, _)) = server.accept().await {
            tokio::spawn(async move {
                let Ok(mut ws) = tokio_tungstenite::accept_async(tcp).await else { return };
                let _ = ws.next().await;
                let _ = ws.send(Frame::text(r#"{"t":"ready","v":1}"#)).await;
                while let Some(Ok(_)) = ws.next().await {}
            });
        }
    });
    addr
}

/// An address that takes the connection and then says nothing, or `reply`.
async fn stub(reply: Option<&'static str>) -> (SocketAddr, Arc<AtomicUsize>) {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = server.local_addr().unwrap();
    let asked = Arc::new(AtomicUsize::new(0));
    let count = asked.clone();
    tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((mut tcp, _)) = server.accept().await {
            count.fetch_add(1, Ordering::SeqCst);
            if let Some(reply) = reply {
                let _ = tcp.read(&mut [0u8; 4096]).await;
                let _ = tcp.write_all(reply.as_bytes()).await;
            }
            held.push(tcp);
        }
    });
    (addr, asked)
}

async fn opens(dialer: &mut WebSocketDialer) -> (Option<Incoming>, Duration) {
    let start = Instant::now();
    let mut thread = dialer.dial("ws://relay.test/agent/x".into(), "proof".into());
    let first = timeout(GIVE_UP, thread.incoming.recv()).await.ok().flatten();
    (first, start.elapsed())
}

/// @covers RELAY-E2E-17
/// A listener with a full queue drops the SYN, as a blocked address does: Linux only.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn the_client_is_attached_again_past_an_address_that_drops_the_syn() {
    use tokio::net::{TcpSocket, TcpStream};
    let good = relay().await;
    let addr = SocketAddr::from((Ipv4Addr::new(127, 0, 0, 2), good.port()));
    let socket = TcpSocket::new_v4().unwrap();
    socket.bind(addr).unwrap();
    let _listener = socket.listen(1).unwrap();
    let mut queued = Vec::new();
    while let Ok(s) = timeout(Duration::from_millis(500), TcpStream::connect(addr)).await {
        queued.push(s.unwrap());
        assert!(queued.len() < 16, "the listener never went silent");
    }

    let identity = create_identity().unwrap();
    let options = ClientOptions::new(Some("http://relay.test".into()), identity.relay_id, identity.secret);
    let (_events, local_events) = mpsc::unbounded_channel();
    let dialer = WebSocketDialer::resolving_to(vec![addr, good]);
    let client = RelayClient::with_transport(options, Arc::new(NoStore), dialer, NoLocal, local_events).unwrap();
    let start = Instant::now();
    client.start().unwrap();
    while !client.connected() && start.elapsed() < GIVE_UP {
        sleep(Duration::from_millis(50)).await;
    }
    assert!(client.connected() && start.elapsed() < Duration::from_secs(10), "after {:?}", start.elapsed());
    client.stop().await;
}

/// @covers RELAY-E2E-17
#[tokio::test]
async fn an_address_that_never_upgrades_is_passed_and_then_tried_last() {
    let (mute, asked) = stub(None).await;
    let mut dialer = WebSocketDialer::resolving_to(vec![mute, relay().await]);
    let (first, took) = opens(&mut dialer).await;
    assert_eq!(first, Some(Incoming::Open), "after {took:?}");
    assert!(took < Duration::from_secs(10), "held for {took:?}");
    let (again, took) = opens(&mut dialer).await;
    assert_eq!(again, Some(Incoming::Open));
    assert!(took < Duration::from_secs(1), "the silent address was waited for again: {took:?}");
    assert_eq!(asked.load(Ordering::SeqCst), 1);
}

/// @covers RELAY-E2E-17
#[tokio::test]
async fn a_refusal_of_the_relay_is_not_asked_again_to_another_address() {
    let (refusing, _) = stub(Some("HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")).await;
    let (other, asked) = stub(None).await;
    let (first, _) = opens(&mut WebSocketDialer::resolving_to(vec![refusing, other])).await;
    assert_eq!(first, Some(Incoming::Closed));
    assert_eq!(asked.load(Ordering::SeqCst), 0);
}
