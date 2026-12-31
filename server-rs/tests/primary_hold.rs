//! The boot wait between real servers: each on folders of its own and with a
//! computer name of its own, paired through the real routes.
#![cfg(unix)]

mod support;

use std::io::{Read, Write};
use std::net::TcpListener;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use support::{person, Server};
use topics_server_core::rusqlite::Connection;
use topics_server_fleet::primary::order::order_fields;
use topics_server_metering::machine::node_token::read_node_token;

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
