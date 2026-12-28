//! A server asked to leave says so to the windows first.

#![cfg(unix)]

mod support;

use std::io::{Read, Write};
use std::net::TcpStream;

use support::{Server, WAIT};

#[test]
fn every_window_hears_that_the_outage_is_a_restart() {
    let mut server = Server::new("restart-frame", false);
    server.start();
    let state = std::fs::read(server.root.join("topics/daemon-state.json")).unwrap();
    let port = serde_json::from_slice::<serde_json::Value>(&state).unwrap()["port"].as_u64().unwrap() as u16;
    let mut window = TcpStream::connect(("127.0.0.1", port)).unwrap();
    window.set_read_timeout(Some(WAIT)).unwrap();
    write!(window, "GET /ws HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n").unwrap();
    // The greeting first: the window is registered. Uncompressed, so frames read as text.
    let mut heard = Vec::new();
    let mut chunk = [0; 4096];
    let has = |heard: &[u8], text: &str| String::from_utf8_lossy(heard).contains(text);
    while !has(&heard, "\"welcome\"") {
        let n = window.read(&mut chunk).unwrap();
        assert!(n > 0, "closed: {}", String::from_utf8_lossy(&heard));
        heard.extend_from_slice(&chunk[..n]);
    }
    server.restart("-TERM");
    while let Ok(n @ 1..) = window.read(&mut chunk) {
        heard.extend_from_slice(&chunk[..n]);
    }
    assert!(has(&heard, "{\"type\":\"server:restarting\"}"), "{}", String::from_utf8_lossy(&heard));
}
