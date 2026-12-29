//! `bun run primary claim`, `switch` and `reclaim` against the real program:
//! the commands `scripts/primary.ts` sends to `/__daemon/*`, the restarts the
//! server asks for, and the fence in front of its routes. The receiver of the
//! switch is a stand-in that keeps what it got, which is then handed to a
//! second real server.
#![cfg(unix)]

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use topics_server_core::rusqlite::Connection;

mod support;
use support::{Server, WAIT};

fn answer_of(mut stream: TcpStream) -> (u16, Value) {
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).unwrap();
    let text = String::from_utf8_lossy(&answer);
    let status = text.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap_or_default();
    let body = text.split_once("\r\n\r\n").map_or("", |(_, body)| body);
    let body = body.find('{').and_then(|at| serde_json::Deserializer::from_str(&body[at..]).into_iter::<Value>().next()?.ok());
    (status, body.unwrap_or_default())
}

fn request(server: &Server, method: &str, path: &str, body: Value) -> (u16, Value) {
    answer_of(server.open(method, path, &body))
}

/// As `scripts/primary.ts` asks: with the token of the state file.
fn command_stream(server: &Server, command: &str, body: Value) -> TcpStream {
    let state: Value = serde_json::from_slice(&std::fs::read(server.root.join("topics/daemon-state.json")).unwrap()).unwrap();
    let auth = format!("Authorization: Bearer {}\r\n", state["token"].as_str().unwrap());
    server.open_with("POST", &format!("/__daemon/primary-{command}"), &auth, &body)
}

fn command(server: &Server, name: &str, body: Value) -> (u16, Value) {
    answer_of(command_stream(server, name, body))
}

/// `DATA_DIR` of the test server: the state folder, and the database in it.
fn database(server: &Server) -> PathBuf {
    server.root.join("data/topics.db")
}

fn sql(path: &Path) -> Connection {
    let db = Connection::open(path).unwrap();
    db.busy_timeout(WAIT).unwrap();
    db
}

fn project(server: &Server, name: &str) -> (u16, Value) {
    let dir = server.root.join("home").join(name);
    std::fs::create_dir_all(&dir).unwrap();
    request(server, "POST", "/api/projects", json!({ "name": name, "path": dir }))
}

fn projects(server: &Server) -> String {
    server.api("GET", "/api/projects", json!(null)).to_string()
}

fn set_primary(server: &Server, machine: &str, epoch: i64) {
    std::fs::write(server.root.join("app/primary-state.json"), json!({ "primaryMachineId": machine, "epoch": epoch, "since": null }).to_string()).unwrap();
}

#[test]
fn a_claim_restores_the_replica_and_the_server_starts_again_as_the_primary() {
    // The computer that dies, and the replica it leaves behind.
    let mut mac = Server::new("claim-mac", false);
    mac.start();
    assert_eq!(project(&mac, "from-the-mac").0 / 100, 2);
    let replica = mac.root.join("replica.db");
    sql(&database(&mac)).execute("VACUUM INTO ?1", [replica.to_str().unwrap()]).unwrap();

    let mut node = Server::new("claim-node", false);
    set_primary(&node, "m-mac", 3);
    node.env = vec![("TOPICS_REPLICA_RESTORE_COMMAND".into(), format!("cp '{}' \"$TOPICS_RESTORE_OUTPUT\"", replica.display()))];
    node.start();

    // Without the token nobody claims anything.
    assert_eq!(request(&node, "POST", "/__daemon/primary-claim", json!({ "force": true })).0, 401);
    let (status, refused) = command(&node, "claim", json!({ "force": false }));
    assert_eq!((status, refused["code"].as_str()), (409, Some("no_primary_signal")), "{refused}");

    let (status, report) = command(&node, "claim", json!({ "force": true }));
    assert_eq!((status, report["outcome"].as_str(), report["epoch"].as_i64()), (200, Some("claimed"), Some(4)), "{report}\n{}", node.log());
    node.wait_exit();
    node.start();

    let db = database(&node);
    assert!(PathBuf::from(format!("{}.prima-4", db.display())).exists(), "{}", node.log());
    assert!(projects(&node).contains("from-the-mac"), "{}", node.log());
    let (status, again) = command(&node, "claim", json!({ "force": true }));
    assert_eq!((status, again["code"].as_str()), (409, Some("already_primary")), "{again}");
    assert_eq!(project(&node, "written-after").0 / 100, 2);
}

