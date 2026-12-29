// One address of Discord that never opens (29/12: 162.159.128.233, every message 76 s late) must not hold the others.
// Linux only: there a listener with a full queue drops the SYN, and all of 127.0.0.0/8 is local, so a silent
// address next to a good one on the same port needs no outside network.
#![cfg(all(target_os = "linux", feature = "discord", feature = "voce"))]
use serenity::all::{GatewayIntents, Http, ShardId, ShardInfo};
use serenity::gateway::{Shard, WsClient};
use serenity::http::{HttpBuilder, discord_client_builder};
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpSocket, TcpStream};

/// Longer than any cure, shorter than the wait of the system: a red run says how long it really held.
const GIVE_UP: Duration = Duration::from_secs(65);

/// A listener that no longer answers a SYN; it stays silent as long as this lives.
struct Silent {
    addr: SocketAddr,
    _listener: TcpListener,
    _queued: Vec<TcpStream>,
}

async fn silent(last: u8, port: u16) -> Silent {
    let addr = SocketAddr::from((Ipv4Addr::new(127, 0, 0, last), port));
    let socket = TcpSocket::new_v4().unwrap();
    socket.bind(addr).unwrap();
    let listener = socket.listen(1).unwrap();
    let mut queued = vec![];
    while let Ok(s) = tokio::time::timeout(Duration::from_millis(500), TcpStream::connect(addr)).await {
        queued.push(s.unwrap());
        assert!(queued.len() < 16, "the listener never went silent");
    }
    Silent { addr, _listener: listener, _queued: queued }
}

/// A Discord that answers `/gateway` after `delay`.
async fn answering(delay: Duration) -> SocketAddr {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = server.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = server.accept().await {
            tokio::spawn(async move {
                let _ = s.read(&mut [0u8; 4096]).await;
                tokio::time::sleep(delay).await;
                let body = r#"{"url":"wss://gateway.test"}"#;
                let _ = s.write_all(format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}", body.len()).as_bytes()).await;
            });
        }
    });
    addr
}

/// The client of the service, with the name of Discord resolved to `addrs` in this order.
fn discord_at(addrs: &[SocketAddr]) -> Http {
    let client = discord_client_builder().no_proxy().resolve_to_addrs("discord.test", addrs).build().unwrap();
    HttpBuilder::new("t").client(client).proxy(format!("http://discord.test:{}", addrs[0].port())).ratelimiter_disabled(true).build()
}

async fn timed<T>(what: impl Future<Output = T>) -> (Option<T>, Duration) {
    let start = Instant::now();
    let got = tokio::time::timeout(GIVE_UP, what).await.ok();
    (got, start.elapsed())
}

#[tokio::test]
async fn a_request_passes_a_silent_address_in_a_few_seconds() {
    let good = answering(Duration::ZERO).await;
    let dead = silent(2, good.port()).await;
    let http = discord_at(&[dead.addr, good]);
    let (got, took) = timed(http.get_gateway()).await;
    assert!(took < Duration::from_secs(5), "held for {took:?}");
    assert_eq!(got.unwrap().unwrap().url, "wss://gateway.test");
}

#[tokio::test]
async fn a_request_reaches_the_third_address_past_two_silent_ones() {
    let good = answering(Duration::ZERO).await;
    let (a, b) = (silent(3, good.port()).await, silent(4, good.port()).await);
    let http = discord_at(&[a.addr, b.addr, good]);
    let (got, took) = timed(http.get_gateway()).await;
    assert!(took < Duration::from_secs(8), "held for {took:?}");
    assert_eq!(got.unwrap().unwrap().url, "wss://gateway.test");
}

// A request cut while it waits for its answer would be sent again, and Discord would show the message twice.
#[tokio::test]
async fn a_slow_answer_is_waited_for_beyond_the_ceiling_on_opening() {
    let slow = answering(Duration::from_secs(10)).await;
    let (got, took) = timed(discord_at(&[slow]).get_gateway()).await;
    assert_eq!(got.unwrap().unwrap().url, "wss://gateway.test");
    assert!(took >= Duration::from_secs(10), "{took:?}");
}

#[tokio::test]
async fn the_gateway_passes_a_silent_address_in_a_few_seconds() {
    let good = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let good_addr = good.local_addr().unwrap();
    let dead = silent(5, good_addr.port()).await;
    let (got, took) = timed(WsClient::open_socket([dead.addr, good_addr])).await;
    assert!(took < Duration::from_secs(5), "held for {took:?}");
    assert_eq!(got.unwrap().unwrap().peer_addr().unwrap(), good_addr);
}

// The opening is ours now, the handshake is still the library's: the two must fit together.
#[tokio::test]
async fn the_gateway_still_shakes_hands_over_the_socket_it_opened() {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", server.local_addr().unwrap());
    let accepted = tokio::spawn(async move { tokio_tungstenite::accept_async(server.accept().await.unwrap().0).await.is_ok() });
    let shard = Shard::new(Arc::new(tokio::sync::Mutex::new(url)), "t", ShardInfo { id: ShardId(0), total: 1 }, GatewayIntents::GUILDS, None).await;
    assert!(shard.is_ok(), "{:?}", shard.err());
    assert!(accepted.await.unwrap());
}
