//! What holds a primary to one computer and to the person: it is recorded at
//! epoch 1 without ever having moved, so a replaced one is refused, and it moves
//! or is taken only with the signature of a key the person installed.
#![cfg(unix)]

mod support;

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use support::{person, Server};
use topics_server_core::rusqlite::{params, Connection};
use topics_server_fleet::primary::order::order_fields;
use topics_server_metering::machine::node_token::write_node_token;

/// `RESTART_ASKED`: the code a server ends with when it is to be started again.
const RESTART: i32 = 76;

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

fn daemon(server: &Server, path: &str, headers: &str) -> (u16, Value) {
    // Just after a boot the state file is written a second time, with a new token: read it again.
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let state: Value = serde_json::from_str(&std::fs::read_to_string(server.root.join("topics/daemon-state.json")).unwrap()).unwrap();
        let owner = format!("Authorization: Bearer {}\r\n{headers}", state["token"].as_str().unwrap());
        let answer = raw(server.port(), "POST", path, &owner, "{}");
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

fn recorded(server: &Server) -> (Option<String>, i64) {
    database(server).query_row("SELECT primary_machine_id, epoch FROM primary_state WHERE id = 1", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
}

fn code(answer: &(u16, Value)) -> (u16, &str) {
    (answer.0, answer.1["code"].as_str().unwrap_or(""))
}

fn started(name: &str) -> Server {
    let mut server = Server::new(name, false);
    person::register(&mut server);
    server.start();
    server
}

/// The token of the state file is read by every process of the user, an agent
/// included: it moves nothing without the person's signature.
/// @covers RUSTSRV-31
#[test]
fn the_primary_moves_only_with_the_persons_signature() {
    let server = started("person-only");
    let interface = "X-Topics-Action-Origin: interface\r\n";
    for command in ["primary-claim", "primary-switch", "primary-reclaim", "primary-release"] {
        let path = format!("/__daemon/{command}");
        assert_eq!(code(&daemon(&server, &path, "")), (403, "person_only"), "{command}\n{}", server.log());
        assert_eq!(code(&daemon(&server, &path, interface)), (403, "person_only"), "{command}");
        // A signature of another command is no signature of this one.
        let other = person::signs("/__daemon/primary-other", "{}");
        assert_eq!(code(&daemon(&server, &path, &other)), (403, "person_only"), "{command}");
    }
    let release = "/api/machines/primary-hold/release";
    assert_eq!(code(&raw(server.port(), "POST", release, interface, "{}")), (403, "person_only"), "{}", server.log());
    // Signed, each one answers for itself.
    assert_eq!(code(&raw(server.port(), "POST", release, &person::signs(release, "{}"), "{}")), (409, "not_waiting"));
    let claim = "/__daemon/primary-claim";
    assert_eq!(code(&daemon(&server, claim, &person::signs(claim, "{}"))), (409, "already_primary"));
}

/// Off macOS, with nobody to ask, the key in the home folder signs ordinary
/// actions; any process of the user writes it, so it never moves the primary.
/// @covers RUSTSRV-31
#[test]
fn a_key_an_agent_writes_in_the_home_folder_moves_nothing() {
    use base64::Engine as _;
    use ed25519_dalek::{Signer as _, SigningKey};
    use sha2::{Digest, Sha256};

    let agent = SigningKey::from_bytes(&[9; 32]);
    let mut server = Server::new("agent-key", false);
    let public = base64::engine::general_purpose::STANDARD.encode(agent.verifying_key().to_bytes());
    std::fs::write(server.root.join("topics/person-key.pub"), public + "\n").unwrap();
    server.start();
    let signs = |target: &str| {
        let ts = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis();
        let nonce = format!("{ts:032x}");
        let digest: String = Sha256::digest(b"{}").iter().map(|b| format!("{b:02x}")).collect();
        let signed = agent.sign(format!("v2\nPOST\n{target}\n{digest}\n{ts}\n{nonce}").as_bytes());
        let signature = base64::engine::general_purpose::STANDARD.encode(signed.to_bytes());
        format!("X-Topics-Action-Origin: interface\r\nX-Topics-Person-Signature: {ts}.{nonce}.{signature}\r\n")
    };
    for command in ["primary-claim", "primary-switch", "primary-reclaim", "primary-release"] {
        let path = format!("/__daemon/{command}");
        std::thread::sleep(Duration::from_millis(5));
        assert_eq!(code(&daemon(&server, &path, &signs(&path))), (403, "person_only"), "{command}\n{}", server.log());
    }
    let release = "/api/machines/primary-hold/release";
    assert_eq!(code(&raw(server.port(), "POST", release, &signs(release), "{}")), (403, "person_only"), "{}", server.log());
}

/// What a node says when it refuses a call: the epoch it follows and, where
/// there is one, the signed order of who took it.
#[derive(Clone)]
struct Claimed {
    epoch: i64,
    signer: Option<u8>,
}

impl Claimed {
    fn answer(&self) -> Value {
        let mut body = json!({ "code": "stale_primary_epoch", "epoch": self.epoch });
        if let Some(signer) = self.signer {
            let said = order_fields(self.epoch, "node-1", "peer.test");
            body["primary"] = json!("node-1");
            body["proof"] = serde_json::to_value(person::order(signer, "/__daemon/primary-claim", &said)).unwrap();
        }
        body
    }
}

/// A node that keeps the headers of every call, and can have been claimed.
fn node(replaced_at: Arc<Mutex<Option<Claimed>>>) -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let heard = Arc::new(Mutex::new(Vec::new()));
    let out = heard.clone();
    std::thread::spawn(move || {
        for socket in listener.incoming() {
            let Ok(mut socket) = socket else { return };
            let mut reader = BufReader::new(socket.try_clone().unwrap());
            let mut head = String::new();
            while reader.read_line(&mut head).unwrap_or(0) > 0 && !head.ends_with("\r\n\r\n") {}
            let head = head.to_ascii_lowercase();
            let declared = head.lines().find_map(|l| l.strip_prefix("x-topics-primary-epoch:")?.trim().parse::<i64>().ok());
            heard.lock().unwrap().push(head);
            // As a node does: only a call that declares an older epoch is told so.
            let (status, answer) = match &*replaced_at.lock().unwrap() {
                Some(claimed) if declared.is_some_and(|d| d < claimed.epoch) => (409, claimed.answer()),
                _ => (503, json!({ "error": "busy" })),
            };
            let answer = answer.to_string();
            let _ = write!(socket, "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{answer}", answer.len());
        }
    });
    (url, out)
}

/// A primary that paired a node before epochs were recorded at pairing.
fn never_moved(name: &str, replaced_at: Arc<Mutex<Option<Claimed>>>) -> (Server, Arc<Mutex<Vec<String>>>) {
    let mut server = started(name);
    let (url, heard) = node(replaced_at);
    let at = "2026-01-01T00:00:00.000Z";
    database(&server)
        .execute(
            "INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, status, last_heartbeat_at, last_seen_at, base_url, created_at, updated_at) \
             VALUES ('node-1', 'peer', 'peer.test', 'x64', 'linux', '1', 'online', ?1, ?1, ?2, ?1, ?1)",
            params![at, url],
        )
        .unwrap();
    write_node_token(&server.root.join("data").to_string_lossy(), "node-1", "peer-token-0123456789abcdef0123456789abcdef").unwrap();
    assert_eq!(recorded(&server), (None, 0));
    server.restart("-TERM");
    (server, heard)
}

fn wait_for(what: &str, server: &Server, done: impl Fn() -> bool) {
    let deadline = Instant::now() + support::WAIT;
    while !done() {
        assert!(Instant::now() < deadline, "{what}\n{}", server.log());
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Epoch 1 is only the record of who was always the primary: nothing to wait for.
/// @covers RUSTSRV-31
#[test]
fn a_primary_that_never_moved_declares_epoch_one_and_writes_at_once() {
    let (server, heard) = never_moved("never-moved", Arc::default());
    let (primary, epoch) = recorded(&server);
    assert!(primary.is_some() && epoch == 1, "{primary:?} {epoch}\n{}", server.log());
    let written = raw(server.port(), "POST", "/api/topics", "", &json!({ "name": "early" }).to_string());
    assert!(written.0 < 300, "{written:?}\n{}", server.log());
    wait_for("the node is told the epoch", &server, || heard.lock().unwrap().iter().any(|h| h.contains("x-topics-primary-epoch: 1\r\n")));
}

fn steps_down(mut server: Server) {
    assert_eq!(server.wait_exit(), Some(RESTART), "{}", server.log());
    server.start();
    // Its database is set aside: the marker says who holds the primary now.
    let marker: Value = serde_json::from_str(&std::fs::read_to_string(server.root.join("app/primary-retired.json")).unwrap()).unwrap();
    assert_eq!((marker["epoch"].as_i64(), marker["toMachineId"].as_str()), (Some(2), Some("node-1")), "{marker}\n{}", server.log());
    let written = raw(server.port(), "POST", "/api/topics", "", &json!({ "name": "late" }).to_string());
    assert_eq!(code(&written), (409, "primary_moved"), "{written:?}\n{}", server.log());
}

/// The primary was claimed while it was away: the node says so, with the
/// person's order, and it steps down.
/// @covers RUSTSRV-31
#[test]
fn a_primary_that_never_moved_steps_down_when_it_was_claimed_meanwhile() {
    let claimed = Claimed { epoch: 2, signer: Some(person::PERSON) };
    steps_down(never_moved("never-moved-claimed", Arc::new(Mutex::new(Some(claimed)))).0);
}

/// The claim was signed on the other computer, with its own key: an
/// administrator listed it here.
/// @covers RUSTSRV-31
#[test]
fn a_claim_signed_on_another_computer_counts_once_its_key_is_listed() {
    let replaced_at = Arc::new(Mutex::new(None));
    let (server, _) = never_moved("peer-key", replaced_at.clone());
    person::trust(&server, 3);
    *replaced_at.lock().unwrap() = Some(Claimed { epoch: 2, signer: Some(3) });
    steps_down(server);
}

/// A node's token is a file every process of the user reads: whoever holds it can
/// tell the node anything, and the node's answer alone must not stop the primary.
/// @covers RUSTSRV-31
#[test]
fn a_node_that_claims_an_epoch_nobody_signed_does_not_stop_the_primary() {
    for (name, epoch, signer) in [("unsigned", 999, None), ("agent-signed", 999, Some(9))] {
        let claimed = Claimed { epoch, signer };
        let (server, heard) = never_moved(name, Arc::new(Mutex::new(Some(claimed))));
        wait_for("the primary calls the node", &server, || !heard.lock().unwrap().is_empty());
        wait_for("the answer is judged", &server, || server.log().contains("no signature of the person"));
        let written = raw(server.port(), "POST", "/api/topics", "", &json!({ "name": "still" }).to_string());
        assert!(written.0 < 300, "{name}: {written:?}\n{}", server.log());
        assert!(!server.root.join("app/primary-retired.json").exists(), "{name}\n{}", server.log());
    }
}

/// A node that only took a pairing took itself for the primary and could not claim.
/// @covers RUSTSRV-31
#[test]
fn a_pairing_records_the_primary_on_the_node_which_can_then_claim() {
    let server = started("pair-node");
    let primary = "x-topics-machine-id: old-primary\r\n";
    let asked = raw(server.port(), "POST", "/api/auth/pair/request", primary, &json!({ "name": "old" }).to_string());
    let request = asked.1["requestId"].as_str().unwrap_or_else(|| panic!("{asked:?}\n{}", server.log()));
    let approved = raw(server.port(), "POST", "/api/auth/pair/approve", "", &json!({ "requestId": request }).to_string());
    assert_eq!(approved.0, 200, "{approved:?}\n{}", server.log());
    assert_eq!(recorded(&server), (Some("old-primary".into()), 1), "{}", server.log());
    let claim = "/__daemon/primary-claim";
    let forced = daemon(&server, claim, &person::signs(claim, "{}"));
    assert_eq!(code(&forced), (409, "no_restore_command"), "a secondary: {}", server.log());
}

/// The pairings made before: read once, at the first boot.
/// @covers RUSTSRV-31
#[test]
fn a_node_paired_before_learns_its_primary_at_the_first_boot() {
    for (name, channel) in [("boot-channel", true), ("boot-credential", false)] {
        let mut server = started(name);
        let db = database(&server);
        db.execute("INSERT INTO devices (id, name, token_hash, created_at) VALUES ('old-device', 'old', 'hash', 0)", []).unwrap();
        if channel {
            db.execute("UPDATE primary_state SET channel_device_id = 'old-device', channel_machine_id = 'old-primary'", []).unwrap();
        } else {
            db.execute("INSERT INTO node_devices (device_id, machine_id, created_at) VALUES ('old-device', 'old-primary', 0)", []).unwrap();
        }
        drop(db);
        assert_eq!(recorded(&server), (None, 0));
        server.restart("-TERM");
        assert_eq!(recorded(&server), (Some("old-primary".into()), 1), "{name}\n{}", server.log());
    }
}

/// The node of today: paired before pairings carried the computer's name, so it
/// knows no primary and would take itself for it. The primary's own call says it.
/// @covers RUSTSRV-31
#[test]
fn a_node_that_knows_no_primary_learns_it_from_the_primarys_call() {
    use sha2::{Digest, Sha256};

    let mut server = Server::new("learns", false);
    // Loopback would make the caller the owner, with no device.
    let tunnel = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    server.env.push(("TOPICS_TUNNEL_HTTP_PORT".into(), tunnel.to_string()));
    person::register(&mut server);
    server.start();
    let db = database(&server);
    db.execute_batch(
        "INSERT OR IGNORE INTO people (id, display_name, created_at, updated_at) VALUES ('me', 'me', 0, 0);
         INSERT OR IGNORE INTO installation_owners (person_id, added_at) VALUES ('me', 0);",
    )
    .unwrap();
    let cookie = |device: &str| format!("{device}{}", "c".repeat(40));
    for device in ["server-a", "server-b", "a-person"] {
        let hash: String = Sha256::digest(cookie(device).as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
        db.execute("INSERT INTO devices (id, name, token_hash, created_at, person_id) VALUES (?1, ?1, ?2, unixepoch() * 1000, 'me')", [device, &hash]).unwrap();
    }
    db.execute_batch("INSERT INTO node_devices (device_id, machine_id, created_at) VALUES ('server-a', NULL, 0), ('server-b', NULL, 0)").unwrap();
    drop(db);
    server.restart("-TERM");
    assert_eq!(recorded(&server), (None, 0), "two nameless pairings name nobody");
    let claim = "/__daemon/primary-claim";
    assert_eq!(code(&daemon(&server, claim, &person::signs(claim, "{}"))), (409, "already_primary"));

    let calls = |device: &str, path: &str| {
        let headers = format!("Cookie: topics_device={}\r\nx-topics-primary-epoch: 1\r\nx-topics-primary-machine: the-primary\r\n", cookie(device));
        raw(tunnel, "GET", path, &headers, "")
    };
    calls("a-person", "/api/nodes/capabilities");
    assert_eq!(recorded(&server), (None, 0), "only a server's credential says who commands");
    // With two nameless pairings the node lets neither steer it, the probe's call included.
    assert_eq!(calls("server-b", "/api/nodes/capabilities").0, 403);
    assert_eq!(recorded(&server), (Some("the-primary".into()), 1), "{}", server.log());
    let channel: String = database(&server).query_row("SELECT channel_device_id FROM primary_state", [], |r| r.get(0)).unwrap();
    assert_eq!(channel, "server-b");
    assert_eq!(calls("server-b", "/api/nodes/worktrees").0, 200, "{}", server.log());
    assert_eq!(code(&daemon(&server, claim, &person::signs(claim, "{}"))), (409, "no_restore_command"), "a secondary: {}", server.log());
}