/// One request the stand-in got: method, path with query, headers, body.
struct Got {
    method: String,
    path: String,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

fn read_request(stream: &TcpStream) -> Option<Got> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut line = String::new();
    reader.read_line(&mut line).ok().filter(|n| *n > 0)?;
    let mut first = line.split(' ');
    let (method, path) = (first.next()?.to_string(), first.next()?.to_string());
    let mut headers = BTreeMap::new();
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).ok()?;
        let Some((name, value)) = line.trim_end().split_once(": ") else { break };
        headers.insert(name.to_ascii_lowercase(), value.to_string());
    }
    let mut body = vec![0; headers.get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0)];
    reader.read_exact(&mut body).ok()?;
    Some(Got { method, path, headers, body })
}

/// The bundle a receiver staged, and what it was told.
#[derive(Default)]
struct Kept {
    files: BTreeMap<String, Vec<u8>>,
    manifest: Value,
    secret: String,
    cookie: String,
}

struct StandIn {
    url: String,
    kept: Arc<Mutex<Kept>>,
    /// Told when the commit arrived.
    committing: Receiver<()>,
    /// The status the commit is answered with: 200 takes it.
    answer: Sender<u16>,
}

fn stand_in(dir: PathBuf) -> StandIn {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let kept = Arc::new(Mutex::new(Kept::default()));
    let (arrived, committing) = std::sync::mpsc::channel();
    let (answer, answers) = std::sync::mpsc::channel::<u16>();
    let held = kept.clone();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let Some(got) = read_request(&stream) else { continue };
            let (status, body) = match (got.method.as_str(), got.path.split('?').next().unwrap()) {
                ("PUT", "/api/nodes/primary/incoming") => {
                    let query = url::form_urlencoded::parse(got.path.split_once('?').unwrap().1.as_bytes()).into_owned().collect::<BTreeMap<_, _>>();
                    let mut kept = held.lock().unwrap();
                    kept.cookie = got.headers.get("cookie").cloned().unwrap_or_default();
                    let file = kept.files.entry(query["name"].clone()).or_default();
                    assert_eq!(file.len().to_string(), query["offset"]);
                    file.extend(got.body);
                    (200, json!({ "ok": true }))
                }
                ("POST", "/api/nodes/primary/have") => (200, json!({ "have": [] })),
                ("POST", "/api/nodes/primary/commit") => {
                    let manifest: Value = serde_json::from_slice(&got.body).unwrap();
                    let copy = dir.join("received.db");
                    std::fs::write(&copy, &held.lock().unwrap().files["topics.db"]).unwrap();
                    let db = sql(&copy);
                    let count = |t: &str| db.query_row(&format!("SELECT COUNT(*) FROM {t}"), [], |r| r.get::<_, i64>(0)).unwrap();
                    let counts = json!({ "tasks": count("tasks"), "messages": count("messages"), "topics": count("topics") });
                    held.lock().unwrap().manifest = manifest;
                    arrived.send(()).unwrap();
                    let status = answers.recv_timeout(WAIT).unwrap_or(500);
                    (status, if status == 200 { json!({ "ok": true, "counts": counts }) } else { json!({ "error": "boom" }) })
                }
                ("GET", "/api/nodes/primary/confirm") => {
                    held.lock().unwrap().secret = got.headers["x-topics-switch-confirm"].clone();
                    (200, json!({ "state": "restored", "primary": true }))
                }
                _ => (404, json!({ "error": "not found" })),
            };
            let body = body.to_string();
            let _ = write!(stream, "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", body.len());
        }
    });
    StandIn { url, kept, committing, answer }
}

/// `node` as a paired machine of `server`, at `url`.
fn pair(server: &Server, url: &str) {
    sql(&database(server))
        .execute(
            "INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, last_heartbeat_at, last_seen_at, created_at, updated_at, base_url) \
             VALUES ('m-node', 'node', 'node-box', 'x64', 'linux', '1', 'x', 'x', 'x', 'x', ?1)",
            [url],
        )
        .unwrap();
    let state = server.root.join("data");
    std::fs::create_dir_all(state.join("nodes")).unwrap();
    std::fs::write(state.join("nodes/m-node.token"), "node-token-0123456789\n").unwrap();
}

