//! A turn open across a restart of the server without Bun: the real binary, a
//! model served by the test, and a stop in the middle of the answer, asked
//! (SIGTERM) or not (SIGKILL).
//!
//! Two kinds of engine. One runs inside the server, so its turn is cut and has
//! to be sent again (a configured endpoint). The other runs in a process the
//! broker keeps, so its turn goes on and has to be followed again (the CLI).
#![cfg(unix)]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

const WAIT: Duration = Duration::from_secs(90);

struct Server {
    child: Option<Child>,
    root: PathBuf,
    /// Names this run's sockets, so that its daemons can be ended with it.
    tag: String,
    checkout: bool,
    port: u16,
}

impl Server {
    /// `checkout`: the server finds `server/ai-bridge.mjs`, the daemon that
    /// keeps the CLI sessions, which needs `node`.
    fn new(name: &str, checkout: bool) -> Self {
        let tag = format!("rr-{name}-{}", std::process::id());
        let root = std::env::temp_dir().join(&tag);
        let _ = std::fs::remove_dir_all(&root);
        for dir in ["home/.local/bin", "topics", "data", "app", "public"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        Self { child: None, root, tag, checkout, port: 0 }
    }

    fn start(&mut self) {
        let state = self.root.join("topics/daemon-state.json");
        let _ = std::fs::remove_file(&state);
        let front = if self.checkout { Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf() } else { self.root.clone() };
        let log = std::fs::OpenOptions::new().create(true).append(true).open(self.root.join("server.log")).unwrap();
        let child = Command::new(env!("CARGO_BIN_EXE_topics-server-rs"))
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("SHELL", "/bin/sh")
            .env("TOPICS_RUST_SOLO", "1")
            .env("TOPICS_E2E", "1")
            .env("TOPICS_AUTOMATION_GATE", "off")
            .env("TOPICS_HEAVY_SLOT_PRESSURE", "off")
            .env("TOPICS_CREDENTIALS_KEYCHAIN", "0")
            .env("ANTHROPIC_BASE_URL", "http://127.0.0.1:9")
            .env("NO_TLS", "1")
            .env("SERVER_HOST", "127.0.0.1")
            .env("PORT", "0")
            .env("HOME", self.root.join("home"))
            .env("TOPICS_HOME", self.root.join("topics"))
            .env("DATA_DIR", self.root.join("data"))
            .env("APP_DATA_DIR", self.root.join("app"))
            .env("TOPICS_PUBLIC_DIR", self.root.join("public"))
            .env("TOPICS_FRONT_ROOT", front)
            .env("TOPICS_AI_BRIDGE_SOCKET", format!("/tmp/{}-ai.sock", self.tag))
            .env("TOPICS_PTY_SOCKET", format!("/tmp/{}-pty.sock", self.tag))
            .stdout(Stdio::from(log.try_clone().unwrap()))
            .stderr(Stdio::from(log))
            .spawn()
            .unwrap();
        self.child = Some(child);
        let deadline = Instant::now() + WAIT;
        loop {
            let written = std::fs::read_to_string(&state).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok());
            if let Some(port) = written.and_then(|v| v["port"].as_u64()) {
                self.port = port as u16;
                return;
            }
            let exited = self.child.as_mut().unwrap().try_wait().unwrap();
            assert!(exited.is_none() && Instant::now() < deadline, "the server did not start:\n{}", self.log());
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    fn restart(&mut self, signal: &str) {
        let mut child = self.child.take().unwrap();
        assert!(Command::new("kill").args([signal, &child.id().to_string()]).status().unwrap().success());
        child.wait().unwrap();
        self.start();
    }

    fn log(&self) -> String {
        std::fs::read_to_string(self.root.join("server.log")).unwrap_or_default()
    }

    fn open(&self, method: &str, path: &str, body: &Value) -> TcpStream {
        let body = body.to_string();
        let mut stream = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        stream.set_read_timeout(Some(WAIT)).unwrap();
        write!(stream, "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        stream
    }

    fn api(&self, method: &str, path: &str, body: Value) -> Value {
        let mut answer = Vec::new();
        self.open(method, path, &body).read_to_end(&mut answer).unwrap();
        let text = String::from_utf8_lossy(&answer);
        let status = text.split(' ').nth(1).unwrap_or_default();
        assert!(status.starts_with('2'), "{method} {path}: {text}");
        text.find('{').and_then(|at| serde_json::Deserializer::from_str(&text[at..]).into_iter::<Value>().next()?.ok()).unwrap_or_default()
    }

    /// A chat on `provider`, its id and session.
    fn chat(&self, provider: &str) -> (String, String) {
        let topic = self.api("POST", "/api/topics", json!({ "name": "Resume" }));
        let id = topic["id"].as_str().unwrap().to_string();
        self.api("PATCH", &format!("/api/topics/{id}"), json!({ "provider": provider }));
        (id, topic["sessionKey"].as_str().unwrap().to_string())
    }

    /// Sends a message and reads the stream until `mark` is in it. The stream
    /// stays open: the turn goes on.
    fn send_until(&self, session: &str, mark: &str) -> TcpStream {
        let body = json!({ "sessionKey": session, "messages": [{ "role": "user", "content": "Do the thing." }] });
        let mut stream = self.open("POST", "/api/chat", &body);
        let mut seen = Vec::new();
        let mut piece = [0u8; 4096];
        while !String::from_utf8_lossy(&seen).contains(mark) {
            let read = stream.read(&mut piece).unwrap();
            assert!(read > 0, "the stream ended early: {}\n{}", String::from_utf8_lossy(&seen), self.log());
            seen.extend_from_slice(&piece[..read]);
        }
        stream
    }

    /// The rows of the chat, once `done` accepts them.
    fn rows_when(&self, session: &str, done: impl Fn(&[Row]) -> bool) -> Vec<Row> {
        let deadline = Instant::now() + WAIT;
        loop {
            let db = Connection::open(self.root.join("data/topics.db")).unwrap();
            db.busy_timeout(Duration::from_secs(10)).unwrap();
            let rows: Vec<Row> = db
                .prepare("SELECT role, content, partial FROM messages WHERE session_key = ? ORDER BY sort_order, rowid")
                .unwrap()
                .query_map([session], |r| Ok(Row { role: r.get(0)?, content: r.get::<_, Option<String>>(1)?.unwrap_or_default(), partial: r.get::<_, i64>(2)? != 0 }))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            if done(&rows) {
                return rows;
            }
            assert!(Instant::now() < deadline, "the turn was not taken up again: {rows:?}\n{}", self.log());
            std::thread::sleep(Duration::from_millis(200));
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        // The broker, the terminal bridge and the fake CLI are detached: they are
        // the processes that name this run.
        let _ = Command::new("pkill").args(["-KILL", "-f", &self.tag]).status();
        for kind in ["ai", "pty"] {
            for ext in ["sock", "pid", "log"] {
                let _ = std::fs::remove_file(format!("/tmp/{}-{kind}.{ext}", self.tag));
            }
        }
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

#[derive(Debug)]
struct Row {
    role: String,
    content: String,
    partial: bool,
}

/// An OpenAI-compatible endpoint: its first answer stops after one piece and
/// stays open, every later one is whole.
fn model() -> (u16, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let asked = Arc::new(AtomicUsize::new(0));
    let count = asked.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let count = count.clone();
            std::thread::spawn(move || answer(stream, &count));
        }
    });
    (port, asked)
}

fn answer(mut stream: TcpStream, asked: &AtomicUsize) -> Option<()> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut first = String::new();
    reader.read_line(&mut first).ok()?;
    let mut length = 0;
    loop {
        let mut header = String::new();
        reader.read_line(&mut header).ok()?;
        if let Some(value) = header.to_ascii_lowercase().strip_prefix("content-length:") {
            length = value.trim().parse().ok()?;
        }
        if header.trim().is_empty() {
            break;
        }
    }
    reader.read_exact(&mut vec![0; length]).ok()?;
    if first.contains("/models") {
        let body = r#"{"data":[{"id":"test-model"}]}"#;
        return write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", body.len()).ok();
    }
    let piece = |text: &str| format!("data: {}\n\n", json!({ "choices": [{ "index": 0, "delta": { "content": text }, "finish_reason": null }] }));
    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n").ok()?;
    if asked.fetch_add(1, Ordering::SeqCst) == 0 {
        stream.write_all(piece("cut-here").as_bytes()).ok()?;
        std::thread::sleep(WAIT);
        return Some(());
    }
    write!(stream, "{}data: [DONE]\n\n", piece("whole answer")).ok()
}

/// The turn of an engine inside the server is cut by the stop and sent again.
/// `archived`: a chat a person archived and somebody still writes in.
fn an_endpoint_turn_is_sent_again(name: &str, signal: &str, archived: bool) {
    let (model_port, asked) = model();
    let mut server = Server::new(name, false);
    server.start();
    server.api("POST", "/api/providers/endpoints", json!({ "label": "Test", "baseUrl": format!("http://127.0.0.1:{model_port}/v1") }));
    let (id, session) = server.chat("direct-test");
    if archived {
        server.api("DELETE", &format!("/api/topics/{id}"), json!({ "archived": true }));
        std::thread::sleep(Duration::from_millis(50));
    }
    let open = server.send_until(&session, "cut-here");
    server.restart(signal);
    drop(open);
    let rows = server.rows_when(&session, |rows| rows.iter().any(|r| r.content == "whole answer" && !r.partial));
    assert_eq!(asked.load(Ordering::SeqCst), 2);
    assert!(rows.iter().all(|r| !r.partial), "{rows:?}");
    // An asked stop keeps the text already shown.
    if signal == "-TERM" {
        assert!(rows.iter().any(|r| r.role == "assistant" && r.content == "cut-here"), "{rows:?}\n{}", server.log());
    }
}

#[test]
fn an_endpoint_turn_cut_by_a_graceful_restart_is_resumed() {
    an_endpoint_turn_is_sent_again("term", "-TERM", false);
}

#[test]
fn an_endpoint_turn_cut_by_a_kill_is_resumed() {
    an_endpoint_turn_is_sent_again("kill", "-KILL", false);
}

#[test]
fn an_archived_chat_still_written_in_is_resumed() {
    an_endpoint_turn_is_sent_again("archived", "-TERM", true);
}

/// A CLI that answers in two pieces, the second once `gate` exists. It notes
/// each process of a session in `spawned`.
fn fake_cli(root: &Path) -> (PathBuf, PathBuf) {
    let (gate, spawned) = (root.join("gate"), root.join("spawned"));
    let script = format!(
        r#"#!/bin/sh
case "$1" in --version|-v) echo "2.1.280-test"; exit 0;; esac
case "$*" in *"--input-format stream-json"*) ;; *) exit 0;; esac
for word in "$@"; do
  case "$before" in --session-id|--resume) session="$word";; esac
  before="$word"
