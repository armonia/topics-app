//! The Mac confirmation of a run (CHAT-RUN-06) against a stand-in of the
//! installed service: the server without Bun calls it itself, says it waits,
//! records a refusal as such and hangs up on a Stop. From a phone it takes the
//! signature of a passkey over the command and hands it to the service. The
//! service and its window are tested in `admin_mac_service.rs`; Touch ID needs
//! a Mac. Debug builds only: a release build does not read `TOPICS_ADMIN_BENCH`.
#![cfg(all(unix, debug_assertions))]

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};

use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};
use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, Connection};

#[path = "support/fake_passkey.rs"]
mod fake_passkey;
use fake_passkey::{admin_challenge, Assertion, FakePasskey, VERIFIED};

const KEY: &str = "0123456789abcdef0123456789abcdef";
const APPROVED: &str = "echo sudo approved";
const REFUSED: &str = "echo sudo refused";

const CHALLENGE: [u8; 16] = *b"0123456789abcdef";
/// The nonce the stand-in gives a confirmation from a phone, and as the app reads it.
const NONCE: [u8; 16] = *b"nonce-of-one-run";
const PHONE_COMMAND: &str = "echo sudo from the phone";

/// One call the service got: the connection, who made it and what it asked.
struct Call {
    stream: UnixStream,
    pid: u32,
    /// `window` or `phone`.
    mode: String,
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
            let (mode, cwd, command) = (text(), text(), text());
            let pid = peer_of(&stream);
            if mode == "phone" {
                stream.write_all(&[&[b'N', 0, 0, 0, 16][..], &NONCE].concat()).unwrap();
            }
            if sender.send(Call { stream, pid, mode, cwd, command }).is_err() {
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
    /// The door where nobody is "this computer": a guest comes through it.
    tunnel: u16,
    calls: Receiver<Call>,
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

fn start(name: &str, extra: &[(&str, &str)]) -> Server {
    start_with(name, extra, false)
}

/// A server whose root owned files are those of the test's `anchor` folder: the
/// passkeys and the switch of the phone, and no key of the app.
fn start_for_phone(name: &str, extra: &[(&str, &str)]) -> Server {
    start_with(name, extra, true)
}

fn start_with(name: &str, extra: &[(&str, &str)], anchored: bool) -> Server {
    let root = std::env::temp_dir().join(format!("admin-mac-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    for dir in ["home", "topics", "data", "app", "public", "anchor"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    let socket = root.join("admin.sock");
    let calls = serve(UnixListener::bind(&socket).unwrap());
    let (port, tunnel) = (free_port(), free_port());
    let anchor = anchored.then(|| ("TOPICS_ADMIN_BENCH_PASSKEYS", root.join("anchor")));
    let child = Command::new(env!("CARGO_BIN_EXE_topics-server-rs"))
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("TOPICS_RUST_SOLO", "1")
        .env("TOPICS_E2E", "1")
        .env("TOPICS_ADMIN_BENCH", &socket)
        .env("TOPICS_TUNNEL_HTTP_PORT", tunnel.to_string())
        .envs(extra.iter().copied())
        .envs(anchor)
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
    let mut server = Server { child, root, port, tunnel, calls };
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
        self.call_on(self.port, method, path, extra, body)
    }

    fn call_on(&self, port: u16, method: &str, path: &str, extra: &[(&str, &str)], body: &str) -> (u16, Value) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
        let headers: String = extra.iter().map(|(k, v)| format!("{k}: {v}\r\n")).collect();
        let request = format!("{method} {path} HTTP/1.1\r\nHost: localhost:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n{body}", body.len());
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
    let server = start("window", &[]);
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
    assert_eq!(call.mode, "window");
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

/// The `X-Topics-Passkey` the app of a phone puts on a POST of `body` to `target`.
fn passkey_header(phone: &FakePasskey, origin: &str, target: &str, body: &str) -> String {
    static SENT: AtomicU64 = AtomicU64::new(0);
    let ts = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis();
    let nonce = format!("{:032x}", SENT.fetch_add(1, Ordering::Relaxed) + 1);
    let payload = format!("v2\nPOST\n{target}\n{}\n{ts}\n{nonce}", hex(&Sha256::digest(body.as_bytes())));
    let a = phone.sign(&Sha256::digest(payload.as_bytes()), origin, VERIFIED);
    format!("{ts}.{nonce}.{}.{}.{}.{}", a.credential_id, a.authenticator_data, a.client_data, a.signature)
}

/// What the app of a phone away from the computer sends with Run: it can sign
/// with a passkey, and it is not on this machine.
fn phone_headers(server: &Server) -> [(&'static str, String); 4] {
    [
        ("X-Topics-Run-Confirm", "passkey".to_string()),
        ("Origin", server.origin()),
        ("Cookie", "topics_device=phone-token".to_string()),
        ("X-Topics-Run-Key", KEY.to_string()),
    ]
}

impl Server {
    fn with_reply(&self, commands: &[&str]) {
        let db = Connection::open(self.root.join("data/topics.db")).unwrap();
        db.busy_timeout(Duration::from_secs(10)).unwrap();
        let reply: String = commands.iter().map(|c| format!("```bash\n{c}\n```\n")).collect();
        db.execute("INSERT INTO messages (id, session_key, role, content, timestamp) VALUES ('reply', 's1', 'assistant', ?, '2026-01-01T00:00:00Z')", params![reply])
            .unwrap();
    }

    fn register(&self, passkey: &FakePasskey) {
        std::fs::write(self.root.join("anchor/person-passkeys"), passkey.entry(&self.origin()) + "\n").unwrap();
    }

    /// Where the phone's app is served: the door of the devices away from here.
    fn origin(&self) -> String {
        format!("http://localhost:{}", self.tunnel)
    }

    /// The paired phone of the owner.
    fn pair_phone(&self) {
        let db = Connection::open(self.root.join("data/topics.db")).unwrap();
        db.busy_timeout(Duration::from_secs(10)).unwrap();
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
        db.execute("INSERT INTO people (id, display_name, created_at, updated_at) VALUES ('me', 'me', ?1, ?1)", [now]).unwrap();
        db.execute("INSERT INTO installation_owners (person_id, added_at) VALUES ('me', ?1)", [now]).unwrap();
        db.execute(
            "INSERT INTO devices (id, name, token_hash, created_at, last_seen_at, person_id) VALUES ('phone', 'phone', ?1, ?2, ?2, 'me')",
            params![hex(&Sha256::digest("phone-token")), now],
        )
        .unwrap();
    }

    fn switch_on(&self) {
        std::fs::write(self.root.join("anchor/person-phone-run"), "on\n").unwrap();
    }

    /// Run through the door of the devices, with the headers of a phone and the
    /// passkey signature of the Run itself, when there is one.
    fn run_through_tunnel(&self, command: &str, signature: Option<&str>) -> (u16, Value) {
        let sent = phone_headers(self);
        let mut headers = vec![("X-Topics-Action-Origin", "interface")];
        headers.extend(sent.iter().map(|(k, v)| (*k, v.as_str())));
        headers.extend(signature.map(|s| ("X-Topics-Passkey", s)));
        self.call_on(self.tunnel, "POST", RUNS, &headers, &run_body(command))
    }

    /// Run pressed on the phone: the run's id and the question it waits on.
    fn press_run_on_phone(&self, phone: &FakePasskey, command: &str) -> (String, Value, Call) {
        let signed = passkey_header(phone, &self.origin(), RUNS, &run_body(command));
        let (status, answer) = self.run_through_tunnel(command, Some(&signed));
        assert_eq!(status, 200, "{answer}");
        let id = answer["runId"].as_str().unwrap().to_string();
        let call = self.asked();
        let run = self.run_of(|r| r["runId"] == id.as_str() && r["confirm"].is_object());
        (id, run, call)
    }

    fn confirm(&self, run: &str, extra: &[(&str, &str)], body: &Value) -> (u16, Value) {
        let phone = phone_headers(self);
        let mut headers: Vec<(&str, &str)> = vec![("X-Topics-Action-Origin", "interface")];
        headers.extend(extra.iter().copied());
        headers.extend(phone.iter().filter(|(k, _)| !extra.iter().any(|(e, _)| e == k)).map(|(k, v)| (*k, v.as_str())));
        self.call_on(self.tunnel, "POST", &format!("{RUNS}/{run}/confirm"), &headers, &body.to_string())
    }
}

fn confirmation(assertion: &Assertion, nonce: &str) -> Value {
    json!({
        "nonce": nonce,
        "credentialId": assertion.credential_id,
        "authenticatorData": assertion.authenticator_data,
        "clientDataJSON": assertion.client_data,
        "signature": assertion.signature,
    })
}

/// Nothing of a refused confirmation reaches the service.
fn nothing_arrived(call: &mut Call, why: &str) {
    call.stream.set_read_timeout(Some(Duration::from_millis(300))).unwrap();
    let got = call.stream.read(&mut [0u8; 1]);
    assert!(got.is_err(), "{why}: the service was sent something: {got:?}");
    call.stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
}

fn four_texts(stream: &mut UnixStream) -> Vec<String> {
    (0..4)
        .map(|_| {
            let (mut bytes, mut byte) = (Vec::new(), [0u8; 1]);
            while stream.read_exact(&mut byte).is_ok() && byte[0] != 0 {
                bytes.push(byte[0]);
            }
            String::from_utf8(bytes).unwrap()
        })
        .collect()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn a_phone_confirms_the_exact_command_once_with_its_passkey() {
    let server = start_for_phone("phone", &[]);
    server.with_reply(&[PHONE_COMMAND]);
    let phone = FakePasskey::new(7, "localhost");
    server.pair_phone();
    server.register(&phone);

    // Off until root says otherwise: the phone gets the window of the Mac.
    let window_from_phone = |why: &str| {
        let mut headers = vec![("X-Topics-Action-Origin", "interface")];
        let sent = phone_headers(&server);
        headers.extend(sent.iter().map(|(k, v)| (*k, v.as_str())));
        let (status, answer) = server.call_on(server.tunnel, "POST", RUNS, &headers, &run_body(PHONE_COMMAND));
        assert_eq!(status, 200, "{why}: {answer}");
        let id = answer["runId"].as_str().unwrap().to_string();
        let call = server.asked();
        assert_eq!(call.mode, "window", "{why}");
        drop(call);
        server.run_of(|r| r["runId"] == id.as_str() && r["status"] != "running");
    };
    window_from_phone("no switch");
    server.switch_on();

    // The tunnel's door listens on this computer too: any program can write
    // itself a device and dial it. Without the passkey's signature over this
    // very Run nothing is started and the service is not kept busy.
    let started = server.runs();
    let unsigned = |why: &str, signature: Option<&str>| {
        let (status, answer) = server.run_through_tunnel(PHONE_COMMAND, signature);
        assert_eq!((status, answer["code"].as_str()), (403, Some("person_only")), "{why}: {answer}");
    };
    unsigned("no signature", None);
    let of_another = passkey_header(&phone, &server.origin(), RUNS, &run_body("echo sudo from the phonf"));
    unsigned("the signature of another Run", Some(&of_another));
    let stranger = passkey_header(&FakePasskey::new(9, "localhost"), &server.origin(), RUNS, &run_body(PHONE_COMMAND));
    unsigned("another passkey", Some(&stranger));
    std::thread::sleep(Duration::from_millis(300));
    assert!(server.calls.try_recv().is_err(), "the service was called");
    assert_eq!(server.runs(), started, "a refused Run was started");

    let (id, run, mut call) = server.press_run_on_phone(&phone, PHONE_COMMAND);
    assert_eq!((call.mode.as_str(), call.command.as_str()), ("phone", PHONE_COMMAND));
    assert!(run["waitingMac"].is_null(), "{run}");
    let asked = &run["confirm"];
    let nonce = hex(&NONCE);
    assert_eq!(asked["nonce"], nonce.as_str(), "{asked}");
    assert_eq!(asked["command"], PHONE_COMMAND, "{asked}");
    assert_eq!(asked["cwd"], call.cwd.as_str(), "{asked}");
    assert_eq!(asked["credentialIds"], json!([phone.credential_id()]), "{asked}");

    // Another window sees it waits, and gets no question.
    let (_, listed) = server.call("GET", "/api/sessions/s1/command-runs?messageId=reply", &[], "");
    assert!(listed["runs"][0]["confirm"].is_null() && listed["runs"][0]["waitingPhone"] == true, "{listed}");

    let challenge = admin_challenge(&nonce, &call.cwd, PHONE_COMMAND);
    let good = confirmation(&phone.sign(&challenge, &server.origin(), VERIFIED), &nonce);
    let refused = |who: &str, extra: &[(&str, &str)], body: &Value| {
        let (status, answer) = server.confirm(&id, extra, body);
        assert_eq!(status, 403, "{who}: {answer}");
    };
    // One character of the command changed.
    let other = admin_challenge(&nonce, &call.cwd, "echo sudo from the phonf");
    refused("another command", &[], &confirmation(&phone.sign(&other, &server.origin(), VERIFIED), &nonce));
    let elsewhere = admin_challenge(&nonce, "/elsewhere", PHONE_COMMAND);
    refused("another folder", &[], &confirmation(&phone.sign(&elsewhere, &server.origin(), VERIFIED), &nonce));
    refused("another passkey", &[], &confirmation(&FakePasskey::new(9, "localhost").sign(&challenge, &server.origin(), VERIFIED), &nonce));
    refused("no user verification", &[], &confirmation(&phone.sign(&challenge, &server.origin(), 0x01), &nonce));
    refused("another origin", &[], &confirmation(&phone.sign(&challenge, "http://evil.test", VERIFIED), &nonce));
    let other_port = format!("http://localhost:{}", server.port);
    refused("another port of the same host", &[], &confirmation(&phone.sign(&challenge, &other_port, VERIFIED), &nonce));
    let framed = phone.sign_client(&challenge, &server.origin(), VERIFIED, r#","crossOrigin":true"#);
    refused("a frame of another site", &[], &confirmation(&framed, &nonce));
    refused("an agent", &[("X-Topics-Session-Token", "agent")], &good);
    refused("another window", &[("X-Topics-Run-Key", "ffffffffffffffffffffffffffffffff")], &good);
    // A guest, paired and signed in, through the door of the other devices.
    let db = Connection::open(server.root.join("data/topics.db")).unwrap();
    db.busy_timeout(Duration::from_secs(10)).unwrap();
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
    db.execute("INSERT INTO people (id, display_name, created_at, updated_at) VALUES ('visitor', 'visitor', ?1, ?1)", [now]).unwrap();
    db.execute(
        "INSERT INTO devices (id, name, token_hash, created_at, last_seen_at, person_id) VALUES ('visit', 'visit', ?1, ?2, ?2, 'visitor')",
        params![hex(&Sha256::digest("guest-token")), now],
    )
    .unwrap();
    let cookie = [("Cookie", "topics_device=guest-token"), ("X-Topics-Action-Origin", "interface"), ("X-Topics-Run-Key", KEY)];
    let (status, answer) = server.call_on(server.tunnel, "POST", &format!("{RUNS}/{id}/confirm"), &cookie, &good.to_string());
    assert_eq!(status, 403, "a guest: {answer}");
    nothing_arrived(&mut call, "refused");

    let (status, answer) = server.confirm(&id, &[], &good);
    assert_eq!(status, 200, "{answer}");
    let sent = four_texts(&mut call.stream);
    assert_eq!(sent[0], good["credentialId"].as_str().unwrap(), "{sent:?}");
    assert_eq!(sent[3], good["signature"].as_str().unwrap(), "{sent:?}");
    refused("the same signature again", &[], &good);
    nothing_arrived(&mut call, "used twice");
    call.frame(b'A', "");
    call.frame(b'O', "service ran it\n");
    call.frame(b'X', "0");
    let done = server.run_of(|r| r["runId"] == id.as_str() && r["status"] == "done");
    assert!(done["output"].as_str().unwrap().contains("service ran it"), "{done}");
    refused("after the run", &[], &good);

    // Cancel on the phone: nothing runs and the block says so.
    let (id, _, mut call) = server.press_run_on_phone(&phone, PHONE_COMMAND);
    let (status, answer) = server.confirm(&id, &[], &json!({ "nonce": nonce, "cancel": true }));
    assert_eq!(status, 200, "{answer}");
    let gone = server.run_of(|r| r["runId"] == id.as_str() && r["status"] == "cancelled");
    assert_eq!(gone["exitCode"], 77, "{gone}");
    call.stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    assert_eq!(call.stream.read(&mut [0u8; 1]).unwrap(), 0, "the server did not hang up");

    // A phone signs its Run and then the command. Everywhere else the window of the Mac: on this computer, from an app that
    // cannot sign, or for a site no passkey is registered for.
    let window = |extra: &[(&str, &str)], why: &str| {
        let id = server.press_run(PHONE_COMMAND, extra);
        let call = server.asked();
        assert_eq!(call.mode, "window", "{why}");
        server.run_of(|r| r["runId"] == id.as_str() && r["waitingMac"] == true);
        let (status, answer) = server.confirm(&id, &[], &good);
        assert_eq!(status, 403, "{why}: a signature confirmed a window run: {answer}");
        drop(call);
        server.run_of(|r| r["runId"] == id.as_str() && r["status"] != "running");
    };
    // A program of this computer is no phone, whatever its headers say: even
    // with a passkey registered on the very origin it claims, its Run is the
    // window's, and with a key of the person's it takes their signature.
    let origin = format!("http://localhost:{}", server.port);
    std::fs::write(server.root.join("anchor/person-passkeys"), phone.entry(&origin) + "\n").unwrap();
    window(&[("X-Topics-Run-Confirm", "passkey"), ("Origin", &origin)], "on this computer");
    window(&[("X-Topics-Run-Confirm", "passkey"), ("X-Forwarded-For", "100.64.0.9"), ("Origin", &origin)], "claims to be forwarded");
    server.register(&FakePasskey::new(7, "phone.example"));
    window_from_phone("no passkey for this origin");
}

#[test]
fn a_confirmation_from_a_phone_expires() {
    let server = start_for_phone("expiry", &[("TOPICS_ADMIN_CONFIRM_MS", "1500")]);
    server.with_reply(&[PHONE_COMMAND]);
    let phone = FakePasskey::new(7, "localhost");
    server.pair_phone();
    server.register(&phone);
    server.switch_on();
    let (id, _, mut call) = server.press_run_on_phone(&phone, PHONE_COMMAND);
    let nonce = hex(&NONCE);
    let signed = phone.sign(&admin_challenge(&nonce, &call.cwd, PHONE_COMMAND), &server.origin(), VERIFIED);
    std::thread::sleep(Duration::from_millis(2000));
    let (status, answer) = server.confirm(&id, &[], &confirmation(&signed, &nonce));
    assert_eq!((status, answer["code"].as_str()), (403, Some("signature_expired")), "{answer}");
    nothing_arrived(&mut call, "expired");
}

/// With the protection of the person off and no key of theirs, the rest of the
/// server takes the interface's word. The phone's door does not.
#[test]
fn a_phone_run_takes_a_real_signature_with_the_protection_off() {
    let server = start_for_phone("protection-off", &[]);
    server.with_reply(&[PHONE_COMMAND]);
    let phone = FakePasskey::new(7, "localhost");
    server.pair_phone();
    server.register(&phone);
    server.switch_on();
    std::fs::write(server.root.join("anchor/person-protection"), "off\n").unwrap();

    let (status, answer) = server.run_through_tunnel(PHONE_COMMAND, None);
    assert_eq!((status, answer["code"].as_str()), (403, Some("person_only")), "{answer}");
    std::thread::sleep(Duration::from_millis(300));
    assert!(server.calls.try_recv().is_err(), "the service was called");
    assert_eq!(server.runs(), 0, "a refused Run was started");

    let (_, _, call) = server.press_run_on_phone(&phone, PHONE_COMMAND);
    assert_eq!(call.mode, "phone");
}
