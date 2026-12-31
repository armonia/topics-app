//! A replaced primary that calls its old node, through the real doors.
#![cfg(unix)]

#[allow(dead_code)]
mod support;

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::Duration;

use sha2::{Digest, Sha256};
use support::Server;
use topics_server_core::rusqlite::Connection;

const KNOWN: &str = "known-token-0123456789abcdef0123456789abcdef";

/// A node at epoch 4 with one paired device, and its tunnel door: from there nobody is this computer.
fn node(name: &str) -> (Server, u16) {
    let mut server = Server::new(name, false);
    let tunnel = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    server.env.push(("TOPICS_TUNNEL_HTTP_PORT".into(), tunnel.to_string()));
    server.start();
    let db = Connection::open(server.root.join("data/topics.db")).unwrap();
    db.busy_timeout(Duration::from_secs(10)).unwrap();
    let hash: String = Sha256::digest(KNOWN.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    db.execute_batch(&format!(
        "INSERT OR IGNORE INTO people (id, display_name, created_at, updated_at) VALUES ('me', 'me', 0, 0);
         INSERT OR IGNORE INTO installation_owners (person_id, added_at) VALUES ('me', 0);
         INSERT INTO devices (id, name, token_hash, created_at, person_id) VALUES ('old-primary', 'old-primary', '{hash}', unixepoch() * 1000, 'me');"
    ))
    .unwrap();
    assert_eq!(db.execute("UPDATE primary_state SET epoch = 4 WHERE id = 1", []).unwrap(), 1);
    drop(db);
    // The epoch is read once, at boot.
    server.restart("-TERM");
    (server, tunnel)
}

fn call(tunnel: u16, token: &str, epoch: u32) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", tunnel)).unwrap();
    stream.set_read_timeout(Some(support::WAIT)).unwrap();
    write!(stream, "GET /api/nodes/runs/x HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nCookie: topics_device={token}\r\nx-topics-primary-epoch: {epoch}\r\n\r\n").unwrap();
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).unwrap();
    String::from_utf8_lossy(&answer).into_owned()
}

#[test]
fn a_replaced_primary_the_node_still_knows_is_told_so() {
    let (server, tunnel) = node("replaced-known");
    let answer = call(tunnel, KNOWN, 3);
    assert!(answer.starts_with("HTTP/1.1 409") && answer.contains(r#""code":"stale_primary_epoch""#), "{answer}\n{}", server.log());
    // The same call at the current epoch reaches the route.
    let answer = call(tunnel, KNOWN, 4);
    assert!(!answer.contains("stale_primary_epoch") && !answer.starts_with("HTTP/1.1 401"), "{answer}\n{}", server.log());
}

/// After a takeover the node runs on another database, where the device of the
/// old primary does not exist. Only the 409 makes that primary stop writing.
/// The takeover itself (`/__daemon/primary-claim`) still answers 501 here: this
/// must hold before it is ported.
#[test]
#[ignore = "known defect: the access gate answers 401 before the epoch is read, so a replaced primary with an unknown device never learns it was replaced"]
fn a_replaced_primary_the_node_no_longer_knows_is_told_so_before_the_gate() {
    let (server, tunnel) = node("replaced-unknown");
    let answer = call(tunnel, "unknown-token-0123456789abcdef0123456789", 3);
    assert!(answer.starts_with("HTTP/1.1 409") && answer.contains(r#""code":"stale_primary_epoch""#), "{answer}\n{}", server.log());
}