done
echo run >> '{spawned}'
say() {{ printf '%s\n' "$1"; }}
text() {{ say '{{"type":"assistant","session_id":"'"$session"'","message":{{"id":"'"$1"'","role":"assistant","model":"test","content":[{{"type":"text","text":"'"$2"'"}}],"usage":{{"input_tokens":1,"output_tokens":1}}}}}}'; }}
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue;; esac
  say '{{"type":"system","subtype":"init","session_id":"'"$session"'","model":"test","tools":[]}}'
  text one 'first-half '
  n=0
  while [ ! -f '{gate}' ] && [ "$n" -lt 600 ]; do sleep 0.2; n=$((n+1)); done
  text two 'second-half'
  say '{{"type":"result","subtype":"success","is_error":false,"session_id":"'"$session"'","num_turns":1,"stop_reason":"end_turn","result":"first-half second-half","duration_ms":1,"total_cost_usd":0}}'
done
"#,
        gate = gate.display(),
        spawned = spawned.display(),
    );
    let path = root.join("home/.local/bin/claude");
    std::fs::write(&path, script).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    (gate, spawned)
}

/// The turn of a CLI outlives the server in the broker, and the next one follows it.
fn a_cli_turn_is_followed_again(name: &str, signal: &str) {
    let mut server = Server::new(name, true);
    let (gate, spawned) = fake_cli(&server.root);
    server.start();
    let (_, session) = server.chat("claude-code");
    let open = server.send_until(&session, "first-half");
    server.restart(signal);
    drop(open);
    std::fs::write(gate, "").unwrap();
    let rows = server.rows_when(&session, |rows| rows.iter().any(|r| r.role == "assistant" && r.content.contains("second-half") && !r.partial));
    let answers: Vec<&str> = rows.iter().filter(|r| r.role == "assistant").map(|r| r.content.trim()).collect();
    assert_eq!(answers, ["first-half second-half"], "{}", server.log());
    assert_eq!(std::fs::read_to_string(spawned).unwrap().lines().count(), 1, "the turn was run again, not followed");
}

