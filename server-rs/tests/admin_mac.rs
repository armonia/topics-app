//! The Mac confirmation of a run (CHAT-RUN-06) against a stand-in of the
//! installed service: the server without Bun hands it the command, says it
//! waits, and records a refusal as such. The real window and Touch ID need a
//! Mac (`services/admin-mac`). Debug builds only: a release build does not read
//! `TOPICS_ADMIN_BENCH`.
#![cfg(all(unix, debug_assertions))]

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, Connection};

const KEY: &str = "0123456789abcdef0123456789abcdef";
const APPROVED: &str = "echo sudo approved";
const REFUSED: &str = "echo sudo refused";

const FAKE: &str = r#"#!/bin/sh
# run --approved-mark <file> -- <command>
dir=$(dirname "$0")
while [ ! -f "$dir/answer" ]; do sleep 0.1; done
[ "$(cat "$dir/answer")" = yes ] || exit 77
: > "$3"
printf 'service got:%s\n' "$5"
"#;

struct Server {
    child: Child,
    root: PathBuf,
    port: u16,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn start() -> Server {
    let root = std::env::temp_dir().join(format!("admin-mac-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    for dir in ["home", "topics", "data", "app", "public"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    let fake = root.join("topics-admin");
    std::fs::write(&fake, FAKE).unwrap();
    std::fs::set_permissions(&fake, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let child = Command::new(env!("CARGO_BIN_EXE_topics-server-rs"))
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("TOPICS_RUST_SOLO", "1")
        .env("TOPICS_E2E", "1")
        .env("TOPICS_ADMIN_BENCH", &fake)
        .env("NO_TLS", "1")
        .env("SERVER_HOST", "127.0.0.1")
        .env("PORT", port.to_string())
        .env("HOME", root.join("home"))
        .env("TOPICS_HOME", root.join("topics"))
        .env("DATA_DIR", root.join("data"))
        .env("APP_DATA_DIR", root.join("app"))
        .env("TOPICS_PUBLIC_DIR", root.join("public"))
        .env("TOPICS_FRONT_ROOT", &root)
        .current_dir(&root)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut server = Server { child, root, port };
    let deadline = Instant::now() + Duration::from_secs(90);
    while !server.root.join("topics/daemon-state.json").is_file() || TcpStream::connect(("127.0.0.1", port)).is_err() {
        assert!(server.child.try_wait().unwrap().is_none() && Instant::now() < deadline, "the server did not start");
        std::thread::sleep(Duration::from_millis(100));
    }
    server
}

impl Server {
    fn call(&self, method: &str, path: &str, extra: &[(&str, &str)], body: &str) -> (u16, Value) {
        let mut stream = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
        let headers: String = extra.iter().map(|(k, v)| format!("{k}: {v}\r\n")).collect();
        let request = format!("{method} {path} HTTP/1.1\r\nHost: localhost:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n{body}", self.port, body.len());
        stream.write_all(request.as_bytes()).unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        let status = answer.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
        let body = answer.split_once("\r\n\r\n").map_or("", |(_, b)| b);
        (status, serde_json::from_str(body).unwrap_or(Value::Null))
    }

    fn press_run(&self, command: &str, extra: &[(&str, &str)]) {
        let body = json!({ "command": command, "blockKey": 1, "messageId": "reply", "askKey": KEY }).to_string();
        let mut headers = vec![("X-Topics-Action-Origin", "interface")];
        headers.extend_from_slice(extra);
        let (status, answer) = self.call("POST", "/api/sessions/s1/command-runs", &headers, &body);
        assert_eq!(status, 200, "{answer}");
    }

    fn run_of(&self, until: impl Fn(&Value) -> bool) -> Value {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let (_, listed) = self.call("GET", "/api/sessions/s1/command-runs?messageId=reply", &[("X-Topics-Run-Key", KEY)], "");
            let run = listed["runs"][0].clone();
            if until(&run) {
                return run;
            }
            assert!(Instant::now() < deadline, "the run stayed {run}");
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

#[test]
fn a_run_waits_for_the_mac_and_a_refusal_is_recorded_as_one() {
    let server = start();
    let db = Connection::open(server.root.join("data/topics.db")).unwrap();
    db.busy_timeout(Duration::from_secs(10)).unwrap();
    let reply = format!("```bash\n{APPROVED}\n```\n```bash\n{REFUSED}\n```");
    db.execute(
        "INSERT INTO messages (id, session_key, role, content, timestamp) VALUES ('reply', 's1', 'assistant', ?, '2026-01-01T00:00:00Z')",
        params![reply],
    )
    .unwrap();
    let answer = server.root.join("answer");

    server.press_run(APPROVED, &[]);
    server.run_of(|r| r["waitingMac"] == true);
    std::fs::write(&answer, "yes").unwrap();
    let done = server.run_of(|r| r["status"] == "done");
    assert!(done["output"].as_str().unwrap().contains(&format!("service got:{APPROVED}")), "{done}");
    assert_eq!(done["command"], APPROVED, "the row keeps the command of the reply");

    std::fs::remove_file(&answer).unwrap();
    server.press_run(REFUSED, &[]);
    server.run_of(|r| r["waitingMac"] == true);
    std::fs::write(&answer, "no").unwrap();
    let refused = server.run_of(|r| r["status"] == "cancelled");
    assert_eq!(refused["exitCode"], 77);

    // A command the reply does not hold to the character goes to no service.
    std::fs::write(&answer, "yes").unwrap();
    server.press_run("echo sudo approved  ", &[]);
    let plain = server.run_of(|r| r["status"] == "done" && r["command"] == "echo sudo approved  ");
    assert!(!plain["output"].as_str().unwrap().contains("service got"), "{plain}");

    // Nor does a request that carries an agent's credential.
    server.press_run(APPROVED, &[("X-Topics-Session-Token", "agent")]);
    let agent = server.run_of(|r| r["status"] == "done" && r["command"] == APPROVED);
    assert!(!agent["output"].as_str().unwrap().contains("service got"), "{agent}");
}
