//! Taking the primary from a computer that is gone, through the real route: the
//! real binary as its secondary, with a restore command that copies a replica.
#![cfg(unix)]

mod support;

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use support::Server;
use topics_server_core::rusqlite::Connection;
use topics_server_fleet::primary::switch::snapshot_database;

/// `RESTART_ASKED`: the code a server ends with when it is to be started again.
const RESTART: i32 = 76;
const NEWEST: &str = "2030-01-02T03:04:05.000Z";

fn raw(port: u16, method: &str, path: &str, headers: &str, body: &str) -> (u16, Value) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.set_read_timeout(Some(support::WAIT)).unwrap();
    write!(stream, "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\n{headers}Content-Length: {}\r\n\r\n{body}", body.len()).unwrap();
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).unwrap();
    let text = String::from_utf8_lossy(&answer);
    let status = text.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    let json = text.find('{').and_then(|at| serde_json::Deserializer::from_str(&text[at..]).into_iter::<Value>().next()?.ok());
    (status, json.unwrap_or(Value::Null))
}

fn claim(server: &Server, force: bool) -> (u16, Value) {
    let body = json!({ "force": force }).to_string();
    let signed = support::person::signs("/__daemon/primary-claim", &body);
    daemon(server, "/__daemon/primary-claim", &signed, &body)
}