#[test]
fn a_cli_turn_is_adopted_after_a_graceful_restart() {
    a_cli_turn_is_followed_again("cli-term", "-TERM");
}

#[test]
fn a_cli_turn_is_adopted_after_a_kill() {
    a_cli_turn_is_followed_again("cli-kill", "-KILL");
}

/// A session whose turn is over is nobody's after the restart: left in the broker
/// it is one orphan process per chat.
#[test]
fn an_idle_cli_session_is_ended_after_a_restart() {
    let mut server = Server::new("cli-idle", true);
    let (gate, _) = fake_cli(&server.root);
    std::fs::write(gate, "").unwrap();
    server.start();
    let (_, session) = server.chat("claude-code");
    let open = server.send_until(&session, "second-half");
    server.rows_when(&session, |rows| rows.iter().any(|r| r.role == "assistant" && !r.partial));
    drop(open);
    let cli = server.root.join("home/.local/bin/claude");
    let running = || Command::new("pgrep").arg("-f").arg(&cli).stdout(Stdio::null()).status().unwrap().success();
    assert!(running(), "the CLI should outlive its turn\n{}", server.log());
    server.restart("-TERM");
    let deadline = Instant::now() + WAIT;
    while running() {
        assert!(Instant::now() < deadline, "the idle session was left running:\n{}", server.log());
        std::thread::sleep(Duration::from_millis(200));
    }
}
