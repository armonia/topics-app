//! The boot wait between real servers: each on folders of its own and with a
//! computer name of its own, paired through the real routes.
#![cfg(unix)]

mod support;

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use support::{person, Server};
use topics_server_core::rusqlite::{params, Connection};
use topics_server_fleet::primary::order::order_fields;
use topics_server_metering::machine::node_token::{read_node_token, write_node_token};

/// `RESTART_ASKED`: the code a server ends with when it is to be started again.
const RESTART: i32 = 76;
/// Far longer than any test: a wait that ends was ended by the nodes' answers.
const NEVER: &str = "600000";

struct Computer {
    server: Server,
    tunnel: u16,
}

fn computer(name: &str, grace: &str) -> Computer {
    let mut server = Server::new(&format!("hold-{name}"), false);
    let tunnel = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    server.env.push(("TOPICS_TUNNEL_HTTP_PORT".into(), tunnel.to_string()));
    server.env.push(("TOPICS_BENCH_HOSTNAME".into(), format!("{name}.test")));
    server.env.push(("TOPICS_PRIMARY_HOLD_GRACE_MS".into(), grace.into()));
    person::register(&mut server);
    server.start();
    Computer { server, tunnel }
}

fn set_grace(computer: &mut Computer, grace: &str) {
    for (name, value) in &mut computer.server.env {
        if name == "TOPICS_PRIMARY_HOLD_GRACE_MS" {
            *value = grace.into();
        }
    }
}

fn database(server: &Server) -> Connection {
    let db = Connection::open(server.root.join("data/topics.db")).unwrap();
    db.busy_timeout(Duration::from_secs(10)).unwrap();
    db
}

