//! The Mac confirmation of a run (CHAT-RUN-06) against a stand-in of the
//! installed service: the server without Bun calls it itself, says it waits,
//! records a refusal as such and hangs up on a Stop. The service and its window
//! are tested in `admin_mac_service.rs`; Touch ID needs a Mac. Debug builds
//! only: a release build does not read `TOPICS_ADMIN_BENCH`.
#![cfg(all(unix, debug_assertions))]

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};

use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};
use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, Connection};

const KEY: &str = "0123456789abcdef0123456789abcdef";
const APPROVED: &str = "echo sudo approved";
const REFUSED: &str = "echo sudo refused";

const CHALLENGE: [u8; 16] = *b"0123456789abcdef";

/// One call the service got: the connection, who made it and what it asked.
struct Call {
    stream: UnixStream,
    pid: u32,
    cwd: String,
    command: String,
}

impl Call {
    fn frame(&mut self, kind: u8, data: &str) {
        let header = [&[kind][..], &u32::try_from(data.len()).unwrap().to_be_bytes()].concat();
        self.stream.write_all(&[header, data.as_bytes().to_vec()].concat()).unwrap();
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn peer_of(stream: &UnixStream) -> u32 {
    use std::os::fd::AsRawFd;
    let mut peer = libc::ucred { pid: 0, uid: 0, gid: 0 };
    let mut length = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: `peer` and `length` are ours and sized for the option.
    let ok = unsafe { libc::getsockopt(stream.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED, (&mut peer as *mut libc::ucred).cast(), &mut length) };
    assert_eq!(ok, 0);
    peer.pid as u32
}

#[cfg(target_vendor = "apple")]
fn peer_of(stream: &UnixStream) -> u32 {
    use std::os::fd::AsRawFd;
    let mut pid: libc::pid_t = 0;
    let mut length = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    // SAFETY: `pid` and `length` are ours and sized for the option.
    let ok = unsafe { libc::getsockopt(stream.as_raw_fd(), libc::SOL_LOCAL, libc::LOCAL_PEERPID, (&mut pid as *mut libc::pid_t).cast(), &mut length) };
    assert_eq!(ok, 0);
    pid as u32
}

fn serve(listener: UnixListener) -> Receiver<Call> {
    let (sender, receiver) = channel();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
            stream.write_all(&[&[b'C', 0, 0, 0, 16][..], &CHALLENGE].concat()).unwrap();
            let mut echoed = [0u8; 16];
            stream.read_exact(&mut echoed).unwrap();
            assert_eq!(echoed, CHALLENGE);
            let mut text = || {
                let (mut bytes, mut byte) = (Vec::new(), [0u8; 1]);
                while stream.read_exact(&mut byte).is_ok() && byte[0] != 0 {
                    bytes.push(byte[0]);
                }
                String::from_utf8(bytes).unwrap()
            };
            let (cwd, command) = (text(), text());
            let pid = peer_of(&stream);
            if sender.send(Call { stream, pid, cwd, command }).is_err() {
                return;
            }
        }
    });
    receiver
}

struct Server {
    child: Child,
    root: PathBuf,
    port: u16,
    calls: Receiver<Call>,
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
    let socket = root.join("admin.sock");
    let calls = serve(UnixListener::bind(&socket).unwrap());
    let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let child = Command::new(env!("CARGO_BIN_EXE_topics-server-rs"))
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("TOPICS_RUST_SOLO", "1")
        .env("TOPICS_E2E", "1")
        .env("TOPICS_ADMIN_BENCH", &socket)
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
    let mut server = Server { child, root, port, calls };
    let deadline = Instant::now() + Duration::from_secs(90);
    while !server.root.join("topics/daemon-state.json").is_file() || TcpStream::connect(("127.0.0.1", port)).is_err() {
        assert!(server.child.try_wait().unwrap().is_none() && Instant::now() < deadline, "the server did not start");
        std::thread::sleep(Duration::from_millis(100));
    }
    server
}

impl Server {
    fn asked(&self) -> Call {
        self.calls.recv_timeout(Duration::from_secs(20)).expect("the service was not called")
    }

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

    fn run(&self, command: &str, extra: &[(&str, &str)]) -> (u16, Value) {
        let mut headers = vec![("X-Topics-Action-Origin", "interface")];
        headers.extend_from_slice(extra);
        self.call("POST", RUNS, &headers, &run_body(command))
    }

    fn press_run(&self, command: &str, extra: &[(&str, &str)]) -> String {
        let (status, answer) = self.run(command, extra);
        assert_eq!(status, 200, "{answer}");
        answer["runId"].as_str().unwrap().to_string()
    }

