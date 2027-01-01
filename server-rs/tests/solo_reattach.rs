//! The server without Bun, killed in the middle of a turn and started again: the
//! turn goes on in the turn host, and the new server has to pick it up. A real
//! server, broker daemon and turn host, against a paced stub of the model API.
//!
//! Needs `node` and the turn host binary (`TOPICS_TURN_HOST_BIN`, or
//! `native/turn-host/target/release/turn-host`).
#![cfg(unix)]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, Connection};

const PIECES: usize = 60;
const PACE: Duration = Duration::from_millis(100);

fn whole_text() -> String {
    (0..PIECES).map(|n| format!("w{n:02} ")).collect()
}

/// What the stub has been asked and has said.
#[derive(Default)]
struct Model {
    /// Pieces written so far, over every request.
    said: AtomicUsize,
    /// The body of every streamed request.
    asked: Mutex<Vec<String>>,
}

fn event(out: &mut TcpStream, data: Value) -> std::io::Result<()> {
    write!(out, "event: {}\ndata: {data}\n\n", data["type"].as_str().unwrap_or(""))
}

fn answer(mut socket: TcpStream, model: &Model) -> std::io::Result<()> {
    let mut reader = BufReader::new(socket.try_clone()?);
    let (mut head, mut length) = (String::new(), 0);
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 {
            return Ok(());
        }
        if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
            length = value.trim().parse().unwrap_or(0);
        }
        if line == "\r\n" {
            break;
        }
        head.push_str(&line);
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body)?;
    let body = String::from_utf8_lossy(&body).into_owned();
    let streamed = head.starts_with("POST /v1/messages") && serde_json::from_str::<Value>(&body).is_ok_and(|v| v["stream"] == true);
    if !streamed {
        let said = json!({"content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}).to_string();
        return write!(socket, "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{said}", said.len());
    }
    model.asked.lock().unwrap().push(body);
    write!(socket, "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n")?;
    event(&mut socket, json!({"type":"message_start","message":{"usage":{"input_tokens":1}}}))?;
    event(&mut socket, json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}))?;
    for n in 0..PIECES {
        std::thread::sleep(PACE);
        event(&mut socket, json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":format!("w{n:02} ")}}))?;
        model.said.fetch_add(1, Ordering::SeqCst);
    }
    event(&mut socket, json!({"type":"content_block_stop","index":0}))?;
    event(&mut socket, json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}))?;
    event(&mut socket, json!({"type":"message_stop"}))
}

fn stub() -> (String, Arc<Model>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let model = Arc::new(Model::default());
    let serving = model.clone();
    std::thread::spawn(move || {
        for socket in listener.incoming().flatten() {
            let model = serving.clone();
            std::thread::spawn(move || drop(answer(socket, &model)));
        }
    });
    (url, model)
}