fn wait_for(what: &str, server: &Server, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + support::WAIT;
    while !done() {
        assert!(Instant::now() < deadline, "{what}\n{}", server.log());
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// `primary` pairs `node`, as the two interfaces do.
fn pair(primary: &Computer, node: &Computer) {
    let url = format!("http://127.0.0.1:{}", node.tunnel);
    let opened = primary.server.api("POST", "/api/machines/pair", json!({ "baseUrl": url }));
    let id = opened["pairingId"].as_str().unwrap_or_else(|| panic!("{opened}\n{}", primary.server.log())).to_string();
    let pending = node.server.api("GET", "/api/auth/pair/pending", Value::Null);
    let request = pending["requests"][0]["id"].as_str().unwrap_or_else(|| panic!("{pending}\n{}", node.server.log()));
    node.server.api("POST", "/api/auth/pair/approve", json!({ "requestId": request }));
    wait_for("the pairing lands", &primary.server, || primary.server.api("GET", &format!("/api/machines/pair/{id}"), Value::Null)["state"] != "pending");
}

fn write(server: &Server) -> String {
    let mut answer = Vec::new();
    server.open("POST", "/api/topics", &json!({ "name": "written" })).read_to_end(&mut answer).unwrap();
    String::from_utf8_lossy(&answer).into_owned()
}

fn writes(server: &Server) -> bool {
    write(server).split(' ').nth(1).is_some_and(|status| status.starts_with('2'))
}

fn epoch(server: &Server) -> i64 {
    database(server).query_row("SELECT epoch FROM primary_state WHERE id = 1", [], |r| r.get(0)).unwrap()
}

/// The two computers of most installations: pairing a node must never leave the
/// primary read only at its next start, whether the node is on or off.
/// @covers RUSTSRV-31
#[test]
fn a_primary_with_a_paired_node_writes_right_after_a_restart() {
    let mut a = computer("alone-a", NEVER);
    let b = computer("alone-b", NEVER);
    pair(&a, &b);
    assert_eq!((epoch(&a.server), epoch(&b.server)), (1, 1), "{}", a.server.log());
    a.server.restart("-TERM");
    assert!(writes(&a.server), "node on: {}\n{}", write(&a.server), a.server.log());
    drop(b);
    a.server.restart("-TERM");
    assert!(writes(&a.server), "node off: {}\n{}", write(&a.server), a.server.log());
}

/// After a real switch the new primary waits for the other node: its answer ends
/// the wait, and a node that is off does not keep it for ever.
/// @covers RUSTSRV-31
#[test]
fn after_a_switch_the_new_primary_writes_with_its_node_on_and_off() {
    let mut a = computer("switch-a", NEVER);
    let mut b = computer("switch-b", NEVER);
    let c = computer("switch-c", NEVER);
    pair(&a, &b);
    pair(&a, &c);
    // The probe learns each node's own name, which the switch is addressed to.
    a.server.restart("-TERM");
    wait_for("the nodes are named", &a.server, || {
        let named: i64 = database(&a.server).query_row("SELECT COUNT(*) FROM machines WHERE hostname LIKE 'switch-_.test'", [], |r| r.get(0)).unwrap();
        named == 3
    });

    let mut body = a.server.api_daemon("/__daemon/primary-order", json!({ "command": "switch", "machine": "switch-b.test" }));
    body["machine"] = json!("switch-b.test");
    body["drainTimeoutMs"] = json!(0);
    let body = body.to_string();
    let signed = person::signs("/__daemon/primary-switch", &body);
    let state: Value = serde_json::from_str(&std::fs::read_to_string(a.server.root.join("topics/daemon-state.json")).unwrap()).unwrap();
    let headers = format!("Authorization: Bearer {}\r\n{signed}", state["token"].as_str().unwrap());
    let mut asked = a.server.open_with("POST", "/__daemon/primary-switch", &headers, &serde_json::from_str(&body).unwrap());
    let report = std::thread::spawn(move || {
        let mut answer = Vec::new();
        asked.read_to_end(&mut answer).unwrap();
        String::from_utf8_lossy(&answer).into_owned()
    });
    assert_eq!(b.server.wait_exit(), Some(RESTART), "{}\n{}", a.server.log(), b.server.log());
    b.server.start();
    let report = report.join().unwrap();
    assert!(report.contains("\"outcome\":\"switched\""), "{report}\n{}", a.server.log());
    assert_eq!(epoch(&b.server), 2, "{}", b.server.log());

    // C is on: it says it follows B, and that alone ends the wait.
    wait_for("the node confirms", &b.server, || writes(&b.server));
    assert!(b.server.log().contains("every paired node confirmed"), "{}", b.server.log());
    assert_eq!(epoch(&c.server), 2, "{}", c.server.log());

    b.server.restart("-TERM");
    wait_for("the node confirms again", &b.server, || writes(&b.server));

    // C is off: the wait ends by itself once the grace is over.
    drop(c);
    set_grace(&mut b, "3000");
    b.server.restart("-TERM");
    assert!(write(&b.server).contains("primary_waiting_for_nodes"), "{}", b.server.log());
    wait_for("the silent node is taken as off", &b.server, || writes(&b.server));
    assert!(b.server.log().contains("taken as off"), "{}", b.server.log());
}

/// The primary's token for its node is a file every process of the user reads:
/// with it an agent can call the node as the primary, but the epoch it declares
/// is believed by neither of the two computers.
/// @covers RUSTSRV-31
#[test]
fn an_agent_with_the_node_token_moves_no_epoch_and_stops_nobody() {
    let mut a = computer("token-a", NEVER);
    let b = computer("token-b", NEVER);
    pair(&a, &b);
    let (id, machine): (String, String) = database(&a.server)
        .query_row("SELECT m.id, p.primary_machine_id FROM machines m, primary_state p WHERE m.base_url IS NOT NULL", [], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap();
    let token = read_node_token(&a.server.root.join("data").to_string_lossy(), &id).ok().flatten().expect("the token the agent reads");
    let said = order_fields(999, &machine, "token-a.test");
    let forged = person::order(9, "/__daemon/primary-claim", &said).encode();
    for proof in [String::new(), format!("x-topics-primary-proof: {forged}\r\n")] {
        let headers = format!(
            "Cookie: topics_device={token}\r\nx-topics-primary-epoch: 999\r\nx-topics-primary-machine: {machine}\r\n{proof}"
        );
        let mut answer = Vec::new();
        let mut call = std::net::TcpStream::connect(("127.0.0.1", b.tunnel)).unwrap();
        write!(call, "GET /api/nodes/worktrees HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n{headers}\r\n").unwrap();
        call.read_to_end(&mut answer).unwrap();
        assert!(String::from_utf8_lossy(&answer).starts_with("HTTP/1.1 200"), "the token is good: {}", String::from_utf8_lossy(&answer));
        assert_eq!(epoch(&b.server), 1, "{}", b.server.log());
    }
    a.server.restart("-TERM");
    wait_for("the primary reaches its node", &a.server, || writes(&a.server));
    std::thread::sleep(Duration::from_secs(5));
    assert!(writes(&a.server), "{}\n{}", write(&a.server), a.server.log());
    assert!(!a.server.root.join("app/primary-retired.json").exists(), "{}", a.server.log());
}

/// One request on a connection of its own; status 0 when nothing listens.
fn raw(port: u16, method: &str, path: &str, headers: &str, body: &str) -> (u16, Value) {
    let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)) else { return (0, Value::Null) };
    stream.set_read_timeout(Some(support::WAIT)).unwrap();
    write!(stream, "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\n{headers}Content-Length: {}\r\n\r\n{body}", body.len()).unwrap();
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).unwrap();
    let text = String::from_utf8_lossy(&answer);
    let status = text.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    let json = text.find('{').and_then(|at| serde_json::Deserializer::from_str(&text[at..]).into_iter::<Value>().next()?.ok());
    (status, json.unwrap_or(Value::Null))
}