    fn runs(&self) -> i64 {
        let db = Connection::open(self.root.join("data/topics.db")).unwrap();
        db.busy_timeout(Duration::from_secs(10)).unwrap();
        db.query_row("SELECT count(*) FROM command_runs", [], |r| r.get(0)).unwrap()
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

const RUNS: &str = "/api/sessions/s1/command-runs";

fn run_body(command: &str) -> String {
    json!({ "command": command, "blockKey": 1, "messageId": "reply", "askKey": KEY }).to_string()
}

/// The `X-Topics-Person-Signature` the app puts on a POST of `body` to `target`.
fn signature(key: &SigningKey, target: &str, body: &str) -> String {
    let ts = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis();
    let nonce = format!("{ts:032x}");
    let digest: String = Sha256::digest(body.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    let signed = key.sign(format!("v2\nPOST\n{target}\n{digest}\n{ts}\n{nonce}").as_bytes());
    format!("{ts}.{nonce}.{}", base64::engine::general_purpose::STANDARD.encode(signed.to_bytes()))
}

#[test]
fn the_server_itself_calls_the_mac_and_records_what_it_says() {
    let server = start();
    let db = Connection::open(server.root.join("data/topics.db")).unwrap();
    db.busy_timeout(Duration::from_secs(10)).unwrap();
    let reply = format!("```bash\n{APPROVED}\n```\n```bash\n{REFUSED}\n```");
    db.execute(
        "INSERT INTO messages (id, session_key, role, content, timestamp) VALUES ('reply', 's1', 'assistant', ?, '2026-01-01T00:00:00Z')",
        params![reply],
    )
    .unwrap();
    let is = |id: String, status: &'static str| move |r: &Value| r["runId"] == id.as_str() && r["status"] == status;

    let id = server.press_run(APPROVED, &[]);
    server.run_of(|r| r["waitingMac"] == true);
    let mut call = server.asked();
    assert_eq!(call.pid, server.child.id(), "the server calls, no process it starts");
    assert_eq!(call.command, APPROVED);
    assert!(!call.cwd.is_empty());
    call.frame(b'A', "");
    call.frame(b'O', "service ran it\n");
    call.frame(b'X', "0");
    let done = server.run_of(is(id, "done"));
    assert!(done["output"].as_str().unwrap().contains("service ran it"), "{done}");
    assert_eq!(done["command"], APPROVED, "the row keeps the command of the reply");

    let id = server.press_run(REFUSED, &[]);
    server.asked().frame(b'R', "");
    let refused = server.run_of(is(id, "cancelled"));
    assert_eq!(refused["exitCode"], 77);

    // The command's own exit code is the run's.
    let id = server.press_run(APPROVED, &[]);
    let mut call = server.asked();
    call.frame(b'A', "");
    call.frame(b'X', "3");
    drop(call);
    assert_eq!(server.run_of(is(id, "error"))["exitCode"], 3);

    // Stop while the question is on the Mac's screen hangs up at once.
    let id = server.press_run(APPROVED, &[]);
    let mut call = server.asked();
    server.run_of(|r| r["waitingMac"] == true && r["runId"] == id.as_str());
    let (status, answer) = server.call("POST", &format!("/api/scripts/{id}/stop"), &[("X-Topics-Action-Origin", "interface")], "");
    assert_eq!(status, 200, "{answer}");
    call.stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    assert_eq!(call.stream.read(&mut [0u8; 1]).unwrap(), 0, "the server did not hang up on a waiting question");

    // Stop hangs up: the service kills what it runs.
    let id = server.press_run(APPROVED, &[]);
    let mut call = server.asked();
    call.frame(b'A', "");
    server.run_of(|r| r["runId"] == id.as_str() && r["waitingMac"].is_null());
    let (status, answer) = server.call("POST", &format!("/api/scripts/{id}/stop"), &[("X-Topics-Action-Origin", "interface")], "");
    assert_eq!(status, 200, "{answer}");
    assert_eq!(call.stream.read(&mut [0u8; 1]).unwrap(), 0, "the server did not hang up");

    // A command the reply does not hold to the character goes to no service.
    let id = server.press_run("echo sudo approved  ", &[]);
    server.run_of(is(id, "done"));
    // Nor does a request that carries an agent's credential.
    let id = server.press_run(APPROVED, &[("X-Topics-Session-Token", "agent")]);
    server.run_of(is(id, "done"));
    assert!(server.calls.try_recv().is_err(), "the service was called");

    // The answer to a password field: the click is enough while no key of the
    // person is registered, then it takes their signature. The key is a file of
    // the home folder only outside a Mac.
    if cfg!(target_os = "linux") {
        let answer = || {
            server.call("POST", "/api/sessions/s1/command-runs/gone/password", &[("X-Topics-Action-Origin", "interface")], r#"{"promptId":"p","password":"x"}"#)
        };
        let (status, body) = answer();
        assert_eq!((status, body["code"].as_str()), (409, Some("prompt_gone")), "{body}");
        let key = SigningKey::from_bytes(&[7; 32]);
        let public = base64::engine::general_purpose::STANDARD.encode(key.verifying_key().to_bytes());
        std::fs::write(server.root.join("topics/person-key.pub"), public + "\n").unwrap();
        let (status, body) = answer();
        assert_eq!((status, body["code"].as_str()), (403, Some("person_only")), "{body}");

        // With a key registered the Mac window takes a signed Run: the header
        // of the interface alone starts nothing and opens nothing.
        let before = server.runs();
        let (status, body) = server.run(APPROVED, &[]);
        assert_eq!((status, body["code"].as_str()), (403, Some("person_only")), "{body}");
        // A signature of another body is no signature of this one.
        let other = signature(&key, RUNS, &run_body(REFUSED));
        let (status, body) = server.run(APPROVED, &[("X-Topics-Person-Signature", &other)]);
        assert_eq!((status, body["code"].as_str()), (403, Some("person_only")), "{body}");
        std::thread::sleep(Duration::from_millis(300));
        assert!(server.calls.try_recv().is_err(), "the service was called");
        assert_eq!(server.runs(), before, "a refused Run was started");

        let signed = signature(&key, RUNS, &run_body(APPROVED));
        let id = server.press_run(APPROVED, &[("X-Topics-Person-Signature", &signed)]);
        server.asked().frame(b'R', "");
        server.run_of(is(id, "cancelled"));

        // A command that asks for no rights takes none.
        let id = server.press_run("echo plain", &[]);
        server.run_of(is(id, "done"));
    }
}