/// A command from this computer: the token of the state file, and `headers` on top.
fn daemon(server: &Server, path: &str, headers: &str, body: &str) -> (u16, Value) {
    // Just after a boot the state file is written a second time, with a new token: read it again.
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let state: Value = serde_json::from_str(&std::fs::read_to_string(server.root.join("topics/daemon-state.json")).unwrap()).unwrap();
        let owner = format!("Authorization: Bearer {}\r\n{headers}", state["token"].as_str().unwrap());
        let answer = raw(server.port(), "POST", path, &owner, body);
        if answer.0 != 401 || Instant::now() > deadline {
            return answer;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn database(server: &Server) -> Connection {
    let db = Connection::open(server.root.join("data/topics.db")).unwrap();
    db.busy_timeout(Duration::from_secs(10)).unwrap();
    db
}

/// A request of the primary `old-primary` from another machine, at `epoch`.
struct Primary {
    tunnel: u16,
    headers: String,
}

impl Primary {
    fn calls(&self, epoch: i64) -> (u16, Value) {
        let headers = format!("{}x-topics-primary-epoch: {epoch}\r\nx-topics-primary-machine: old-primary\r\n", self.headers);
        raw(self.tunnel, "GET", "/api/nodes/primary/incoming", &headers, "")
    }
}

/// A server that `old-primary` paired: its secondary, at epoch 1.
fn secondary(name: &str, restore: Option<&str>) -> (Server, Primary) {
    let mut server = Server::new(name, false);
    // Loopback would make the caller the owner, with no device.
    let tunnel = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    server.env.push(("TOPICS_TUNNEL_HTTP_PORT".into(), tunnel.to_string()));
    if let Some(command) = restore {
        let replica = server.root.join("replica.db");
        server.env.push(("TOPICS_REPLICA_RESTORE_COMMAND".into(), command.replace("REPLICA", &replica.to_string_lossy())));
    }
    support::person::register(&server.root);
    server.start();
    let cookie = "c".repeat(48);
    let hash: String = Sha256::digest(cookie.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    let db = database(&server);
    db.execute_batch(
        "INSERT OR IGNORE INTO people (id, display_name, created_at, updated_at) VALUES ('me', 'me', 0, 0);
         INSERT OR IGNORE INTO installation_owners (person_id, added_at) VALUES ('me', 0);",
    )
    .unwrap();
    db.execute("INSERT INTO devices (id, name, token_hash, created_at, person_id) VALUES ('old-device', 'old', ?1, unixepoch() * 1000, 'me')", [hash])
        .unwrap();
    db.execute("UPDATE primary_state SET primary_machine_id = 'old-primary', epoch = 1, channel_device_id = 'old-device', channel_machine_id = 'old-primary'", [])
        .unwrap();
    drop(db);
    server.restart("-TERM");
    (server, Primary { tunnel, headers: format!("Cookie: topics_device={cookie}\r\n") })
}

fn code(answer: &(u16, Value)) -> (u16, &str) {
    (answer.0, answer.1["code"].as_str().unwrap_or(""))
}

/// @covers RUSTSRV-31
#[test]
fn a_claim_is_refused_while_the_primary_may_be_alive() {
    let mut fresh = Server::new("claim-fresh", false);
    support::person::register(&fresh.root);
    fresh.start();
    assert_eq!(code(&claim(&fresh, true)), (409, "already_primary"), "{}", fresh.log());
    drop(fresh);

    let (bare, _) = secondary("claim-bare", None);
    assert_eq!(code(&claim(&bare, true)), (409, "no_restore_command"), "{}", bare.log());
    drop(bare);

    let (server, old) = secondary("claim-alive", Some("exit 3"));
    assert_eq!(code(&claim(&server, false)), (409, "no_primary_signal"), "{}", server.log());
    let seen = old.calls(1);
    assert_eq!(seen.0, 405, "the call passes the gate of the primary: {seen:?}");
    let alive = claim(&server, false);
    assert_eq!(code(&alive), (409, "primary_alive"), "{}", server.log());
    assert!(alive.1["lastHeardFromPrimary"].is_string(), "{}", alive.1);
    // Forced, the command runs and fails: nothing staged, still the secondary.
    assert_eq!(code(&claim(&server, true)), (409, "restore_failed"), "{}", server.log());
    assert!(!server.root.join("data/primary-incoming").exists() && !server.root.join("topics/primary-incoming").exists());
    assert_eq!(code(&claim(&server, false)), (409, "primary_alive"));
}

/// @covers RUSTSRV-31
#[test]
fn a_forced_claim_restores_the_replica_and_comes_back_as_the_primary() {
    let (mut server, old) = secondary("claim-takes", Some("cp 'REPLICA' \"$TOPICS_RESTORE_OUTPUT\""));
    // The replica says things this server does not.
    let replica = server.root.join("replica.db");
    snapshot_database(&database(&server), &replica).unwrap();
    let copy = Connection::open(&replica).unwrap();
    copy.execute("INSERT INTO messages (id, session_key, role, timestamp) VALUES ('last', 's', 'user', ?1)", [NEWEST]).unwrap();
    drop(copy);

    let (status, report) = claim(&server, true);
    assert_eq!(status, 200, "{}\n{report}", server.log());
    assert_eq!((report["outcome"].as_str(), report["epoch"].as_i64(), report["newestWrite"].as_str()), (Some("claimed"), Some(2), Some(NEWEST)), "{report}");
    assert_eq!(server.wait_exit(), Some(RESTART), "{}", server.log());
    server.start();

    assert!(server.log().contains(&format!("newest write {NEWEST}")), "{}", server.log());
    let restored: i64 = database(&server).query_row("SELECT COUNT(*) FROM messages WHERE id = 'last'", [], |r| r.get(0)).unwrap();
    assert_eq!(restored, 1, "{}", server.log());
    let aside = std::fs::read_dir(server.root.join("data")).unwrap().flatten().any(|f| f.file_name().to_string_lossy().starts_with("topics.db.prima-"));
    assert!(aside, "the database of this server is kept beside the restored one");
    let written = raw(server.port(), "POST", "/api/topics", "", &json!({ "name": "after" }).to_string());
    assert!(written.0 < 300, "it serves and writes: {written:?}\n{}", server.log());

    // The old primary comes back at its epoch: refused, never adopted. Its device is
    // known here because the replica of this test is a copy of this database.
    let back = old.calls(1);
    assert_eq!(code(&back), (409, "stale_primary_epoch"), "{}", server.log());
    assert_eq!(code(&claim(&server, true)), (409, "already_primary"));
}

/// The copy a claim restores is the primary's own database: it has no row for
/// the credential that primary holds on this node. A bare 401 would leave it the
/// primary for ever, so it is told its epoch is over.
/// @covers RUSTSRV-31
#[test]
fn a_replaced_primary_the_copy_does_not_know_is_told_its_epoch_is_over() {
    let (mut server, old) = secondary("claim-unknown", Some("cp 'REPLICA' \"$TOPICS_RESTORE_OUTPUT\""));
    let replica = server.root.join("replica.db");
    snapshot_database(&database(&server), &replica).unwrap();
    let copy = Connection::open(&replica).unwrap();
    copy.execute("DELETE FROM devices WHERE id = 'old-device'", []).unwrap();
    copy.execute("UPDATE primary_state SET channel_device_id = NULL, channel_machine_id = NULL", []).unwrap();
    copy.execute("INSERT INTO messages (id, session_key, role, timestamp) VALUES ('last', 's', 'user', ?1)", [NEWEST]).unwrap();
    drop(copy);

    assert_eq!(claim(&server, true).0, 200, "{}", server.log());
    assert_eq!(server.wait_exit(), Some(RESTART), "{}", server.log());
    server.start();

    let back = old.calls(1);
    assert_eq!(code(&back), (409, "stale_primary_epoch"), "{back:?}\n{}", server.log());
    assert_eq!(back.1["epoch"], json!(2), "{back:?}");
    // The same stranger at the current epoch, or declaring none, is still a stranger.
    assert_eq!(code(&old.calls(2)), (401, "device_not_paired"));
    assert_eq!(code(&raw(old.tunnel, "GET", "/api/nodes/primary/incoming", &old.headers, "")), (401, "device_not_paired"));
}

/// The person reads how old the copy is and what it lacks before any yes, and
/// reading changes nothing.
/// @covers RUSTSRV-31
#[test]
fn a_preview_says_how_old_the_copy_is_and_changes_nothing() {
    let (server, _) = secondary("claim-preview", Some("cp 'REPLICA' \"$TOPICS_RESTORE_OUTPUT\""));
    let replica = server.root.join("replica.db");
    snapshot_database(&database(&server), &replica).unwrap();
    let copy = Connection::open(&replica).unwrap();
    copy.execute_batch("DELETE FROM messages; DELETE FROM tasks").unwrap();
    copy.execute("INSERT INTO messages (id, session_key, role, timestamp) VALUES ('old', 's', 'user', '2026-01-02T03:04:05.000Z')", []).unwrap();
    drop(copy);

    let (status, preview) = daemon(&server, "/__daemon/primary-claim-preview", "", "{}");
    assert_eq!((status, preview["outcome"].as_str()), (200, Some("preview")), "{preview}\n{}", server.log());
    assert_eq!(preview["newestWrite"], json!("2026-01-02T03:04:05.000Z"), "{preview}");
    assert_eq!((preview["stale"].as_bool(), preview["code"].as_str()), (Some(true), Some("no_primary_signal")), "{preview}");
    assert_eq!(preview["notInTheCopy"], json!(["attachments", "transcripts", "node tokens"]), "{preview}");
    assert!(!server.root.join("topics/primary-preview").exists() && !server.root.join("data/primary-preview").exists());
    assert_eq!(code(&claim(&server, false)), (409, "no_primary_signal"), "still the secondary");
}