/// `request`, with the body as bytes and the device of the primary's channel. Through the
/// tunnel door: a caller on loopback is the owner and has no device, in Bun too.
fn as_channel(port: u16, method: &str, path: &str, body: &[u8]) -> (u16, Value) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.set_read_timeout(Some(WAIT)).unwrap();
    write!(
        stream,
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nCookie: topics_device=channel-token\r\nContent-Length: {}\r\n\r\n",
        body.len()
    )
    .unwrap();
    stream.write_all(body).unwrap();
    answer_of(stream)
}

#[test]
fn a_switch_hands_the_database_over_and_the_old_primary_refuses_writes() {
    let mut old = Server::new("switch-old", false);
    old.start();
    assert_eq!(project(&old, "travels").0 / 100, 2);

    let (status, refused) = command(&old, "switch", json!({ "machine": "" }));
    assert_eq!((status, refused["code"].as_str()), (400, Some("invalid_input")), "{refused}");
    let (status, refused) = command(&old, "switch", json!({ "machine": "nobody" }));
    assert_eq!((status, refused["code"].as_str()), (404, Some("unknown_machine")), "{refused}");

    let receiver = stand_in(old.root.clone());
    pair(&old, "http://192.168.1.20:3333");
    let (status, refused) = command(&old, "switch", json!({ "machine": "node" }));
    assert_eq!((status, refused["code"].as_str()), (409, Some("plain_channel")), "{refused}");
    sql(&database(&old)).execute("UPDATE machines SET base_url = ?1 WHERE id = 'm-node'", [&receiver.url]).unwrap();

    // A scheduled run still going when the drain is over is closed here, so it travels closed.
    let db = sql(&database(&old));
    db.execute_batch(
        "INSERT INTO scheduled_jobs (id, name, schedule_json, action_json, enabled, created_at, updated_at)
           VALUES ('j1', 'nightly', '{\"kind\":\"every\",\"minutes\":60}', '{\"kind\":\"command\",\"argv\":[\"true\"],\"cwd\":\"/\"}', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
         INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, created_at)
           VALUES ('r1', 'j1', 'k', '2026-01-01T00:00:00.000Z', 'running', '2026-01-01T00:00:00.000Z');",
    )
    .unwrap();
    drop(db);

    let switching = command_stream(&old, "switch", json!({ "machine": "node", "drainTimeoutMs": 0 }));
    receiver.committing.recv_timeout(WAIT).unwrap_or_else(|_| panic!("no commit:\n{}", old.log()));
    // The commit is on its way: fenced, and nothing writes the database.
    let (status, moved) = project(&old, "too-late");
    assert_eq!((status, moved["code"].as_str()), (409, Some("primary_moved")), "{moved}");
    assert!(projects(&old).contains("travels"));
    let other = Connection::open(database(&old)).unwrap();
    assert!(other.execute("UPDATE machines SET name = name", []).is_err(), "the database still takes writes");
    drop(other);
    let (status, busy) = command(&old, "switch", json!({ "machine": "node" }));
    assert_eq!((status, busy["code"].as_str()), (409, Some("switch_in_progress")), "{busy}");
    let (status, busy) = command(&old, "reclaim", json!({}));
    assert_eq!((status, busy["code"].as_str()), (409, Some("switch_in_progress")), "{busy}");

    receiver.answer.send(200).unwrap();
    let (status, report) = answer_of(switching);
    assert_eq!((status, report["outcome"].as_str(), report["epoch"].as_i64()), (200, Some("switched"), Some(1)), "{report}\n{}", old.log());
    assert_eq!(report["parked"], json!(["scheduled-run:r1"]), "{report}");
    let run: String = sql(&old.root.join("received.db")).query_row("SELECT status FROM scheduled_job_runs WHERE id = 'r1'", [], |r| r.get(0)).unwrap();
    assert_eq!(run, "cancelled");
    old.wait_exit();
    old.start();
    let db = database(&old);
    assert!(PathBuf::from(format!("{}.prima-1", db.display())).exists(), "{}", old.log());
    let (status, moved) = project(&old, "still-too-late");
    assert_eq!((status, moved["code"].as_str()), (409, Some("primary_moved")), "{moved}");

    // The same bundle, handed to a real receiver. It runs on this computer, so the manifest
    // names this computer and the row the copy has for it.
    let kept = receiver.kept.lock().unwrap();
    let copy = sql(&old.root.join("received.db"));
    let (local_id, hostname): (String, String) =
        copy.query_row("SELECT id, hostname FROM machines WHERE id != 'm-node'", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    let mut manifest = kept.manifest.clone();
    manifest["toHostname"] = hostname.into();
    manifest["toMachineId"] = local_id.into();
    assert_eq!(kept.cookie, "topics_device=node-token-0123456789");

    let mut new = Server::new("switch-new", false);
    let tunnel = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    new.env = vec![("TOPICS_TUNNEL_PORT".into(), tunnel.to_string())];
    new.start();
    let hash: String = Sha256::digest(b"channel-token").iter().map(|b| format!("{b:02x}")).collect();
    let db = sql(&database(&new));
    // A device of the owner, as a pairing leaves it.
    db.execute(
        "INSERT INTO devices (id, name, token_hash, created_at, role, person_id) \
         VALUES ('d-primary', 'primary', ?1, CAST(unixepoch() * 1000 AS INTEGER), 'owner', (SELECT person_id FROM installation_owners LIMIT 1))",
        [hash],
    )
    .unwrap();
    db.execute("INSERT OR IGNORE INTO primary_state (id, epoch) VALUES (1, 0)", []).unwrap();
    db.execute("UPDATE primary_state SET channel_device_id = 'd-primary', channel_machine_id = 'm-old' WHERE id = 1", []).unwrap();
    drop(db);
    // The DB first, as the sender ships it: its first chunk clears the staging folder.
    let db_first = kept.files.get_key_value("topics.db").into_iter().chain(kept.files.iter().filter(|(name, _)| *name != "topics.db"));
    for (name, bytes) in db_first {
        let name: String = url::form_urlencoded::byte_serialize(name.as_bytes()).collect();
        let (status, said) = as_channel(tunnel, "PUT", &format!("/api/nodes/primary/incoming?name={name}&offset=0"), bytes);
        assert_eq!(status, 200, "{said}\n{}", new.log());
    }
    let (status, committed) = as_channel(tunnel, "POST", "/api/nodes/primary/commit", manifest.to_string().as_bytes());
    assert_eq!((status, committed["ok"].as_bool()), (200, Some(true)), "{committed}\n{}", new.log());
    new.wait_exit();
    new.start();
    assert!(projects(&new).contains("travels"), "{}", new.log());
    let stream = new.open_with("GET", "/api/nodes/primary/confirm", &format!("x-topics-switch-confirm: {}\r\n", kept.secret), &json!(null));
    let (status, confirmed) = answer_of(stream);
    assert_eq!((status, confirmed["state"].as_str(), confirmed["primary"].as_bool()), (200, Some("restored"), Some(true)), "{confirmed}\n{}", new.log());
}

#[test]
fn a_commit_without_an_answer_keeps_the_fence_across_a_restart_until_the_reclaim() {
    let mut server = Server::new("uncertain", false);
    server.start();
    let receiver = stand_in(server.root.clone());
    pair(&server, &receiver.url);
    let (status, refused) = command(&server, "reclaim", json!({}));
    assert_eq!((status, refused["code"].as_str()), (409, Some("not_retired")), "{refused}");

    let switching = command_stream(&server, "switch", json!({ "machine": "node", "drainTimeoutMs": 0 }));
    receiver.committing.recv_timeout(WAIT).unwrap_or_else(|_| panic!("no commit:\n{}", server.log()));
    receiver.answer.send(500).unwrap();
    let (status, report) = answer_of(switching);
    assert_eq!((status, report["outcome"].as_str()), (502, Some("uncertain")), "{report}\n{}", server.log());

    // The restart: the marker on disk brings the fence back.
    server.restart("-TERM");
    let (status, moved) = project(&server, "fenced");
    assert_eq!((status, moved["code"].as_str()), (409, Some("primary_moved")), "{moved}\n{}", server.log());
    let other = Connection::open(database(&server)).unwrap();
    assert!(other.execute("UPDATE machines SET name = name", []).is_err(), "the database still takes writes:\n{}", server.log());
    drop(other);

    let (status, back) = command(&server, "reclaim", json!({}));
    assert_eq!((status, back["epoch"].as_i64()), (200, Some(2)), "{back}\n{}", server.log());
    server.wait_exit();
    server.start();
    // A primary with a paired node waits for it before it writes; this node never answers.
    let (status, waiting) = project(&server, "waiting");
    assert_eq!((status, waiting["code"].as_str()), (503, Some("primary_waiting_for_nodes")), "{waiting}\n{}", server.log());
    assert_eq!(command(&server, "release", json!({})).0, 200);
    assert_eq!(project(&server, "written-again").0 / 100, 2, "{}", server.log());
}