fn status_of_a_write(server: &Server) -> u16 {
    raw(server.port(), "POST", "/api/topics", "", &json!({ "name": "case" }).to_string()).0
}

fn recorded(server: &Server) -> (Option<String>, i64) {
    database(server).query_row("SELECT primary_machine_id, epoch FROM primary_state WHERE id = 1", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
}

fn set_env(server: &mut Server, name: &str, value: &str) {
    server.env.retain(|(k, _)| k != name);
    server.env.push((name.into(), value.into()));
}

/// A paired node as the database of its primary holds it.
fn node_row(server: &Server, id: &str, url: &str, token: &str) {
    let at = "2026-01-01T00:00:00.000Z";
    database(server)
        .execute(
            "INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, status, last_heartbeat_at, last_seen_at, base_url, created_at, updated_at) \
             VALUES (?1, ?1, ?1 || '.test', 'x64', 'linux', '1', 'online', ?2, ?2, ?3, ?2, ?2)",
            params![id, at, url],
        )
        .unwrap();
    write_node_token(&server.root.join("data").to_string_lossy(), id, token).unwrap();
}

/// A node that is on and has nothing to say.
fn busy_node() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    std::thread::spawn(move || {
        for socket in listener.incoming() {
            let Ok(mut socket) = socket else { return };
            let _ = socket.read(&mut [0; 4096]);
            let _ = write!(socket, "HTTP/1.1 503 X\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{{}}");
        }
    });
    url
}

const DEAD: &str = "http://127.0.0.1:9";

/// A computer of today: epoch 0, two paired nodes, and then another network name.
/// @covers RUSTSRV-31
#[test]
fn todays_primary_is_still_itself_after_the_update_and_a_new_network_name() {
    let mut server = Server::new("hold-today", false);
    set_env(&mut server, "TOPICS_BENCH_HOSTNAME", "first-name.test");
    server.start();
    node_row(&server, "node-1", &busy_node(), "peer-token-0123456789abcdef0123456789abcdef");
    node_row(&server, "node-2", DEAD, "peer-token-0123456789abcdef0123456789abcdeg");
    assert_eq!(recorded(&server), (None, 0));
    server.restart("-TERM");
    let before = recorded(&server);
    assert!(before.0.is_some() && status_of_a_write(&server) < 300, "{before:?}\n{}", server.log());
    set_env(&mut server, "TOPICS_BENCH_HOSTNAME", "second-name.test");
    server.restart("-TERM");
    assert_eq!(recorded(&server), before, "{}", server.log());
    let last = server.log().lines().rfind(|l| l.contains("[primary]")).map(str::to_string);
    assert!(!last.unwrap_or_default().contains("NOT the primary"), "it does not know itself:\n{}", server.log());
}

