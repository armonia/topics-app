//! The routes of the server without Bun, on a database migrated as the server
//! migrates it. The GitHub API and the account service are local stubs: no test
//! leaves the machine.

use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};
use topics_server_people::solo::{self, account, agent_start, github, reqwest, Ask, Done, Effect, Here, Pairing};

struct Bench {
    db: Connection,
    pairing: Pairing,
    folder: std::path::PathBuf,
    now: i64,
    seats: i64,
}

impl Drop for Bench {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

impl Bench {
    fn new(name: &str) -> Self {
        let folder = std::env::temp_dir().join(format!("topics-people-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        let options = OpenOptions { data_dir: folder.clone(), migrations: MigrationSource::default(), retired: false, fenced: false };
        let database = Database::open(&options, &SystemEnv).expect("database");
        let path = database.opened().path.clone();
        database.close(&SystemEnv).expect("close");
        let db = Connection::open(path).expect("connection");
        Self { db, pairing: Pairing::default(), folder, now: 1_000_000_000_000, seats: 1 }
    }

    fn ask(&self, ask: &Ask) -> Option<Done> {
        let seats = self.seats;
        let seat = move |members: i64| {
            if members >= seats {
                json!({ "ok": false, "codice": "no_seats_left", "posti": seats, "membri": members })
            } else {
                json!({ "ok": true })
            }
        };
        let here = Here {
            now_ms: self.now,
            pairing: &self.pairing,
            relay_base_url: Some("https://relay.example.com"),
            relay_id: "relay-test",
            relay_connected: false,
            seat: &seat,
            connected: &|_| false,
            channel: None,
            share_key: &|| Some("invented-key".into()),
        };
        solo::handle(&self.db, &here, ask)
    }

    fn send(&self, method: &str, path: &str, body: Value) -> Done {
        self.ask(&Ask { method: method.into(), path: path.into(), body: Some(body), loopback: true, owner: Some(true), ..Ask::default() }).expect("a route")
    }

    fn one(&self, sql: &str) -> String {
        self.db.query_row(sql, [], |r| r.get::<_, String>(0)).expect("row")
    }
}

#[test]
fn a_device_is_paired_and_its_token_is_delivered_once() {
    let bench = Bench::new("pairing");
    let asked = bench.ask(&Ask {
        method: "POST".into(),
        path: "/api/auth/pair/request".into(),
        ip: Some("192.168.1.20".into()),
        user_agent: Some("Mozilla/5.0 (iPhone)".into()),
        ..Ask::default()
    });
    let asked = asked.expect("a route");
    assert_eq!(asked.body["name"], "iPhone");
    assert!(matches!(&asked.effects[..], [Effect::Publish(f)] if f["type"] == "auth:pair-requested" && f["from"] == "lan" && f.get("claim").is_none()));
    let (id, claim) = (asked.body["requestId"].as_str().unwrap().to_string(), asked.body["claim"].as_str().unwrap().to_string());
    let status = |claim: &str| {
        let query = Some(format!("requestId={id}&claim={claim}"));
        bench.ask(&Ask { method: "GET".into(), path: "/api/auth/pair/status".into(), query, secure: true, ..Ask::default() }).expect("a route")
    };
    assert_eq!(status("wrong").body, json!({ "state": "expired" }));
    assert_eq!(status(&claim).body, json!({ "state": "pending" }));

    let approved = bench.send("POST", "/api/auth/pair/approve", json!({ "requestId": id }));
    assert_eq!((approved.status, approved.body["role"].as_str()), (200, Some("owner")));
    let delivered = status(&claim);
    let cookie = delivered.set_cookie.expect("a cookie");
    assert!(cookie.starts_with("topics_device=") && cookie.ends_with("Max-Age=34560000; Secure"), "{cookie}");
    assert_eq!(status(&claim).body, json!({ "state": "expired" }));

    let listed = bench.send("GET", "/api/auth/devices", Value::Null);
    assert_eq!(listed.body["devices"][0]["role"], "owner");

    // Logging out with that cookie revokes the device and clears it.
    let token = cookie.split(['=', ';']).nth(1).unwrap().to_string();
    let device = approved.body["deviceId"].as_str().unwrap().to_string();
    let out = bench.ask(&Ask { method: "POST".into(), path: "/api/auth/logout".into(), cookie: Some(format!("topics_device={token}")), device_id: Some(device.clone()), ..Ask::default() });
    let out = out.expect("a route");
    assert_eq!(out.set_cookie.as_deref(), Some("topics_device=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"));
    assert_eq!(out.effects, [Effect::CloseDevice(device)]);
    assert_eq!(bench.one("SELECT COUNT(*) || '' FROM devices WHERE revoked_at IS NOT NULL"), "1");
}

#[test]
fn a_machine_pairing_needs_this_computer_and_gets_the_node_scope() {
    let bench = Bench::new("machine");
    let asked = bench.ask(&Ask { method: "POST".into(), path: "/api/auth/pair/request".into(), machine_id: Some("node-a".into()), user_agent: Some("Topics/1.0 (study-pc)".into()), ..Ask::default() });
    let asked = asked.expect("a route");
    assert_eq!(asked.body["name"], "study-pc");
    let body = json!({ "requestId": asked.body["requestId"] });
    let remote = bench.ask(&Ask { method: "POST".into(), path: "/api/auth/pair/approve".into(), body: Some(body.clone()), ..Ask::default() }).expect("a route");
    assert_eq!((remote.status, remote.body["error"].as_str()), (403, Some("machine_pairing_requires_local_session")));
    let local = bench.send("POST", "/api/auth/pair/approve", body);
    assert_eq!(local.body["role"], "node");
    assert!(local.effects.iter().any(|e| matches!(e, Effect::RecordChannel { machine_id, .. } if machine_id == "node-a")));
    assert_eq!(bench.one("SELECT origin FROM node_devices"), "paired");
}

#[test]
fn organisations_members_roles_and_seats() {
    let mut bench = Bench::new("orgs");
    let created = bench.send("POST", "/api/auth/orgs", json!({ "name": "  Contract org  " }));
    assert_eq!(created.body["name"], "Contract org");
    let org = created.body["id"].as_str().unwrap().to_string();
    let members = format!("/api/auth/orgs/{org}/members");

    let full = bench.send("POST", &members, json!({ "name": "Second" }));
    assert_eq!((full.status, full.body), (403, json!({ "error": "no_seats_left", "seats": 1, "members": 1 })));
    bench.seats = 3;
    let added = bench.send("POST", &members, json!({ "name": "Second", "email": "second@example.com" }));
    let person = added.body["personId"].as_str().unwrap().to_string();

    assert_eq!(bench.send("PATCH", &members, json!({ "personId": person, "role": "chief" })).body["error"], "unknown_role");
    let me = bench.one("SELECT person_id FROM installation_owners");
    assert_eq!(bench.send("PATCH", &members, json!({ "personId": me, "role": "member" })).body["error"], "last_owner");
    assert_eq!(bench.send("PATCH", &members, json!({ "personId": person, "role": "admin" })).status, 200);

    assert_eq!(bench.send("DELETE", &format!("/api/auth/people/{person}"), Value::Null).body["error"], "still_a_member");
    let removed = bench.ask(&Ask { method: "DELETE".into(), path: members.clone(), query: Some(format!("personId={person}")), loopback: true, ..Ask::default() });
    assert_eq!(removed.expect("a route").status, 200);
    assert_eq!(bench.send("DELETE", &format!("/api/auth/people/{person}"), Value::Null).status, 200);
    assert_eq!(bench.send("DELETE", &format!("/api/auth/orgs/{org}"), Value::Null).status, 200);
    assert_eq!(bench.send("PATCH", &format!("/api/auth/orgs/{org}"), json!({ "name": "x" })).body["error"], "unknown_org");
}

#[test]
fn a_grant_reaches_the_guest_inventory_and_a_link_is_minted_once() {
    let bench = Bench::new("shares");
    bench.db.execute("INSERT INTO devices (id, name, token_hash, created_at, role) VALUES ('guest-1', 'Tablet', 'h', 1, 'guest')", []).expect("device");
    bench.db.execute("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t1', 'Chat', 'chat', 'key-t1', '2026-01-01', '2026-01-01')", []).expect("topic");
    let granted = bench.send("POST", "/api/auth/shares", json!({ "resourceType": "topic", "resourceId": "t1", "deviceId": "guest-1", "level": "comment" }));
    assert!(matches!(&granted.effects[..], [Effect::ToDevice(d, _)] if d == "guest-1"));
    let ask = Ask { method: "GET".into(), path: "/api/auth/shared".into(), device_id: Some("guest-1".into()), ..Ask::default() };
    let shared = agent_start::shared(&bench.db, bench.now, &ask, None);
    assert_eq!(shared.body["topics"][0]["level"], "comment");

    let link = bench.send("POST", "/api/auth/share-links", json!({ "resourceType": "topic", "resourceId": "t1", "giorni": 90 }));
    assert_eq!(link.body["key"], "invented-key");
    assert_eq!(link.body["expiresAt"], bench.now + 30 * 86_400_000);
    assert_eq!(link.body["ref"].as_str().map(str::len), Some(22));
}

#[test]
fn the_capability_routes_are_the_owners_and_say_what_is_missing() {
    let bench = Bench::new("capabilities");
    let get = |owner: bool, query: Option<&str>, facts: &agent_start::Facts| {
        let ask = Ask { method: "GET".into(), path: "/api/auth/agent-start-capabilities".into(), query: query.map(str::to_string), owner: Some(owner), loopback: true, ..Ask::default() };
        agent_start::capabilities(&bench.db, bench.now, &ask, facts)
    };
    let none = agent_start::Facts::default();
    assert_eq!(get(false, None, &none).body["code"], "owner_required");
    assert_eq!(get(true, None, &none).body["code"], "invalid_input");
    assert_eq!(get(true, Some("projectId=p"), &none).body["error"], "not wired: server-providers::SnapshotManager");
    let facts = agent_start::Facts { task_models: Some(vec!["model-a".into()]), ..none };
    let empty = get(true, Some("projectId=p"), &facts);
    assert_eq!((empty.status, empty.body["models"][0]["id"].as_str()), (200, Some("model-a")));
}

/// Answers each connection with the next of `replies`, and keeps what was asked.
fn stub(replies: Vec<(u16, &'static str)>) -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let base = format!("http://{}", listener.local_addr().expect("address"));
    let seen = Arc::new(Mutex::new(Vec::new()));
    let kept = seen.clone();
    std::thread::spawn(move || {
        for (status, body) in replies {
            let Ok((mut socket, _)) = listener.accept() else { return };
            let mut request = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                let n = socket.read(&mut chunk).unwrap_or(0);
                request.extend_from_slice(&chunk[..n]);
                let text = String::from_utf8_lossy(&request);
                let Some((head, sent)) = text.split_once("\r\n\r\n") else { continue };
                let length = head.to_lowercase().split("content-length:").nth(1).and_then(|v| v.split_whitespace().next()?.parse::<usize>().ok()).unwrap_or(0);
                if sent.len() >= length || n == 0 {
                    break;
                }
            }
            kept.lock().unwrap().push(String::from_utf8_lossy(&request).into_owned());
            let _ = write!(socket, "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
        }
    });
    (base, seen)
}

fn client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().expect("client")
}

#[tokio::test]
async fn the_account_service_is_asked_and_the_identity_lands_on_the_acting_person() {
    let bench = Bench::new("account");
    assert_eq!(account::request_code(&client(), None, "i", "a@example.com").await, Err("not_configured"));
    let (base, seen) = stub(vec![(200, r#"{"expiresAt":7}"#), (429, "{}"), (401, "{}"), (200, r#"{"accountId":" acc-1 ","displayName":"Ada"}"#)]);
    let (client, base) = (client(), Some(base.as_str()));
    assert_eq!(account::request_code(&client, base, "inst", "a@example.com").await, Ok(json!(7)));
    assert_eq!(account::request_code(&client, base, "inst", "a@example.com").await, Err("rate_limited"));
    assert_eq!(account::verify_code(&client, base, "inst", "a@example.com", "000000").await, Err("bad_code"));
    let identity = account::verify_code(&client, base, "inst", "a@example.com", "123456").await.expect("identity");
    assert!(seen.lock().unwrap()[0].contains(r#""installationId":"inst""#));

    let me = account::acting_person(&bench.db, None).expect("owner");
    assert_eq!(account::link(&bench.db, &identity, Some(&me), bench.now), Ok(me.clone()));
    assert_eq!(bench.one("SELECT remote_id FROM people WHERE remote_id IS NOT NULL"), "acc-1");
    assert_eq!(account::unlink(&bench.db, Some(&me), bench.now), Ok(()));
}

#[tokio::test]
async fn a_github_profile_is_fetched_once_and_a_failure_keeps_the_old_copy() {
    let bench = Bench::new("github");
    let (base, seen) = stub(vec![(200, r#"{"login":"Octo","name":"O","public_repos":3}"#), (500, "{}")]);
    let client = client();
    assert_eq!(github::fresh(&bench.db, "octo", bench.now), None);
    let fetched = github::fetch(&client, &base, "octo", bench.now).await;
    let stored = github::store(&bench.db, "octo", &fetched, bench.now);
    assert_eq!((stored["login"].as_str(), stored["publicRepos"].as_i64()), (Some("Octo"), Some(3)));
    assert_eq!(github::fresh(&bench.db, "octo", bench.now + 1), Some(stored.clone()));

    let later = bench.now + 7 * 60 * 60 * 1000;
    let failed = github::fetch(&client, &base, "Octo", later).await;
    assert_eq!(github::store(&bench.db, "Octo", &failed, later), stored);
    assert!(seen.lock().unwrap()[0].starts_with("GET /users/octo "));
}
