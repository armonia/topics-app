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
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::json;
use topics_server_core::rusqlite::Connection;

mod support;
use support::{Server, WAIT};

impl Server {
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

#[derive(Debug)]
struct Row {
    role: String,
    content: String,
    partial: bool,
}

/// The bodies of the turns the model was asked, in order.
type Asked = Arc<Mutex<Vec<String>>>;

/// An OpenAI-compatible endpoint: its first answer stops after one piece and
/// stays open, every later one is whole.
fn model() -> (u16, Asked) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let asked = Asked::default();
    let bodies = asked.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let bodies = bodies.clone();
            std::thread::spawn(move || answer(stream, &bodies));
        }
    });
    (port, asked)
}

/// The cut turn was asked twice: once before the stop, once after.
fn assert_asked_twice(asked: &Asked, server: &Server) {
    let bodies = asked.lock().unwrap().clone();
    assert_eq!(bodies.len(), 2, "the model was asked:\n{}\n{}", bodies.join("\n"), server.log());
}

/// A connection opened and closed with nothing in it, as a client that gives up
/// leaves behind: it is not a turn.
fn connect_and_leave(port: u16) {
    drop(TcpStream::connect(("127.0.0.1", port)).unwrap());
}

fn answer(mut stream: TcpStream, asked: &Asked) -> Option<()> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut first = String::new();
    if reader.read_line(&mut first).ok()? == 0 {
        return None;
    }
    let mut length = 0;
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).ok()? == 0 {
            return None;
        }
        if let Some(value) = header.to_ascii_lowercase().strip_prefix("content-length:") {
            length = value.trim().parse().ok()?;
        }
        if header.trim().is_empty() {
            break;
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).ok()?;
    if first.contains("/models") {
        let body = r#"{"data":[{"id":"test-model"}]}"#;
        return write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", body.len()).ok();
    }
    let mut request = first.split_whitespace();
    if request.next() != Some("POST") || !request.next().is_some_and(|path| path.ends_with("/chat/completions")) {
        return write!(stream, "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n").ok();
    }
    let turn = {
        let mut bodies = asked.lock().unwrap();
        bodies.push(String::from_utf8_lossy(&body).into_owned());
        bodies.len()
    };
    let piece = |text: &str| format!("data: {}\n\n", json!({ "choices": [{ "index": 0, "delta": { "content": text }, "finish_reason": null }] }));
    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n").ok()?;
    if turn == 1 {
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
    connect_and_leave(model_port);
    server.restart(signal);
    drop(open);
    let rows = server.rows_when(&session, |rows| rows.iter().any(|r| r.content == "whole answer" && !r.partial));
    assert_asked_twice(&asked, &server);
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

/// The providers register in the background: on a busy machine they are ready after the first
/// resume pass has started. Here the stored session of one of them is a pipe that answers late.
#[test]
fn a_cut_turn_waits_for_the_providers_of_the_boot() {
    let (model_port, asked) = model();
    let mut server = Server::new("late-providers", false);
    let stored = server.root.join("muse-auth.json");
    server.env = vec![("MUSE_BIN".into(), "/bin/sh".into()), ("MUSE_AUTH_PATH".into(), stored.display().to_string())];
    server.start();
    server.api("POST", "/api/providers/endpoints", json!({ "label": "Test", "baseUrl": format!("http://127.0.0.1:{model_port}/v1") }));
    let (_, session) = server.chat("direct-test");
    let open = server.send_until(&session, "cut-here");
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
    server.restart("-KILL");
    drop(open);
    server.rows_when(&session, |rows| rows.iter().any(|r| r.content == "whole answer" && !r.partial));
    assert_asked_twice(&asked, &server);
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
    assert!(server.lossless(), "LOSSLESS-09: the broker keeps this turn\n{}", server.log());
    server.restart(signal);
    assert!(server.lossless(), "LOSSLESS-09: it still does after the restart\n{}", server.log());
    drop(open);
    std::fs::write(gate, "").unwrap();
    let rows = server.rows_when(&session, |rows| rows.iter().any(|r| r.role == "assistant" && r.content.contains("second-half") && !r.partial));
    let answers: Vec<&str> = rows.iter().filter(|r| r.role == "assistant").map(|r| r.content.trim()).collect();
    assert_eq!(answers, ["first-half second-half"], "{}", server.log());
    assert_eq!(std::fs::read_to_string(spawned).unwrap().lines().count(), 1, "the turn was run again, not followed");
}

/// One turn the server would take down with it is enough, whoever else is safe.
/// @covers LOSSLESS-09
#[test]
fn a_turn_inside_the_server_beside_one_in_the_broker_is_a_loss() {
    let (model_port, _) = model();
    let mut server = Server::new("mixed", true);
    let (gate, _) = fake_cli(&server.root);
    server.start();
    server.api("POST", "/api/providers/endpoints", json!({ "label": "Test", "baseUrl": format!("http://127.0.0.1:{model_port}/v1") }));
    assert!(server.lossless(), "nobody at work\n{}", server.log());
    let _cli = server.send_until(&server.chat("claude-code").1, "first-half");
    assert!(server.lossless(), "{}", server.log());
    let _endpoint = server.send_until(&server.chat("direct-test").1, "cut-here");
    assert!(!server.lossless());
    std::fs::write(gate, "").unwrap();
}

/// With the broker off the turn of a CLI is a child of the server.
/// @covers LOSSLESS-09
#[test]
fn with_the_broker_off_no_restart_is_lossless() {
    let mut server = Server::new("broker-off", true);
    server.env.push(("TOPICS_AI_BRIDGE".into(), "0".into()));
    let (gate, spawned) = fake_cli(&server.root);
    server.start();
    assert!(!server.lossless());
    let (_, session) = server.chat("claude-code");
    let open = server.send_until(&session, "first-half");
    assert!(!server.lossless());
    server.restart("-TERM");
    drop(open);
    std::fs::write(gate, "").unwrap();
    server.rows_when(&session, |rows| rows.iter().any(|r| r.role == "assistant" && r.content.contains("second-half") && !r.partial));
    assert_eq!(std::fs::read_to_string(spawned).unwrap().lines().count(), 2, "the turn was cut and run again\n{}", server.log());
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

/// A CLI that opens a turn by itself, as when a Monitor or a background command
/// ends: once after its first answer, when `wake` exists. That turn and the
/// answer to the second message stop halfway until `go-on` and `gate` exist.
fn waking_cli(root: &Path) {
    let script = r#"#!/bin/sh
case "$1" in --version|-v) echo "2.1.280-test"; exit 0;; esac
case "$*" in *"--input-format stream-json"*) ;; *) exit 0;; esac
for word in "$@"; do
  case "$before" in --session-id|--resume) session="$word";; esac
  before="$word"
