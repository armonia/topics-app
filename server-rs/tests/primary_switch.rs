//! Moving the primary through the real routes: the real binary on folders of its
//! own, handing over to a fake node, and receiving as the node.
#![cfg(unix)]

mod support;

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use support::Server;
use topics_server_core::rusqlite::{params, Connection};
use topics_server_fleet::machine::host::hostname;
use topics_server_fleet::ports::primary::{InstanceEntry, InstanceFiles};
use topics_server_fleet::primary::order::order_fields;
use topics_server_fleet::primary::switch::{snapshot_database, verify_database_file, CommitLocal, CommitVerdict, ManifestFile, Switch};
use topics_server_metering::machine::node_token::write_node_token;

/// `RESTART_ASKED`: the code a server ends with when it is to be started again.
const RESTART: i32 = 76;
const PEER_TOKEN: &str = "peer-token-0123456789abcdef0123456789abcdef";
const SENDER_TOKEN: &str = "sender-token-0123456789abcdef0123456789abcdef";

struct Instance;

impl InstanceFiles for Instance {
    fn entries(&self) -> Vec<InstanceEntry> {
        use topics_server_shared::server::instance_files::INSTANCE_ENTRIES;
        INSTANCE_ENTRIES.iter().filter_map(|e| serde_json::to_value(e).and_then(serde_json::from_value).ok()).collect()
    }
    fn id_segment(&self) -> String {
        topics_server_shared::server::instance_files::ID_SEGMENT.to_string()
    }
    fn find_cli_transcript(&self, _: &str, _: &Path) -> Option<PathBuf> {
        None
    }
    fn decode_column(&self, _: &[u8]) -> Option<String> {
        None
    }
}

fn hex_of(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// One request on a connection of its own.
fn raw(port: u16, method: &str, path: &str, headers: &str, body: &[u8]) -> (u16, Value) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.set_read_timeout(Some(support::WAIT)).unwrap();
    write!(stream, "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n{headers}Content-Length: {}\r\n\r\n", body.len()).unwrap();
    stream.write_all(body).unwrap();
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).unwrap();
    let text = String::from_utf8_lossy(&answer);
    let status = text.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    let json = text.find('{').and_then(|at| serde_json::Deserializer::from_str(&text[at..]).into_iter::<Value>().next()?.ok());
    (status, json.unwrap_or(Value::Null))
}

fn post(port: u16, path: &str, body: Value) -> (u16, Value) {
    raw(port, "POST", path, "Content-Type: application/json\r\n", body.to_string().as_bytes())
}

/// A write of the interface, outside the routes of the fleet area.
fn write_a_topic(port: u16) -> (u16, Value) {
    post(port, "/api/topics", json!({ "name": "late" }))
}