/// One installation on disk, and the server now running over it.
struct Install {
    root: PathBuf,
    url: String,
    model: Arc<Model>,
    server: Option<Child>,
    port: u16,
    /// Added to the environment of the next start.
    env: Vec<(&'static str, PathBuf)>,
}

impl Drop for Install {
    fn drop(&mut self) {
        self.kill("KILL");
        // The broker outlives its server: it is named by this folder.
        let _ = Command::new("pkill").arg("-9").arg("-f").arg(&self.root).status();
        if std::thread::panicking() {
            eprintln!("--- server log of the failed case\n{}", std::fs::read_to_string(self.root.join("server.log")).unwrap_or_default());
        }
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

impl Install {
    fn new(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!("reattach-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for dir in ["home/.claude", "topics", "data", "app", "public", "runtime/bridges", "work"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        let credentials = json!({"claudeAiOauth":{"accessToken":"stub-token","refreshToken":"stub-refresh","expiresAt":4102444800000u64}});
        std::fs::write(root.join("home/.claude/.credentials.json"), credentials.to_string()).unwrap();
        let checkout = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").canonicalize().unwrap();
        std::os::unix::fs::symlink(checkout.join("runtime/bridges/ai-bridge.mjs"), root.join("runtime/bridges/ai-bridge.mjs")).unwrap();
        let (url, model) = stub();
        Self { root, url, model, server: None, port: 0, env: Vec::new() }
    }

    fn start(&mut self) {
        let checkout = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").canonicalize().unwrap();
        let turn_host = std::env::var_os("TOPICS_TURN_HOST_BIN").map_or_else(|| checkout.join("native/turn-host/target/release/turn-host"), PathBuf::from);
        assert!(turn_host.is_file(), "build the turn host first, or name it in TOPICS_TURN_HOST_BIN");
        let state = self.root.join("topics/daemon-state.json");
        let _ = std::fs::remove_file(&state);
        let log = std::fs::OpenOptions::new().create(true).append(true).open(self.root.join("server.log")).unwrap();
        let child = Command::new(env!("CARGO_BIN_EXE_topics-server-rs"))
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("TOPICS_RUST_SOLO", "1")
            .env("TOPICS_E2E", "1")
            .env("NO_TLS", "1")
            .env("SERVER_HOST", "127.0.0.1")
            .env("PORT", "0")
            .env("HOME", self.root.join("home"))
            .env("TOPICS_HOME", self.root.join("topics"))
            .env("DATA_DIR", self.root.join("data"))
            .env("APP_DATA_DIR", self.root.join("app"))
            .env("TOPICS_PUBLIC_DIR", self.root.join("public"))
            .env("TOPICS_FRONT_ROOT", &self.root)
            .env("TOPICS_TURN_HOST_BIN", turn_host)
            .env("ANTHROPIC_BASE_URL", &self.url)
            .envs(self.env.iter().map(|(k, v)| (k, v)))
            .stdout(log.try_clone().unwrap())
            .stderr(log)
            .spawn()
            .unwrap();
        self.server = Some(child);
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            let written = std::fs::read_to_string(&state).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok());
            if let Some(port) = written.and_then(|v| v["port"].as_u64()) {
                self.port = port as u16;
                return;
            }
            let running = self.server.as_mut().is_some_and(|c| c.try_wait().unwrap().is_none());
            assert!(running && Instant::now() < deadline, "the server did not start");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// Stops the server with `signal`, and waits until it is gone.
    fn kill(&mut self, signal: &str) {
        let Some(mut child) = self.server.take() else { return };
        let _ = Command::new("kill").arg(format!("-{signal}")).arg(child.id().to_string()).status();
        let deadline = Instant::now() + Duration::from_secs(30);
        while child.try_wait().unwrap().is_none() {
            assert!(Instant::now() < deadline, "the server did not stop on {signal}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn open(&self, method: &str, path: &str, body: &str) -> TcpStream {
        let mut stream = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
        write!(stream, "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        stream
    }

    /// The whole answer of a route that answers with JSON.
    fn json(&self, method: &str, path: &str, body: &str) -> Value {
        let mut answer = String::new();
        let _ = self.open(method, path, body).read_to_string(&mut answer);
        let (head, body) = answer.split_once("\r\n\r\n").unwrap_or_default();
        assert!(head.starts_with("HTTP/1.1 2"), "{method} {path}: {answer}");
        // Chunked or whole: the object is between the first and the last brace.
        let (from, to) = (body.find('{').unwrap(), body.rfind('}').unwrap());
        serde_json::from_str(&body[from..=to]).unwrap_or_else(|e| panic!("{method} {path}: {e}: {body}"))
    }

    /// `losslessRestart` as `/__daemon/healthz` says it now (LOSSLESS-09).
    fn lossless(&self) -> bool {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            // Just after a boot the state file is written a second time, with a new token.
            let state: Value = serde_json::from_str(&std::fs::read_to_string(self.root.join("topics/daemon-state.json")).unwrap()).unwrap();
            let mut stream = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
            write!(stream, "GET /__daemon/healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nAuthorization: Bearer {}\r\n\r\n", state["token"].as_str().unwrap()).unwrap();
            let mut answer = String::new();
            let _ = stream.read_to_string(&mut answer);
            if answer.starts_with("HTTP/1.1 200") {
                return answer.contains("\"losslessRestart\":true");
            }
            assert!(Instant::now() < deadline, "{answer}");
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    fn database(&self) -> Connection {
        let db = Connection::open(self.root.join("data/topics.db")).unwrap();
        db.busy_timeout(Duration::from_secs(10)).unwrap();
        db
    }

    fn chat(&self) -> String {
        let made = self.json("POST", "/api/topics", r#"{"name":"cut"}"#);
        let topic = if made["topic"].is_object() { &made["topic"] } else { &made };
        topic["sessionKey"].as_str().unwrap_or_else(|| panic!("no session key: {made}")).to_string()
    }

    /// Sends a message and leaves the answer to stream on, read and dropped.
    fn say(&self, session: &str) {
        let body = json!({ "sessionKey": session, "provider": "topics", "messages": [{ "role": "user", "content": "count" }] }).to_string();
        let mut stream = self.open("POST", "/api/chat", &body);
        std::thread::spawn(move || drop(std::io::copy(&mut stream, &mut std::io::sink())));
    }

    fn wait_for(&self, what: &str, limit: Duration, mut done: impl FnMut() -> bool) {
        let deadline = Instant::now() + limit;
        while !done() {
            assert!(Instant::now() < deadline, "{what}: {}", self.rows_of_every_chat());
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn rows_of_every_chat(&self) -> String {
        let db = self.database();
        let mut statement = db.prepare("SELECT session_key, role, partial, COALESCE(end_reason, ''), substr(content, 1, 400) FROM messages ORDER BY rowid").unwrap();
        let rows = statement
            .query_map([], |r| Ok(format!("\n{} {} partial={} end={} {:?}", r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?)))
            .unwrap();
        rows.map(Result::unwrap).collect()
    }

    /// `(content, partial, end_reason)` of the assistant rows of a chat.
    fn answers(&self, session: &str) -> Vec<(String, bool, String)> {
        let db = self.database();
        let mut statement = db.prepare("SELECT content, partial, COALESCE(end_reason, '') FROM messages WHERE session_key = ? AND role = 'assistant' ORDER BY sort_order").unwrap();
        let rows = statement.query_map(params![session], |r| Ok((r.get(0)?, r.get::<_, i64>(1)? != 0, r.get(2)?))).unwrap();
        rows.map(Result::unwrap).collect()
    }
}

/// Cuts a turn at piece 20 of 60 with `signal`, starts the server again, opens
/// the chat at once, and expects the one answer whole.
fn cut_and_come_back(signal: &str, round: usize) {
    let mut install = Install::new(&format!("{signal}{round}"));
    install.start();
    let session = install.chat();
    install.say(&session);
    install.wait_for("the turn did not start", Duration::from_secs(60), || install.model.said.load(Ordering::SeqCst) >= 20);
    assert!(install.lossless(), "{signal} {round}: the broker keeps this turn");
    install.kill(signal);
    assert!(install.model.said.load(Ordering::SeqCst) < PIECES, "the cut came after the end of the turn");
    install.start();
    assert!(install.lossless(), "{signal} {round}: it still does after the restart");
    install.json("GET", &format!("/api/history/{session}"), "");
    let opened = install.answers(&session);
    install.wait_for(&format!("{signal} {round}: the turn was not resumed"), Duration::from_secs(20), || {
        install.answers(&session).iter().all(|a| !a.1) && install.answers(&session).iter().any(|a| a.0.contains("w59"))
    });
    let answers = install.answers(&session);
    assert_eq!(answers.len(), 1, "{signal} {round}: one answer, no piece twice: {}", install.rows_of_every_chat());
    assert_eq!(answers[0].0.trim_end(), whole_text().trim_end(), "{signal} {round}");
    assert_ne!(answers[0].2, "closed-outside", "{signal} {round}: opened before the reattach: {opened:?}");
    assert_eq!(install.model.asked.lock().unwrap().len(), 1, "{signal} {round}: the message was sent to the model again");
}

/// 4 of 4, each on an installation of its own.
fn four_times(signal: &'static str) {
    let failed: Vec<String> = (0..4)
        .map(|round| std::thread::spawn(move || cut_and_come_back(signal, round)))
        .enumerate()
        .filter_map(|(round, run)| run.join().err().map(|_| format!("round {round}")))
        .collect();
    assert!(failed.is_empty(), "{signal}: {} of 4 turns were not resumed: {failed:?}", failed.len());
}

#[test]
fn a_turn_cut_by_a_stop_is_resumed_whole() {
    four_times("TERM");
}

#[test]
fn a_turn_cut_by_a_kill_is_resumed_whole() {
    four_times("KILL");
}

/// The engines register in the background, the native one after muse. Here the stored session of muse is a
/// pipe that answers late: a card judged before its engine is there has no live turn, and the model is asked
/// again beside the turn still running (1 restart in 16 on the program of 3.0, 01/01).
///
/// @covers LOSSLESS-10
#[test]
fn a_card_waits_for_its_engine_before_it_is_judged() {
    let mut install = Install::new("late-engine");
    let stored = install.root.join("muse-auth.json");
    install.env = vec![("MUSE_BIN", "/bin/sh".into()), ("MUSE_AUTH_PATH", stored.clone())];
    install.start();
    let session = install.chat();
    install.say(&session);
    install.wait_for("the turn did not start", Duration::from_secs(60), || install.model.said.load(Ordering::SeqCst) >= 20);
    let db = install.database();
    db.execute("UPDATE app_settings SET auto_dispatch = 1", []).unwrap();
    db.execute(
        "INSERT INTO tasks (id, project_id, text, status, dispatch_state, assigned_topic_id, created_at, updated_at)
         SELECT 'card', 'b', 'count', 'in_progress', 'working', id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM topics WHERE session_key = ?",
        params![session],
    )
    .unwrap();
    install.kill("TERM");
    assert!(Command::new("mkfifo").arg(&stored).status().unwrap().success());
    std::thread::spawn(move || {
        while let Ok(mut pipe) = std::fs::OpenOptions::new().write(true).open(&stored) {
            std::thread::sleep(Duration::from_secs(2));
            let _ = pipe.write_all(b"{}");
            drop(pipe);
            // Opened again at once, the reader would never see the end.
            std::thread::sleep(Duration::from_millis(500));
        }
    });
    install.start();
    let log = || std::fs::read_to_string(install.root.join("server.log")).unwrap();
    install.wait_for("the card was not judged", Duration::from_secs(40), || log().contains("[dispatcher] riavvio: 1 riprese"));
    assert!(log().contains("riavvio: 1 riprese (1 in diretta, 0 da capo"), "{}", log());
    install.wait_for("the turn did not end", Duration::from_secs(60), || install.answers(&session).iter().any(|a| a.0.contains("w59") && !a.1));
    assert_eq!(install.model.asked.lock().unwrap().len(), 1, "the message was sent to the model again");
}

/// A sub-agent cut by the restart, whose turn the resume gives up (its chat was
/// closed): the parent is told at once, by the boot's own pass.
#[test]
fn the_parent_of_a_cut_sub_agent_is_told() {
    let mut install = Install::new("child");
    install.start();
    let (parent, child) = (install.chat(), install.chat());
    install.kill("KILL");
    let db = install.database();
    let now: String = db.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 minute')", [], |r| r.get(0)).unwrap();
    db.execute("UPDATE topics SET provider = 'topics' WHERE session_key IN (?, ?)", params![parent, child]).unwrap();
    db.execute("UPDATE topics SET archived = 1 WHERE session_key = ?", params![child]).unwrap();
    db.execute(
        "INSERT INTO messages (id, session_key, role, content, timestamp, partial, sort_order) VALUES ('u-child', ?1, 'user', 'count', ?2, 0, 0)",
        params![child, now],
    )
    .unwrap();
    db.execute(
        "INSERT INTO messages (id, session_key, role, content, timestamp, partial, sort_order, parent_id) VALUES ('a-child', ?1, 'assistant', 'w00 ', ?2, 1, 1, 'u-child')",
        params![child, now],
    )
    .unwrap();
    db.execute(
        "INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at) VALUES ('kid', ?1, 'cut-child', ?2, 'running', 'topics', ?3, ?4)",
        params![parent, install.root.join("work").to_str().unwrap(), child, now],
    )
    .unwrap();
    db.execute("INSERT INTO subagent_started_turns (subagent_id, turn_id, started_at) VALUES ('kid', 'u-child', ?)", params![now]).unwrap();

    install.start();
    let told = || {
        let status: Result<String, _> = db.query_row("SELECT status FROM subagent_reported_turns WHERE subagent_id = 'kid' AND turn_id = 'u-child'", [], |r| r.get(0));
        status.is_ok_and(|s| s == "lost") && install.model.asked.lock().unwrap().iter().any(|body| body.contains("cut-child"))
    };
    // Well under the minute the boot's adoption of the children waits.
    install.wait_for("the parent was not told its sub-agent was cut", Duration::from_secs(20), told);
}