done
say() { printf '%s\n' "$1"; }
init() { say '{"type":"system","subtype":"init","session_id":"'"$session"'","model":"test","tools":[]}'; }
text() { say '{"type":"assistant","session_id":"'"$session"'","message":{"id":"'"$1"'","role":"assistant","model":"test","content":[{"type":"text","text":"'"$2"'"}],"usage":{"input_tokens":1,"output_tokens":1}}}'; }
result() { say '{"type":"result","subtype":"success","is_error":false,"session_id":"'"$session"'","num_turns":1,"stop_reason":"end_turn","result":"'"$1"'","duration_ms":1,"total_cost_usd":0}'; }
hold() { n=0; while [ ! -f "ROOT/$1" ] && [ "$n" -lt 600 ]; do sleep 0.2; n=$((n+1)); done; }
wake() { hold wake; init; text w1 'build-is '; hold go-on; text w2 'green'; result 'build-is green'; }
turn=0
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue;; esac
  turn=$((turn+1))
  init
  if [ "$turn" = 1 ]; then text a1 'watching'; result 'watching'; wake & continue; fi
  text "a$turn" 'second-half-one '
  hold gate
  text "b$turn" 'second-half-two'
  result 'second-half-one second-half-two'
done
"#
    .replace("ROOT", &root.display().to_string());
    let path = root.join("home/.local/bin/claude");
    std::fs::write(&path, script).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