/// `a` is a primary with `b` paired; `b` holds two pairings that name nobody.
fn nameless_pair(n: &str) -> (Server, Server, u16, String) {
    let mut b = Server::new(&format!("hold-nameless-b{n}"), false);
    set_env(&mut b, "TOPICS_BENCH_HOSTNAME", "b.test");
    let tunnel = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    set_env(&mut b, "TOPICS_TUNNEL_HTTP_PORT", &tunnel.to_string());
    b.start();
    let db = database(&b);
    db.execute_batch(
        "INSERT OR IGNORE INTO people (id, display_name, created_at, updated_at) VALUES ('me', 'me', 0, 0);
         INSERT OR IGNORE INTO installation_owners (person_id, added_at) VALUES ('me', 0);",
    )
    .unwrap();
    for device in ["server-a", "server-b"] {
        let hash: String = Sha256::digest(format!("{device}{}", "c".repeat(40)).as_bytes()).iter().map(|x| format!("{x:02x}")).collect();
        db.execute("INSERT INTO devices (id, name, token_hash, created_at, person_id) VALUES (?1, ?1, ?2, unixepoch() * 1000, 'me')", [device, &hash]).unwrap();
        db.execute("INSERT INTO node_devices (device_id, machine_id, created_at) VALUES (?1, NULL, 0)", [device]).unwrap();
    }
    drop(db);
    b.restart("-TERM");
    let mut a = Server::new(&format!("hold-nameless-a{n}"), false);
    set_env(&mut a, "TOPICS_BENCH_HOSTNAME", "a.test");
    a.start();
    let token = format!("server-b{}", "c".repeat(40));
    node_row(&a, "node-b", &format!("http://127.0.0.1:{tunnel}"), &token);
    (a, b, tunnel, token)
}

/// An agent on the primary's computer: it reads the file of the node's token.
fn agent_declares(a: &Server, tunnel: u16, epoch: i64) -> u16 {
    let token = std::fs::read_to_string(a.root.join("data/nodes/node-b.token")).unwrap();
    let headers = format!("Cookie: topics_device={}\r\nx-topics-primary-epoch: {epoch}\r\nx-topics-primary-machine: evil\r\n", token.trim());
    raw(tunnel, "GET", "/api/nodes/capabilities", &headers, "");
    raw(tunnel, "GET", "/api/nodes/worktrees", &headers, "").0
}

/// Longer than a round of the node probe: the primary meets its node again.
fn keeps_writing(a: &Server, what: &str) {
    let deadline = Instant::now() + Duration::from_secs(40);
    while Instant::now() < deadline {
        let status = status_of_a_write(a);
        assert!((1..300).contains(&status), "{what}: an agent stopped the primary ({status})\n{}", a.log());
        std::thread::sleep(Duration::from_millis(500));
    }
    assert!(!a.root.join("app/primary-retired.json").exists(), "{what}\n{}", a.log());
}

fn learns(b: &Server) {
    let deadline = Instant::now() + Duration::from_secs(45);
    while recorded(b).1 == 0 && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(200));
    }
}

/// @covers RUSTSRV-31
#[test]
fn an_agent_cannot_make_a_node_the_primary_by_naming_it() {
    let (mut a, b, tunnel, token) = nameless_pair("3");
    a.restart("-TERM");
    learns(&b);
    let own: String = database(&b).query_row("SELECT id FROM machines WHERE hostname = 'b.test'", [], |r| r.get(0)).unwrap();
    let headers = format!("Cookie: topics_device={token}\r\nx-topics-primary-epoch: 5\r\nx-topics-primary-machine: {own}\r\n");
    raw(tunnel, "GET", "/api/nodes/worktrees", &headers, "");
    assert_ne!(recorded(&b).0, Some(own), "{}", b.log());
}

/// Nobody answers for the node: the primary writes and says which one.
/// @covers RUSTSRV-31
#[test]
fn a_primary_back_with_its_node_unreachable_names_it() {
    for epoch in [1, 2] {
        let mut a = Server::new(&format!("hold-back-{epoch}"), false);
        person::register(&mut a);
        a.start();
        node_row(&a, "node-1", DEAD, "peer-token-0123456789abcdef0123456789abcdef");
        a.restart("-TERM");
        if epoch == 2 {
            database(&a).execute("UPDATE primary_state SET epoch = 2", []).unwrap();
            let _ = std::fs::remove_file(a.root.join("app/primary-state.json"));
            set_env(&mut a, "TOPICS_PRIMARY_HOLD_GRACE_MS", "3000");
            a.restart("-TERM");
        }
        std::thread::sleep(Duration::from_secs(5));
        assert!(status_of_a_write(&a) < 300, "epoch {epoch}\n{}", a.log());
        if epoch == 2 {
            let hold = raw(a.port(), "GET", "/api/machines/primary-hold", "", "");
            assert_eq!(hold.1["unconfirmed"][0]["id"], "node-1", "{hold:?}\n{}", a.log());
        }
    }
}

