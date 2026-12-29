//! The primary handover without Bun, on the real binary: `/__daemon/primary-*`,
//! the restart that swaps the database, the fence in front of every route and
//! the receiving end of a switch.
//!
//! @covers MACHINE-07
#![cfg(target_os = "linux")]

use std::io::{Read, Write};
use std::net::{IpAddr, TcpListener, TcpStream, UdpSocket};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use topics_server_core::rusqlite::Connection;

mod support;
use support::{Server, WAIT};

struct Answer {
    status: u16,
    body: Value,
}

fn send(addr: (IpAddr, u16), method: &str, path: &str, headers: &str, body: &[u8]) -> Answer {
    let mut stream = TcpStream::connect(addr).unwrap();
    stream.set_read_timeout(Some(WAIT)).unwrap();
    write!(stream, "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n{headers}Content-Length: {}\r\n\r\n", body.len()).unwrap();
    stream.write_all(body).unwrap();
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).unwrap();
    let text = String::from_utf8_lossy(&answer);
    let status = text.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    let body = text.find('{').and_then(|at| serde_json::Deserializer::from_str(&text[at..]).into_iter::<Value>().next()?.ok()).unwrap_or_default();
    Answer { status, body }
}

fn local(server: &Server) -> (IpAddr, u16) {
    (IpAddr::from([127, 0, 0, 1]), server.port())
}

fn daemon(server: &Server, command: &str, body: Value) -> Answer {
    let state: Value = serde_json::from_slice(&std::fs::read(server.root.join("topics/daemon-state.json")).unwrap()).unwrap();
    let headers = format!("Authorization: Bearer {}\r\n", state["token"].as_str().unwrap());
    send(local(server), "POST", &format!("/__daemon/{command}"), &headers, body.to_string().as_bytes())
}

fn new_topic(server: &Server, name: &str) -> Answer {
    send(local(server), "POST", "/api/topics", "Content-Type: application/json\r\n", json!({ "name": name }).to_string().as_bytes())
}

fn open_db(server: &Server, file: &str) -> Connection {
    let db = Connection::open(server.root.join("data").join(file)).unwrap();
    db.busy_timeout(std::time::Duration::from_secs(10)).unwrap();
    db
}

fn topics(server: &Server) -> Vec<String> {
    let db = open_db(server, "topics.db");
    let mut read = db.prepare("SELECT name FROM topics ORDER BY name").unwrap();
    let names = read.query_map([], |r| r.get(0)).unwrap().collect::<Result<_, _>>().unwrap();
    names
}

