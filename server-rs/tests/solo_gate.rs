//! The server without Bun, end to end: what the access gate has to write and
//! refuse happens here (`TOPICS_RUST_SOLO=1`). Callers enter by the tunnel
//! port, where nobody is "this computer".

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use topics_server_core::rusqlite::{params, Connection};

/// `sha256` of the two session tokens used below.
const OWNER: (&str, &str) = ("owner-token", "c32c7bb97d785c65916c05538cfc0f9d94768cb167eb73615071783ccc4bef77");
const NODE: (&str, &str) = ("node-token", "1e16c337973f9ad03ebb4df8c7d71ded6a5b12f4c89a3f8866d33efc62f0c54b");

struct Server {
    child: Child,
    root: PathBuf,
    tunnel: u16,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

fn start(name: &str) -> Server {
    start_with(name, &[])
}

fn start_with(name: &str, vars: &[(&str, &str)]) -> Server {
    let root = std::env::temp_dir().join(format!("solo-gate-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    for dir in ["home", "topics", "data", "app", "public"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    let tunnel = free_port();
    let mut command = Command::new(env!("CARGO_BIN_EXE_topics-server-rs"));
    command.env_clear();
    // Windows opens no socket in a process that was not told where the system is.
    if let Some(system) = std::env::var_os("SystemRoot") {
        command.env("SystemRoot", system);
    }
    let child = command
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("TOPICS_RUST_SOLO", "1")
        .env("TOPICS_E2E", "1")
        .env("NO_TLS", "1")
        .env("SERVER_HOST", "127.0.0.1")
        .env("PORT", "0")
        .env("TOPICS_TUNNEL_HTTP_PORT", tunnel.to_string())
        .env("HOME", root.join("home"))
        .env("TOPICS_HOME", root.join("topics"))
        .env("DATA_DIR", root.join("data"))
        .env("APP_DATA_DIR", root.join("app"))
        .env("TOPICS_PUBLIC_DIR", root.join("public"))
        .env("TOPICS_FRONT_ROOT", &root)
        .envs(vars.iter().copied())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut server = Server { child, root, tunnel };
    let deadline = Instant::now() + Duration::from_secs(60);
    while !server.root.join("topics/daemon-state.json").is_file() {
        assert!(server.child.try_wait().unwrap().is_none() && Instant::now() < deadline, "the server did not start");
        std::thread::sleep(Duration::from_millis(100));
    }
    server
}

fn database(root: &Path) -> Connection {
    let db = Connection::open(root.join("data/topics.db")).unwrap();
    db.busy_timeout(Duration::from_secs(10)).unwrap();
    db
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64
}

fn device(db: &Connection, id: &str, hash: &str, last_seen: i64) {
    db.execute("INSERT OR IGNORE INTO people (id, display_name, created_at, updated_at) VALUES ('me', 'me', ?1, ?1)", [last_seen]).unwrap();
    db.execute("INSERT OR IGNORE INTO installation_owners (person_id, added_at) VALUES ('me', ?1)", [last_seen]).unwrap();
    db.execute(
        "INSERT INTO devices (id, name, token_hash, created_at, last_seen_at, person_id) VALUES (?1, ?1, ?2, ?3, ?3, 'me')",
        params![id, hash, last_seen],
    )
    .unwrap();
}

fn status(port: u16, method: &str, path: &str, extra: &str) -> u16 {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
    write!(stream, "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n{extra}\r\n").unwrap();
    let mut answer = Vec::new();
    let _ = stream.read_to_end(&mut answer);
    String::from_utf8_lossy(&answer).split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap()
}

/// The answer whole: status line, headers and body.
fn raw(port: u16, method: &str, path: &str, extra: &str, body: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
    write!(stream, "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: {}\r\n{extra}\r\n{body}", body.len()).unwrap();
    let mut answer = Vec::new();
    let _ = stream.read_to_end(&mut answer);
    String::from_utf8_lossy(&answer).into_owned()
}

#[test]
fn a_paired_phone_is_never_left_to_the_server_that_is_not_there() {
    let server = start("paired");
    let db = database(&server.root);
    let old = now_ms() - 2 * 3_600_000;
    device(&db, "owner", OWNER.1, old);
    let cookie = format!("Cookie: topics_device={}\r\n", OWNER.0);

    // HEAD and a signed request, both with a `touch` due.
    for (method, extra) in [("HEAD", ""), ("GET", "x-topics-person-signature: 1.2.3\r\n"), ("GET", "x-topics-passkey: 1.2.3\r\n")] {
        db.execute("UPDATE devices SET last_seen_at = ?1 WHERE id = 'owner'", [old]).unwrap();
        let answer = raw(server.tunnel, method, "/api/auth/devices", &format!("{cookie}{extra}"), "");
        assert!(!answer.starts_with("HTTP/1.1 501"), "{method} {extra}: {answer}");
        let seen: i64 = db.query_row("SELECT last_seen_at FROM devices WHERE id = 'owner'", [], |r| r.get(0)).unwrap();
        assert!(seen > old, "{method} {extra}: last_seen_at was not written");
    }

    // A session in a second Cookie line is the session, for the gate and the route.
    let answer = raw(server.tunnel, "GET", "/api/auth/session", &format!("Cookie: a=b\r\n{cookie}"), "");
    assert!(answer.starts_with("HTTP/1.1 200") && answer.contains(r#""paired":true"#) && answer.contains(r#""as":"device""#), "{answer}");
}

#[test]
fn a_connection_is_added_by_the_person_only() {
    let server = start("connections");
    let db = database(&server.root);
    device(&db, "owner", OWNER.1, now_ms());
    let cookie = format!("Cookie: topics_device={}\r\nContent-Type: application/json\r\n", OWNER.0);
    let body = r#"{"name":"x","checkCommand":["true"],"renewCommand":["true"]}"#;
    let add = |extra: &str| raw(server.tunnel, "POST", "/api/connections", &format!("{cookie}{extra}"), body);
    for extra in ["", "x-topics-action-origin: interface\r\nx-topics-session-token: t\r\n"] {
        assert!(add(extra).starts_with("HTTP/1.1 403"), "{extra}: {}", add(extra));
    }
    let listed = raw(server.tunnel, "GET", "/api/connections", &cookie, "");
    assert!(listed.starts_with("HTTP/1.1 200") && !listed.contains(r#""name":"x""#), "{listed}");
    // The paired phone, from the interface. On macOS the key is anchored in a
    // root file: with no signature the click alone is refused there.
    let added = add("x-topics-action-origin: interface\r\n");
    let expected = if cfg!(target_os = "macos") { "HTTP/1.1 403" } else { "HTTP/1.1 201" };
    assert!(added.starts_with(expected), "{added}");
}

#[test]
fn a_device_is_stamped_a_node_is_learned_and_a_refusal_is_given_here() {
    let server = start("effects");
    let db = database(&server.root);
    let old = now_ms() - 2 * 3_600_000;
    device(&db, "owner", OWNER.1, old);
    device(&db, "node", NODE.1, old);
    let cookie = |token: &str| format!("Cookie: topics_device={token}\r\n");

    // touch: a device not seen for more than an hour is stamped again.
    let answered = status(server.tunnel, "GET", "/api/topics", &cookie(OWNER.0));
    assert!(![401, 403].contains(&answered), "{answered}");
    let seen: i64 = db.query_row("SELECT last_seen_at FROM devices WHERE id = 'owner'", [], |r| r.get(0)).unwrap();
    assert!(seen > old + 3_600_000, "last_seen_at was not written");

    // markNode: a credential that calls the run routes as a Topics server.
    let agent = format!("{}User-Agent: Topics/2.0.0 (studio)\r\n", cookie(NODE.0));
    let answered = status(server.tunnel, "GET", "/api/nodes/runs/x", &agent);
    assert!(![401, 403].contains(&answered), "{answered}");
    let origin: String = db.query_row("SELECT origin FROM node_devices WHERE device_id = 'node'", [], |r| r.get(0)).unwrap();
    assert_eq!(origin, "learned");

    // A paired device is never left to the stand-in: not on `HEAD`, not on a signed request.
    db.execute("UPDATE devices SET last_seen_at = ?1 WHERE id = 'owner'", [old]).unwrap();
    assert_eq!(status(server.tunnel, "HEAD", "/api/topics", &cookie(OWNER.0)), 404);
    let seen: i64 = db.query_row("SELECT last_seen_at FROM devices WHERE id = 'owner'", [], |r| r.get(0)).unwrap();
    assert!(seen > old + 3_600_000, "a HEAD stamps the device too");
    assert_ne!(status(server.tunnel, "HEAD", "/media/nothing.png", &cookie(OWNER.0)), 501);
    for header in ["x-topics-person-signature: 1.2.3\r\n", "x-topics-passkey: 1.2.3\r\n"] {
        let answered = status(server.tunnel, "GET", "/api/topics", &format!("{}{header}", cookie(OWNER.0)));
        assert!(![401, 403, 501].contains(&answered), "{answered}");
    }
    // Two `Cookie` headers are one cookie.
    let answered = status(server.tunnel, "GET", "/api/topics", &format!("Cookie: a=1\r\n{}", cookie(OWNER.0)));
    assert!(![401, 403, 501].contains(&answered), "{answered}");

    // A known device refused for scope is told so, not "not ported".
    assert_eq!(status(server.tunnel, "GET", "/api/topics", &cookie(NODE.0)), 403);
    // A signature header opens nothing for a caller the gate does not know.
    for header in ["x-topics-person-signature: 1.2.3\r\n", "x-topics-passkey: 1.2.3\r\n"] {
        assert_eq!(status(server.tunnel, "GET", "/api/topics", header), 401);
    }
    assert_eq!(status(server.tunnel, "HEAD", "/api/topics", ""), 401);
}

#[test]
fn the_variables_add_an_origin_and_switch_the_gate_off() {
    // A write from a page of another site: refused unless that origin is named.
    let abroad = "Origin: https://own.example\r\nContent-Length: 0\r\n";
    let plain = start("origin-plain");
    device(&database(&plain.root), "owner", OWNER.1, now_ms());
    let cookie = format!("Cookie: topics_device={}\r\n", OWNER.0);
    assert_eq!(status(plain.tunnel, "POST", "/api/no-such-write", &format!("{cookie}{abroad}")), 403);
    assert_eq!(status(plain.tunnel, "GET", "/api/topics", ""), 401);

    let named = start_with("origin-named", &[("TOPICS_ALLOWED_ORIGINS", "https://own.example")]);
    device(&database(&named.root), "owner", OWNER.1, now_ms());
    let answered = status(named.tunnel, "POST", "/api/no-such-write", &format!("{cookie}{abroad}"));
    assert!(![401, 403].contains(&answered), "{answered}");

    let open = start_with("auth-off", &[("TOPICS_AUTH_OFF", "1")]);
    let answered = status(open.tunnel, "GET", "/api/topics", "");
    assert!(![401, 403].contains(&answered), "{answered}");
}