/// A node that knows no primary takes no epoch above 1 from a token.
/// @covers RUSTSRV-31
#[test]
fn an_agent_with_the_node_token_teaches_no_false_primary() {
    let (mut a, b, tunnel, _) = nameless_pair("1");
    // Neither does the token of the node's own state file.
    let state: Value = serde_json::from_str(&std::fs::read_to_string(b.root.join("topics/daemon-state.json")).unwrap()).unwrap();
    let bearer = format!("Authorization: Bearer {}\r\nx-topics-primary-epoch: 7\r\nx-topics-primary-machine: evil\r\n", state["token"].as_str().unwrap());
    raw(tunnel, "GET", "/api/nodes/capabilities", &bearer, "");
    raw(b.port(), "GET", "/api/nodes/capabilities", &bearer, "");
    assert_eq!(recorded(&b), (None, 0), "{}", b.log());
    agent_declares(&a, tunnel, 999);
    assert_eq!(recorded(&b), (None, 0), "{}", b.log());
    a.restart("-TERM");
    keeps_writing(&a, "before the node learnt its primary");
}

/// @covers RUSTSRV-31
#[test]
fn an_agent_with_the_node_token_raises_no_epoch_later() {
    let (mut a, b, tunnel, _) = nameless_pair("2");
    a.restart("-TERM");
    learns(&b);
    let learnt = recorded(&b);
    assert_eq!(learnt, recorded(&a), "{}", b.log());
    agent_declares(&a, tunnel, 999);
    assert_eq!(recorded(&b), learnt, "{}", b.log());
    keeps_writing(&a, "after the node learnt its primary");
}

