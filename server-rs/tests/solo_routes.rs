//! The routes that answered 501 without Bun, on a server started for the test:
//! health, the usage hub, tab links, the census of outside sessions, and the
//! door of the home files.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::Value;

struct Server {
    child: Child,
    root: PathBuf,
    port: u16,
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

/// A usage hub that answers every topic with one item.
fn fake_hub() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let _ = stream.read(&mut [0; 2048]);
            let body = r#"{"items":[],"marker":"from-the-hub"}"#;
            let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", body.len());
        }
    });
    address
}

fn start() -> Server {
    let root = std::env::temp_dir().join(format!("solo-routes-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    for dir in ["home/.claude/projects/-work-repo", "topics", "data", "app", "public"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    // A session Topics did not start, as the CLI writes it.
    let line = r#"{"type":"user","cwd":"/work/repo","sessionId":"5f0c1d9a-1111-4222-8333-944455556666","gitBranch":"main","entrypoint":"cli","message":{"role":"user","content":"hi"}}"#;
    std::fs::write(root.join("home/.claude/projects/-work-repo/5f0c1d9a-1111-4222-8333-944455556666.jsonl"), format!("{line}\n")).unwrap();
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
        .env("TOPICS_HUB_URL", fake_hub())
        .env("HOME", root.join("home"))
        .env("TOPICS_HOME", root.join("topics"))
        .env("DATA_DIR", root.join("data"))
        .env("APP_DATA_DIR", root.join("app"))
        .env("TOPICS_PUBLIC_DIR", root.join("public"))
        .env("TOPICS_FRONT_ROOT", &root)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut server = Server { child, root, port: 0, tunnel };
    let deadline = Instant::now() + Duration::from_secs(90);
    while server.port == 0 {
        assert!(server.child.try_wait().unwrap().is_none() && Instant::now() < deadline, "the server did not start");
        std::thread::sleep(Duration::from_millis(100));
        let state = std::fs::read(server.root.join("topics/daemon-state.json")).ok().and_then(|raw| serde_json::from_slice::<Value>(&raw).ok());
        server.port = state.and_then(|s| u16::try_from(s["port"].as_u64()?).ok()).unwrap_or(0);
    }
    server
}

/// Status, head and body.
fn ask(port: u16, method: &str, path: &str, body: &str) -> (u16, String, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    write!(stream, "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
    let mut answer = Vec::new();
    let _ = stream.read_to_end(&mut answer);
    let answer = String::from_utf8_lossy(&answer).into_owned();
    let status = answer.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap();
    let (head, body) = answer.split_once("\r\n\r\n").unwrap();
    (status, head.to_ascii_lowercase(), body.to_owned())
}

/// What the desktop shell asks before a call across origins.
fn preflight(port: u16, path: &str) -> (u16, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    write!(stream, "OPTIONS {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nOrigin: tauri://localhost\r\nAccess-Control-Request-Method: PUT\r\n\r\n").unwrap();
    let mut answer = String::new();
    let _ = stream.read_to_string(&mut answer);
    (answer.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap(), answer.to_ascii_lowercase())
}

fn json(port: u16, path: &str) -> (u16, Value) {
    let (status, _, body) = ask(port, "GET", path, "");
    // A chunked body keeps its sizes: the JSON is between the first brace and the last.
    let from = body.find(['{', '[']).unwrap_or(0);
    let to = body.rfind(['}', ']']).map_or(body.len(), |at| at + 1);
    (status, serde_json::from_str(&body[from..to]).unwrap_or(Value::Null))
}

#[test]
fn what_answered_501_without_bun_answers() {
    let server = start();
    let port = server.port;

    let (status, health) = json(port, "/api/system/health");
    let ids: Vec<&str> = health["subsystems"].as_array().unwrap().iter().filter_map(|s| s["id"].as_str()).collect();
    assert_eq!((status, ids), (200, vec!["server", "pty-bridge", "ai-bridge", "browser-engines", "relay", "watcher", "claude-cli", "database"]));
    assert_eq!(health["subsystems"][7]["reason"], "database-readable", "{health}");

    let (status, live) = json(port, "/api/hub-live");
    assert_eq!((status, live["mac"]["data"]["marker"].as_str()), (200, Some("from-the-hub")), "{live}");
    assert_eq!(live["attesa"]["data"]["items"], serde_json::json!([])); // allow-italian: the hub's wire key

    let (status, tab) = json(port, "/api/tabs/resolve?ref=/tab/panel/board");
    assert_eq!((status, tab["kind"].as_str(), tab["state"].as_str()), (200, Some("panel"), Some("closed")), "{tab}");
    assert_eq!(json(port, "/api/tabs/resolve").0, 400);
    assert_eq!(json(port, "/api/tabs/resolve?ref=/nowhere").0, 400);

    let (status, census) = json(port, "/api/external-sessions");
    assert_eq!((status, census["sessions"][0]["cwd"].as_str()), (200, Some("/work/repo")), "{census}");
    assert_eq!(json(port, "/api/external-sessions?project_id=none").1["sessions"], serde_json::json!([]));

    // A link clicked on this machine: no desktop app is connected, so the browser keeps the page.
    let (status, _, body) = ask(port, "POST", "/api/tabs/open-in-app", r#"{"path":"/task/abc"}"#);
    assert!(status == 200 && body.contains(r#"{"opened":false}"#), "{status} {body}");
    assert_eq!(ask(port, "POST", "/api/tabs/open-in-app", r#"{"path":"/api/topics"}"#).0, 400);

    // Bun's 404 for a verb the account routes do not have.
    let (status, head, _) = ask(port, "GET", "/api/auth/account/code", "");
    assert!(status == 404 && head.contains("content-type: text/plain"), "{status} {head}");

    // The door of the home files: locked without a grant, never opened without the app's signature, shut to the tunnel.
    for (method, path, door, code) in [
        ("GET", "/api/home-files/list?path=/", port, "home_files_locked"),
        ("POST", "/api/home-files/unlock", port, "person_only"),
        ("POST", "/api/home-files/unlock", server.tunnel, "home_files_elsewhere"),
    ] {
        let (status, _, body) = ask(door, method, path, "");
        // Through the tunnel the access gate answers first: nobody there is paired.
        assert!(status == 401 || (status == 403 && body.contains(code)), "{method} {path}: {status} {body}");
    }

    // An `OPTIONS` is nothing for the sentinel: Bun has no route for it either.
    let said = server.root.join("topics/server-engine-not-ported.log");
    std::fs::write(server.root.join("topics/server-engine"), "rust").unwrap();
    for path in ["/api/projects/icon-versions", "/api/app-settings", "/api/local-waits", "/api/nowhere"] {
        let (status, head, body) = ask(port, "OPTIONS", path, "");
        assert!(status == 404 && head.contains("content-type: text/plain") && body == "Not Found", "{path}: {status} {head} {body}");
        let (status, head) = preflight(port, path);
        assert!(status == 204 && head.contains("access-control-allow-origin: tauri://localhost") && head.contains("access-control-max-age: 86400"), "{path}: {status} {head}");
    }
    assert!(!said.exists(), "{}", std::fs::read_to_string(&said).unwrap_or_default());
    // The three an agent made up on 28/12, which Bun does not know either.
    for path in ["/api/topics/", "/api/chat/history", "/api/sessions/5f0c1d9a/messages"] {
        let (status, _, body) = ask(port, "GET", path, "");
        assert!(status == 404 && body == "Not Found", "{path}: {status} {body}");
    }
    assert!(!said.exists(), "{}", std::fs::read_to_string(&said).unwrap_or_default());
}