fn answers(rows: &[Row]) -> Vec<&str> {
    rows.iter().filter(|r| r.role == "assistant").map(|r| r.content.trim()).collect()
}

/// The first turn of `waking_cli`, over: nobody listens to the session any more.
fn watching_chat(name: &str) -> (Server, String) {
    let mut server = Server::new(name, true);
    waking_cli(&server.root);
    server.start();
    let (_, session) = server.chat("claude-code");
    drop(server.send_until(&session, "[DONE]"));
    let rows = server.rows_when(&session, |rows| rows.iter().any(|r| r.role == "assistant" && !r.partial));
    assert_eq!(answers(&rows), ["watching"]);
    (server, session)
}

/// MONITOR-02 and MONITOR-03: the answer to a turn nobody asked for is a row of
/// its own, once, and while it runs the chat takes no other turn.
#[test]
fn a_turn_the_cli_opens_by_itself_is_answered_in_the_chat() {
    let (server, session) = watching_chat("cli-woken");
    std::fs::write(server.root.join("wake"), "").unwrap();
    server.rows_when(&session, |rows| answers(rows).len() == 2);

    let body = json!({ "sessionKey": session, "messages": [{ "role": "user", "content": "And now?" }] });
    let mut refused = String::new();
    server.open("POST", "/api/chat", &body).read_to_string(&mut refused).unwrap();
    assert!(refused.starts_with("HTTP/1.1 409") && refused.contains("stream_in_flight"), "{refused}");

    std::fs::write(server.root.join("go-on"), "").unwrap();
    let rows = server.rows_when(&session, |rows| answers(rows).len() == 2 && rows.iter().all(|r| !r.partial));
    assert_eq!(answers(&rows), ["watching", "build-is green"], "{}", server.log());
    assert_eq!(rows.iter().filter(|r| r.role == "user").count(), 1, "nobody wrote a second message: {rows:?}");
    let history = server.api("GET", &format!("/api/history/{}", session.replace(':', "%3A")), json!({}));
    assert!(history.to_string().contains(r#""kind":"woken""#), "the row does not say what woke it: {history}");

    // The next message has its own turn, with nothing of the woken one in it.
    std::fs::write(server.root.join("gate"), "").unwrap();
    drop(server.send_until(&session, "second-half-two"));
    let rows = server.rows_when(&session, |rows| answers(rows).len() == 3 && rows.iter().all(|r| !r.partial));
    assert_eq!(answers(&rows), ["watching", "build-is green", "second-half-one second-half-two"], "{}", server.log());
}

/// The broker keeps every line since the CLI was born: following the turn a
/// restart left open reads the finished wake again, and must not answer it again.
#[test]
fn a_finished_woken_turn_does_not_come_back_after_a_restart() {
    let (mut server, session) = watching_chat("cli-woken-kill");
    for gate in ["wake", "go-on"] {
        std::fs::write(server.root.join(gate), "").unwrap();
    }
    server.rows_when(&session, |rows| answers(rows).len() == 2 && rows.iter().all(|r| !r.partial));
    let open = server.send_until(&session, "second-half-one");
    server.restart("-KILL");
    drop(open);
    std::fs::write(server.root.join("gate"), "").unwrap();
    let rows = server.rows_when(&session, |rows| rows.iter().all(|r| !r.partial) && answers(rows).last().is_some_and(|a| a.contains("second-half-two")));
    assert_eq!(answers(&rows), ["watching", "build-is green", "second-half-one second-half-two"], "{}", server.log());
}