/// The order of a reclaim that is refused would stay valid on disk, and take the
/// role from the new primary in the hands of whoever holds its token.
/// @covers RUSTSRV-31
#[test]
fn a_refused_reclaim_keeps_no_order() {
    let mut a = computer("refused-reclaim", NEVER);
    let marker = json!({ "epoch": 2, "toMachineId": "b", "toName": "b", "at": "x", "phase": "set-aside" });
    std::fs::write(a.server.root.join("app/primary-retired.json"), marker.to_string()).unwrap();
    a.server.restart("-TERM");
    let own: String = serde_json::from_str::<Value>(&std::fs::read_to_string(a.server.root.join("data/primary-local-id.json")).unwrap()).unwrap()["machineId"].as_str().unwrap().into();
    let body = order_fields(3, &own, "refused-reclaim.test").to_string();
    // Just after a boot the state file is written a second time, with a new token.
    let deadline = Instant::now() + Duration::from_secs(10);
    let answer = loop {
        let state: Value = serde_json::from_str(&std::fs::read_to_string(a.server.root.join("topics/daemon-state.json")).unwrap()).unwrap();
        let headers = format!("Authorization: Bearer {}\r\n{}", state["token"].as_str().unwrap(), person::signs("/__daemon/primary-reclaim", &body));
        let answer = raw(a.server.port(), "POST", "/__daemon/primary-reclaim", &headers, &body);
        if answer.0 != 401 || Instant::now() > deadline {
            break answer;
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    assert_eq!((answer.0, answer.1["code"].as_str()), (409, Some("not_uncertain")), "{answer:?}\n{}", a.server.log());
    assert!(!a.server.root.join("app/primary-order.json").exists(), "{}", a.server.log());
}

/// @covers RUSTSRV-31
#[test]
fn a_renamed_primary_is_shown_as_the_primary() {
    let mut server = Server::new("hold-renamed", false);
    set_env(&mut server, "TOPICS_BENCH_HOSTNAME", "first-name.test");
    server.start();
    node_row(&server, "node-1", DEAD, "peer-token-0123456789abcdef0123456789abcdef");
    server.restart("-TERM");
    set_env(&mut server, "TOPICS_BENCH_HOSTNAME", "second-name.test");
    server.restart("-TERM");
    let listed = raw(server.port(), "GET", "/api/machines", "", "").1;
    let own = &listed["localMachineId"];
    assert_eq!(own, &listed["primary"]["primaryMachineId"], "{listed}");
    let shown = |mine: bool| {
        let row = listed["machines"].as_array().unwrap().iter().find(|m| m["baseUrl"].is_null() && (&m["id"] == own) == mine).unwrap();
        (row["hostname"].as_str().unwrap().to_string(), row["status"].as_str().unwrap().to_string())
    };
    assert_eq!(shown(true), ("second-name.test".into(), "online".into()), "{listed}");
    assert_eq!(shown(false), ("first-name.test".into(), "offline".into()), "{listed}");
}

/// Another server on the same folder of Topics, with data of its own.
fn neighbour(of: &Server, name: &str) -> Server {
    let mut other = Server::new(name, false);
    set_env(&mut other, "TOPICS_BENCH_HOSTNAME", "other.test");
    set_env(&mut other, "APP_DATA_DIR", &of.root.join("app").to_string_lossy());
    other
}

fn hold_of(server: &Server) -> Value {
    raw(server.port(), "GET", "/api/machines/primary-hold", "", "").1
}

/// The server inside the app, or one started by hand, shares the folder of Topics with
/// the real one. What it writes there about itself is not about the real one, which
/// may come back under a new network name.
/// @covers RUSTSRV-31
#[test]
fn a_second_server_on_the_same_folder_takes_the_role_from_nobody() {
    let mut real = Server::new("hold-shared-a", false);
    set_env(&mut real, "TOPICS_BENCH_HOSTNAME", "first-name.test");
    real.start();
    node_row(&real, "node-1", DEAD, "peer-token-0123456789abcdef0123456789abcdef");
    real.restart("-TERM");
    let before = recorded(&real);
    assert_eq!(before.1, 1, "{}", real.log());

    let mut second = neighbour(&real, "hold-shared-b");
    second.start();
    assert_eq!(recorded(&second), (None, 0), "it takes the other's primary for its own\n{}", second.log());
    node_row(&second, "node-2", DEAD, "peer-token-0123456789abcdef0123456789abcdeg");
    second.restart("-TERM");
    assert_eq!(recorded(&second).1, 1, "{}", second.log());
    drop(second);

    set_env(&mut real, "TOPICS_BENCH_HOSTNAME", "second-name.test");
    real.restart("-TERM");
    assert_eq!(recorded(&real), before, "{}", real.log());
    let last = real.log().lines().rfind(|l| l.contains("[primary]")).unwrap_or_default().to_string();
    assert!(!last.contains("NOT the primary"), "{last}");

    // One that never recorded a primary does not learn it from the neighbour either.
    let mut third = neighbour(&real, "hold-shared-c");
    third.start();
    assert_eq!(recorded(&third), (None, 0), "{}", third.log());
}

/// A server that launched cards by itself does not fall silent without a word.
/// @covers RUSTSRV-31
#[test]
fn a_server_that_stops_launching_without_an_order_says_so() {
    let mut server = Server::new("hold-stopped", false);
    server.start();
    database(&server)
        .execute(
            "INSERT INTO tasks (id, project_id, text, status, dispatch_attempts, in_progress_at, created_at, updated_at) \
             VALUES ('t', 'p', 't', 'done', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 hours'), 'x', 'x')",
            [],
        )
        .unwrap();
    assert!(hold_of(&server)["stoppedBy"].is_null(), "the primary has nothing to say");
    database(&server)
        .execute_batch(
            "INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, status, last_heartbeat_at, last_seen_at, created_at, updated_at)
               VALUES ('elsewhere', 'Studio', 'studio.test', 'x64', 'linux', '1', 'online', 'x', 'x', 'x', 'x');
             INSERT INTO primary_state (id, primary_machine_id, epoch, since) VALUES (1, 'elsewhere', 1, 'x')
               ON CONFLICT(id) DO UPDATE SET primary_machine_id = 'elsewhere', epoch = 1;",
        )
        .unwrap();
    server.restart("-TERM");
    let said = hold_of(&server);
    assert_eq!(said["stoppedBy"], json!({ "id": "elsewhere", "name": "Studio" }), "{said}\n{}", server.log());

    // A node of another primary launches nothing by itself: that is its place.
    database(&server).execute("UPDATE primary_state SET channel_device_id = 'd', channel_machine_id = 'elsewhere'", []).unwrap();
    assert!(hold_of(&server)["stoppedBy"].is_null());
}