fn daemon(server: &Server, path: &str, body: Value) -> (u16, Value) {
    // Just after a boot the state file is written a second time, with a new token: read it again.
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let state: Value = serde_json::from_str(&std::fs::read_to_string(server.root.join("topics/daemon-state.json")).unwrap()).unwrap();
        let signed = support::person::signs(path, &body.to_string());
        let headers = format!("Authorization: Bearer {}\r\nContent-Type: application/json\r\n{signed}", state["token"].as_str().unwrap());
        let answer = raw(server.port(), "POST", path, &headers, body.to_string().as_bytes());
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

fn marker_phase(server: &Server) -> Option<String> {
    let text = std::fs::read_to_string(server.root.join("app/primary-retired.json")).ok()?;
    serde_json::from_str::<Value>(&text).ok()?["phase"].as_str().map(str::to_string)
}

#[derive(Clone, Copy, PartialEq)]
enum Node {
    Takes,
    NeverAnswersTheCommit,
    FailsToRestore,
}

#[derive(Default)]
struct Seen {
    /// The verdict of the real receiver checks on the shipped bundle.
    verdict: Option<CommitVerdict>,
    /// The status of a write tried on the sender while it was shipping.
    write_while_shipping: Option<u16>,
    dropped: bool,
    /// The names that were actually shipped.
    shipped: Vec<String>,
}

/// A node that stages and verifies with the real receiver code.
fn node(mode: Node, dir: PathBuf, sender: Arc<AtomicU16>) -> (String, Arc<Mutex<Seen>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let seen = Arc::new(Mutex::new(Seen::default()));
    let out = seen.clone();
    std::thread::spawn(move || {
        let switch = Switch::new(Arc::new(Instance)).unwrap();
        for socket in listener.incoming() {
            let Ok(mut socket) = socket else { return };
            let mut reader = BufReader::new(socket.try_clone().unwrap());
            let mut first = String::new();
            if reader.read_line(&mut first).unwrap_or(0) == 0 {
                continue;
            }
            let mut length = 0;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
                if line == "\r\n" {
                    break;
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let mut parts = first.split(' ');
            let (method, target) = (parts.next().unwrap(), parts.next().unwrap());
            let (path, query) = target.split_once('?').unwrap_or((target, ""));
            let value = |key: &str| query.split('&').find_map(|p| p.strip_prefix(&format!("{key}="))).unwrap_or("").replace("%2F", "/");
            let (status, answer) = match (method, path) {
                ("PUT", "/api/nodes/primary/incoming") => {
                    if seen.lock().unwrap().write_while_shipping.is_none() {
                        let status = write_a_topic(sender.load(Ordering::SeqCst)).0;
                        seen.lock().unwrap().write_while_shipping = Some(status);
                    }
                    seen.lock().unwrap().shipped.push(value("name"));
                    let size = switch.write_incoming_chunk(&dir, &value("name"), value("offset").parse().unwrap(), &body).unwrap();
                    (200, json!({ "ok": true, "size": size }))
                }
                ("POST", "/api/nodes/primary/have") => {
                    let asked: Value = serde_json::from_slice(&body).unwrap();
                    let files: Vec<ManifestFile> = serde_json::from_value(asked["files"].clone()).unwrap();
                    (200, json!({ "have": switch.names_already_copied(&dir, &files, None).unwrap() }))
                }
                ("POST", "/api/nodes/primary/commit") => {
                    let manifest: Value = serde_json::from_slice(&body).unwrap();
                    let local = CommitLocal { hostname: "peer.test", epoch: 0, free_bytes: &|_| None, receive: None };
                    let verdict = switch.commit_incoming(&dir, &manifest, &local).unwrap();
                    let answer = match &verdict {
                        CommitVerdict::Committed(counts) => (200, json!({ "ok": true, "counts": counts })),
                        CommitVerdict::Refused { code, error } => (409, json!({ "code": code, "error": error })),
                    };
                    seen.lock().unwrap().verdict = Some(verdict);
                    if mode == Node::NeverAnswersTheCommit {
                        continue;
                    }
                    answer
                }
                ("GET", "/api/nodes/primary/confirm") if mode == Node::FailsToRestore => (200, json!({ "state": "failed", "error": "disk full" })),
                ("GET", "/api/nodes/primary/confirm") => (200, json!({ "state": "restored", "primary": true })),
                ("POST", "/api/nodes/primary/confirm") => {
                    seen.lock().unwrap().dropped = true;
                    (200, json!({ "ok": true }))
                }
                _ => (404, json!({ "error": "not found" })),
            };
            let answer = answer.to_string();
            let _ = write!(socket, "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{answer}", answer.len());
        }
    });
    (url, out)
}

/// `body` naming the move, as the app asks for it before the person signs.
fn ordered(server: &Server, command: &str, mut body: Value) -> Value {
    let order = server.api_daemon("/__daemon/primary-order", json!({ "command": command, "machine": body["machine"] }));
    for key in ["epoch", "primary", "host"] {
        body[key] = order[key].clone();
    }
    body
}

/// A started server that knows the fake node as a paired machine called `peer`.
fn sender(name: &str, mode: Node) -> (Server, Arc<Mutex<Seen>>) {
    let mut server = Server::new(name, false);
    support::person::register(&mut server);
    server.start();
    let port = Arc::new(AtomicU16::new(server.port()));
    let (url, seen) = node(mode, server.root.join("node"), port);
    let at = "2026-01-01T00:00:00.000Z";
    database(&server)
        .execute(
            "INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, status, last_heartbeat_at, last_seen_at, base_url, created_at, updated_at) \
             VALUES ('node-1', 'peer', 'peer.test', 'x64', 'linux', '1', 'online', ?1, ?1, ?2, ?1, ?1)",
            params![at, url],
        )
        .unwrap();
    write_node_token(&server.root.join("data").to_string_lossy(), "node-1", PEER_TOKEN).unwrap();
    (server, seen)
}

/// @covers RUSTSRV-18
#[test]
fn a_switch_drains_ships_and_retires_this_server() {
    let (mut server, seen) = sender("switch-ok", Node::Takes);
    // Two uploads, one of which was copied to the node ahead of time.
    for (folder, name) in [("data/uploads", "held.txt"), ("data/uploads", "new.txt"), ("node/primary-precopy/uploads", "held.txt")] {
        std::fs::create_dir_all(server.root.join(folder)).unwrap();
        std::fs::write(server.root.join(folder).join(name), name).unwrap();
    }
    let at = "2026-01-01T00:00:00.000Z";
    database(&server)
        .execute_batch(&format!(
            "INSERT INTO scheduled_jobs (id, name, schedule_json, action_json, enabled, created_at, updated_at) \
             VALUES ('job-1', 'nightly', '{{\"kind\":\"every\",\"minutes\":60}}', '{{\"kind\":\"command\"}}', 0, '{at}', '{at}'); \
             INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, created_at, started_at) \
             VALUES ('run-1', 'job-1', 'k', '{at}', 'running', '{at}', '{at}');"
        ))
        .unwrap();

    let (status, report) = daemon(&server, "/__daemon/primary-switch", ordered(&server, "switch", json!({ "machine": "peer", "drainTimeoutMs": 0 })));

    assert_eq!((status, report["outcome"].as_str()), (200, Some("switched")), "{}\n{report}", server.log());
    assert_eq!(report["parked"], json!(["scheduled-run:run-1"]), "{report}");
    let seen = seen.lock().unwrap();
    assert!(matches!(seen.verdict, Some(CommitVerdict::Committed(_))), "{:?}", seen.verdict);
    let shipped = |name: &str| seen.shipped.iter().any(|n| n == name);
    assert!(shipped("topics.db") && shipped("uploads/new.txt") && !shipped("uploads/held.txt"), "{:?}", seen.shipped);
    // Nothing is accepted once the copy is being made.
    assert_eq!(seen.write_while_shipping, Some(409), "{}", server.log());
    assert_eq!(server.wait_exit(), Some(RESTART), "{}", server.log());

    server.start();
    assert_eq!(marker_phase(&server).as_deref(), Some("set-aside"), "{}", server.log());
    assert!(server.root.join("data/topics.db.prima-1").exists() && !server.root.join("data/topics.db").exists());
    let (status, refusal) = write_a_topic(server.port());
    assert_eq!((status, refusal["code"].as_str()), (409, Some("primary_moved")), "{refusal}");
}

/// A scheduled run that cannot be read would be started again by the new
/// primary: the switch stops instead of moving without it.
/// @covers RUSTSRV-18
#[test]
fn a_switch_stops_when_the_scheduled_runs_cannot_be_read() {
    let (server, seen) = sender("switch-unread", Node::Takes);
    database(&server).execute_batch("ALTER TABLE scheduled_job_runs RENAME TO unread_runs").unwrap();

    let (status, report) = daemon(&server, "/__daemon/primary-switch", ordered(&server, "switch", json!({ "machine": "peer", "drainTimeoutMs": 0 })));

    assert_eq!((status, report["outcome"].as_str()), (409, Some("refused")), "{}\n{report}", server.log());
    assert!(report["error"].as_str().is_some_and(|e| e.contains("the scheduled runs in flight could not be read")), "{report}");
    assert!(seen.lock().unwrap().verdict.is_none(), "nothing was committed");
    assert!(write_a_topic(server.port()).0 < 300, "this server stays the primary");
}

/// The new machine does not answer the commit: nothing is guessed, and the way back is a reclaim.
/// @covers RUSTSRV-18
#[test]
fn a_commit_with_no_answer_stays_fenced_until_a_reclaim() {
    let (mut server, _seen) = sender("switch-silent", Node::NeverAnswersTheCommit);

    let (status, report) = daemon(&server, "/__daemon/primary-switch", ordered(&server, "switch", json!({ "machine": "peer" })));

    assert_eq!((status, report["outcome"].as_str()), (502, Some("uncertain")), "{}\n{report}", server.log());
    assert_eq!(marker_phase(&server).as_deref(), Some("uncertain"));
    assert_eq!(write_a_topic(server.port()).1["code"], json!("primary_moved"));
    // The fence is read back at the next boot.
    server.restart("-TERM");
    let (status, refusal) = write_a_topic(server.port());
    assert_eq!((status, refusal["code"].as_str()), (409, Some("primary_moved")), "{refusal}\n{}", server.log());

    let (status, reclaimed) = daemon(&server, "/__daemon/primary-reclaim", ordered(&server, "reclaim", json!({})));
    assert_eq!((status, reclaimed["epoch"].as_i64()), (200, Some(2)), "{reclaimed}");
    assert_eq!(server.wait_exit(), Some(RESTART), "{}", server.log());
    server.start();
    assert_eq!(marker_phase(&server), None);
    // A primary back from away waits for its nodes before it writes; this one never confirms.
    assert_eq!(daemon(&server, "/__daemon/primary-release", json!({})).0, 200);
    let (status, topic) = write_a_topic(server.port());
    assert!(status < 300, "{status} {topic}");
}

/// @covers RUSTSRV-18
#[test]
fn a_restore_that_fails_on_the_node_leaves_this_server_the_primary() {
    let (server, seen) = sender("switch-undo", Node::FailsToRestore);

    let (status, report) = daemon(&server, "/__daemon/primary-switch", ordered(&server, "switch", json!({ "machine": "peer" })));

    assert_eq!((status, report["outcome"].as_str(), report["step"].as_str()), (409, Some("refused"), Some("abandon")), "{}\n{report}", server.log());
    assert!(seen.lock().unwrap().dropped, "the node keeps no copy");
    assert_eq!(marker_phase(&server), None);
    let (status, topic) = write_a_topic(server.port());
    assert!(status < 300, "{status} {topic}");
}

/// The other end: this server is the node, and the bundle comes over its channel.
/// @covers RUSTSRV-18
#[test]
fn a_node_takes_a_commit_restarts_and_comes_back_as_the_primary() {
    let mut server = Server::new("switch-receive", false);
    support::person::register(&mut server);
    // The sender comes from another machine: loopback would make it the owner, with no device.
    let tunnel = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    server.env.push(("TOPICS_TUNNEL_HTTP_PORT".into(), tunnel.to_string()));
    server.start();
    let db = database(&server);
    let local: String = db.query_row("SELECT id FROM machines WHERE hostname = ?1", [hostname()], |r| r.get(0)).unwrap();
    let token = SENDER_TOKEN;
    // The sender's device, as a pairing approved by the owner leaves it.
    db.execute_batch(
        "INSERT OR IGNORE INTO people (id, display_name, created_at, updated_at) VALUES ('me', 'me', 0, 0);
         INSERT OR IGNORE INTO installation_owners (person_id, added_at) VALUES ('me', 0);",
    )
    .unwrap();
    db.execute(
        "INSERT INTO devices (id, name, token_hash, created_at, person_id) VALUES ('sender-device', 'sender', ?1, unixepoch() * 1000, 'me')",
        [hex_of(token.as_bytes())],
    )
    .unwrap();
    db.execute("UPDATE primary_state SET channel_device_id = 'sender-device', channel_machine_id = 'sender-machine' WHERE id = 1", []).unwrap();
    // What the sender ships: a database that says something this one does not.
    let copy = server.root.join("shipped.db");
    snapshot_database(&db, &copy).unwrap();
    Connection::open(&copy).unwrap().execute("UPDATE machines SET name = 'from-the-sender' WHERE id = ?1", [&local]).unwrap();
    drop(db);
    let bytes = std::fs::read(&copy).unwrap();
    let secret = "s".repeat(64);
    let manifest = json!({
        "version": 1, "epoch": 1, "toMachineId": local, "toHostname": hostname(), "fromMachineId": "sender-machine",
        "createdAt": "2026-01-01T00:00:00.000Z", "counts": verify_database_file(&copy).unwrap(),
        "files": [{ "name": "topics.db", "size": bytes.len(), "sha256": hex_of(&bytes) }],
        "confirmSha256": hex_of(secret.as_bytes()),
    });
    let as_sender = format!("Cookie: topics_device={token}\r\n");

    let commit = |proof: Value| {
        let (status, answer) = raw(tunnel, "PUT", "/api/nodes/primary/incoming?name=topics.db&offset=0", &as_sender, &bytes);
        assert_eq!(status, 200, "{}\n{answer}", server.log());
        let mut manifest = manifest.clone();
        manifest["proof"] = proof;
        raw(tunnel, "POST", "/api/nodes/primary/commit", &as_sender, manifest.to_string().as_bytes())
    };
    let order = |scalar: u8, epoch: i64| {
        let said = order_fields(epoch, &local, &hostname());
        serde_json::to_value(support::person::order(scalar, "/__daemon/primary-switch", &said)).unwrap()
    };
    // The sender's token is a file: with it alone, or with a key nobody installed,
    // or with the person's order for another epoch, this database is not replaced.
    for (what, proof) in [("no order", Value::Null), ("an agent's key", order(9, 1)), ("another epoch", order(support::person::PERSON, 7))] {
        let (status, refusal) = commit(proof);
        assert_eq!((status, refusal["code"].as_str()), (403, Some("person_only")), "{what}: {refusal}\n{}", server.log());
    }
    let (status, answer) = commit(order(support::person::PERSON, 1));
    assert_eq!(status, 200, "{}\n{answer}", server.log());
    assert_eq!(server.wait_exit(), Some(RESTART), "{}", server.log());

    server.start();
    let confirm = format!("x-topics-switch-confirm: {secret}\r\n");
    let (status, restored) = raw(tunnel, "GET", "/api/nodes/primary/confirm", &confirm, b"");
    assert_eq!((status, restored["state"].as_str(), restored["primary"].as_bool()), (200, Some("restored"), Some(true)), "{restored}\n{}", server.log());
    let name: String = database(&server).query_row("SELECT name FROM machines WHERE id = ?1", [&local], |r| r.get(0)).unwrap();
    assert_eq!(name, "from-the-sender");
}