#[test]
fn primary_claim_restores_the_replica_and_the_restart_makes_this_server_the_primary() {
    let mut server = Server::new("claim", false);
    server.start();
    assert_eq!(new_topic(&server, "from the dead primary").status, 201);
    server.stop();
    let replica = server.root.join("replica.db");
    std::fs::copy(server.root.join("data/topics.db"), &replica).unwrap();
    // This node knows another computer is the primary, at epoch 3.
    std::fs::write(server.root.join("app/primary-state.json"), r#"{"primaryMachineId":"m-mac","epoch":3,"since":null}"#).unwrap();
    server.env.push(("TOPICS_REPLICA_RESTORE_COMMAND".into(), format!("cp {} \"$TOPICS_RESTORE_OUTPUT\"", replica.display())));
    server.start();
    assert_eq!(new_topic(&server, "written after the replica").status, 201);

    let refused = daemon(&server, "primary-claim", json!({}));
    assert_eq!((refused.status, refused.body["code"].as_str()), (409, Some("no_primary_signal")), "{}", refused.body);
    let claimed = daemon(&server, "primary-claim", json!({ "force": true }));
    assert_eq!((claimed.status, claimed.body["epoch"].as_i64()), (200, Some(4)), "{}\n{}", claimed.body, server.log());
    // It stops by itself; the supervisor starts it again.
    server.wait_exit();
    server.start();

    assert_eq!(topics(&server), ["from the dead primary"], "{}", server.log());
    assert!(server.root.join("data/topics.db.prima-4").exists());
    let again = daemon(&server, "primary-claim", json!({ "force": true }));
    assert_eq!(again.body["code"], "already_primary", "{}", again.body);
}

/// A receiver that takes everything. It refuses the first commit, and asks the
/// sender to write while the first file arrives.
struct FakeReceiver {
    port: u16,
    seen: Arc<Mutex<Vec<String>>>,
}

fn fake_receiver(sender: u16) -> FakeReceiver {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen: Arc<Mutex<Vec<String>>> = Arc::default();
    let log = seen.clone();
    std::thread::spawn(move || {
        let mut commits = 0;
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let mut request = Vec::new();
            let mut piece = [0u8; 65536];
            let (head, body) = loop {
                let read = stream.read(&mut piece).unwrap();
                request.extend_from_slice(&piece[..read]);
                let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") else { continue };
                let head = String::from_utf8_lossy(&request[..end]).to_ascii_lowercase();
                let length = head.lines().find_map(|l| l.strip_prefix("content-length: ")).map_or(0, |v| v.parse().unwrap());
                if request.len() >= end + 4 + length || read == 0 {
                    break (head, request[end + 4..].to_vec());
                }
            };
            let line = head.lines().next().unwrap_or_default().to_string();
            let (status, answer) = if line.starts_with("put ") {
                if !log.lock().unwrap().iter().any(|l| l.starts_with("write during")) {
                    let at = (IpAddr::from([127, 0, 0, 1]), sender);
                    let write = send(at, "POST", "/api/topics", "Content-Type: application/json\r\n", br#"{"name":"lost"}"#);
                    log.lock().unwrap().push(format!("write during the upload: {} {}", write.status, write.body["code"]));
                }
                (200, json!({ "ok": true }))
            } else if line.contains("/primary/have") {
                (200, json!({ "have": [] }))
            } else if line.contains("/primary/commit") {
                commits += 1;
                let manifest: Value = serde_json::from_slice(&body).unwrap();
                if commits == 1 {
                    (409, json!({ "code": "wrong_machine", "error": "not me" }))
                } else {
                    (200, json!({ "ok": true, "counts": manifest["counts"] }))
                }
            } else {
                (200, json!({ "state": "restored", "primary": true }))
            };
            log.lock().unwrap().push(line);
            let answer = answer.to_string();
            write!(stream, "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{answer}", answer.len()).unwrap();
        }
    });
    FakeReceiver { port, seen }
}

#[test]
fn primary_switch_fences_ships_and_retires_and_a_refusal_undoes_it() {
    let mut server = Server::new("switch", false);
    server.start();
    let receiver = fake_receiver(server.port());
    open_db(&server, "topics.db")
        .execute(
            "INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, status, base_url, last_heartbeat_at, last_seen_at, created_at, updated_at)
             VALUES ('m-new', 'server', 'new-host', '', '', '0.0.0', 'online', ?1, '', '', '', '')",
            [format!("http://127.0.0.1:{}", receiver.port)],
        )
        .unwrap();
    std::fs::create_dir_all(server.root.join("data/nodes")).unwrap();
    std::fs::write(server.root.join("data/nodes/m-new.token"), "a-node-token-of-enough-length").unwrap();

    let missing = daemon(&server, "primary-switch", json!({}));
    assert_eq!((missing.status, missing.body["code"].as_str()), (400, Some("invalid_input")), "{}", missing.body);
    assert_eq!(daemon(&server, "primary-switch", json!({ "machine": "nobody" })).status, 404);

    let refused = daemon(&server, "primary-switch", json!({ "machine": "server", "drainTimeoutMs": 0 }));
    assert_eq!((refused.status, refused.body["step"].as_str()), (409, Some("commit")), "{}\n{}", refused.body, server.log());
    // Undone: this server writes again.
    assert_eq!(new_topic(&server, "after the refusal").status, 201, "{}", server.log());
    let during = receiver.seen.lock().unwrap().iter().find(|l| l.starts_with("write during")).cloned().unwrap();
    assert_eq!(during, "write during the upload: 409 \"primary_moved\"");

    let switched = daemon(&server, "primary-switch", json!({ "machine": "m-new" }));
    assert_eq!((switched.status, switched.body["outcome"].as_str(), switched.body["epoch"].as_i64()), (200, Some("switched"), Some(1)), "{}\n{}", switched.body, server.log());
    server.wait_exit();
    server.start();
    assert!(server.root.join("data/topics.db.prima-1").exists(), "{}", server.log());
    let write = new_topic(&server, "too late");
    assert_eq!((write.status, write.body["code"].as_str()), (409, Some("primary_moved")));
    assert_eq!(daemon(&server, "primary-reclaim", json!({})).body["code"], "not_uncertain");
}

#[test]
fn a_boot_on_an_unanswered_commit_refuses_writes_until_reclaimed() {
    let mut server = Server::new("uncertain", false);
    server.start();
    server.stop();
    std::fs::write(server.root.join("app/primary-retired.json"), r#"{"epoch":2,"toMachineId":"m-new","toName":"server","at":"","phase":"sent"}"#).unwrap();
    server.start();
    let write = new_topic(&server, "fenced");
    assert_eq!((write.status, write.body["code"].as_str()), (409, Some("primary_moved")), "{}", server.log());
    let back = daemon(&server, "primary-reclaim", json!({}));
    assert_eq!((back.status, back.body["epoch"].as_i64()), (200, Some(3)), "{}", back.body);
    server.wait_exit();
    server.start();
    assert_eq!(new_topic(&server, "back").status, 201, "{}", server.log());
}

/// The address another computer would call from: the gate trusts a loopback
/// caller without asking which device it is.
fn outside_address() -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    socket.local_addr().ok().map(|a| a.ip()).filter(|ip| !ip.is_loopback())
}

fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn the_receiver_commits_a_staged_switch_and_boots_as_the_primary() {
    let Some(ip) = outside_address() else {
        eprintln!("SKIPPED: no address but loopback on this computer");
        return;
    };
    let mut server = Server::new("receive", false);
    server.env.push(("SERVER_HOST".into(), "0.0.0.0".into()));
    server.start();
    let token = "f".repeat(64);
    let db = open_db(&server, "topics.db");
    let id: String = db.query_row("SELECT id FROM machines", [], |r| r.get(0)).unwrap();
    db.execute_batch(&format!(
        "INSERT INTO people (id, display_name, created_at, updated_at) VALUES ('me', 'me', 1, 1);
         INSERT INTO installation_owners (person_id, added_at) VALUES ('me', 1);
         INSERT INTO devices (id, name, token_hash, created_at, person_id) VALUES ('dev-primary', 'primary', '{}', CAST(strftime('%s','now') AS INTEGER) * 1000, 'me');
         INSERT OR IGNORE INTO primary_state (id, epoch) VALUES (1, 0);
         UPDATE primary_state SET channel_device_id = 'dev-primary', channel_machine_id = 'm-mac' WHERE id = 1;",
        sha(token.as_bytes())
    ))
    .unwrap();
    // The primary's database: this one, with a topic of its own.
    let bundle = server.root.join("bundle.db");
    db.execute("VACUUM INTO ?1", [bundle.to_string_lossy()]).unwrap();
    let shipped = Connection::open(&bundle).unwrap();
    shipped.execute("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) SELECT 't-shipped', 'shipped', 'shipped', 'topic:shipped', datetime(), datetime()", []).unwrap();
    let count = |table: &str| shipped.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get::<_, i64>(0)).unwrap();
    let counts = json!({ "tasks": count("tasks"), "messages": count("messages"), "topics": count("topics") });
    drop((shipped, db));
    let bytes = std::fs::read(&bundle).unwrap();
    let secret = "s".repeat(64);
    let manifest = json!({
        "version": 1, "epoch": 5, "toMachineId": id, "toHostname": topics_server_fleet::machine::host::hostname(), "fromMachineId": "m-mac",
        "createdAt": "", "counts": counts, "confirmSha256": sha(secret.as_bytes()),
        "files": [{ "name": "topics.db", "size": bytes.len(), "sha256": sha(&bytes) }],
    });

    let at = (ip, server.port());
    let device = format!("Cookie: topics_device={token}\r\n");
    let staged = send(at, "PUT", "/api/nodes/primary/incoming?name=topics.db&offset=0", &device, &bytes);
    assert_eq!(staged.status, 200, "{}\n{}", staged.body, server.log());
    let committed = send(at, "POST", "/api/nodes/primary/commit", &device, manifest.to_string().as_bytes());
    assert_eq!((committed.status, &committed.body["counts"]), (200, &counts), "{}\n{}", committed.body, server.log());
    server.wait_exit();
    server.start();

    let confirm = send(local(&server), "GET", "/api/nodes/primary/confirm", &format!("x-topics-switch-confirm: {secret}\r\n"), b"");
    assert_eq!((confirm.body["state"].as_str(), confirm.body["primary"].as_bool()), (Some("restored"), Some(true)), "{}\n{}", confirm.body, server.log());
    assert_eq!(topics(&server), ["shipped"]);
}

#[test]
fn with_the_lease_configured_nothing_moves_the_primary_around_it() {
    let mut server = Server::new("leased", false);
    // Incomplete on purpose: no bucket, no credentials, and no store is ever called.
    server.env.push((topics_server_fleet::primary::store::LEASE_ENDPOINT_ENV.into(), "https://lease.example.test".into()));
    server.start();
    let claim = daemon(&server, "primary-claim", json!({ "force": true }));
    assert_eq!((claim.status, claim.body["code"].as_str()), (409, Some("lease_config_broken")), "{}\n{}", claim.body, server.log());
    let switch = daemon(&server, "primary-switch", json!({}));
    assert_eq!((switch.status, switch.body["code"].as_str(), switch.body["step"].as_str()), (409, Some("lease_on"), Some("check")), "{}", switch.body);
    let reclaim = daemon(&server, "primary-reclaim", json!({}));
    assert_eq!((reclaim.status, reclaim.body["code"].as_str()), (409, Some("lease_on")), "{}", reclaim.body);
}
