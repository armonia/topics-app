//! The real binary without Bun, on folders of its own, for the tests that start
//! and stop it.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::Value;

pub const WAIT: Duration = Duration::from_secs(90);

pub struct Server {
    child: Option<Child>,
    pub root: PathBuf,
    /// Names this run's sockets, so that its daemons can be ended with it.
    tag: String,
    checkout: bool,
    port: u16,
    /// Added to the environment of the next start.
    pub env: Vec<(String, String)>,
}

impl Server {
    /// `checkout`: the server finds `runtime/bridges/ai-bridge.mjs`, the daemon that
    /// keeps the CLI sessions, which needs `node`.
    pub fn new(name: &str, checkout: bool) -> Self {
        let tag = format!("rr-{name}-{}", std::process::id());
        let root = std::env::temp_dir().join(&tag);
        let _ = std::fs::remove_dir_all(&root);
        for dir in ["home/.local/bin", "topics", "data", "app", "public"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        // The temp folder of macOS is a link (`/var` to `/private/var`) and git
        // answers with where it leads: a path written in the database must match.
        #[cfg(unix)]
        let root = std::fs::canonicalize(&root).unwrap();
        Self { child: None, root, tag, checkout, port: 0, env: Vec::new() }
    }

    pub fn start(&mut self) {
        let state = self.root.join("topics/daemon-state.json");
        let _ = std::fs::remove_file(&state);
        let front = if self.checkout { Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf() } else { self.root.clone() };
        let log = std::fs::OpenOptions::new().create(true).append(true).open(self.root.join("server.log")).unwrap();
        let mut command = Command::new(env!("CARGO_BIN_EXE_topics-server-rs"));
        command.env_clear();
        // Windows opens no socket in a process that was not told where the system is.
        if let Some(system) = std::env::var_os("SystemRoot") {
            command.env("SystemRoot", system);
        }
        let child = command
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
            .envs(self.env.iter().map(|(k, v)| (k, v)))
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

    #[allow(dead_code)]
    pub fn restart(&mut self, signal: &str) {
        let mut child = self.child.take().unwrap();
        assert!(Command::new("kill").args([signal, &child.id().to_string()]).status().unwrap().success());
        child.wait().unwrap();
        self.start();
    }

    #[allow(dead_code)]
    pub fn port(&self) -> u16 {
        self.port
    }

    /// The computer loses power: no signal the server could catch.
    #[allow(dead_code)]
    pub fn power_off(&mut self) {
        let mut child = self.child.take().unwrap();
        child.kill().unwrap();
        child.wait().unwrap();
    }

    /// Waits for the server to end by itself and returns its exit code.
    #[allow(dead_code)]
    pub fn wait_exit(&mut self) -> Option<i32> {
        let deadline = Instant::now() + WAIT;
        loop {
            if let Some(status) = self.child.as_mut().unwrap().try_wait().unwrap() {
                self.child = None;
                return status.code();
            }
            assert!(Instant::now() < deadline, "the server did not end:\n{}", self.log());
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    pub fn log(&self) -> String {
        std::fs::read_to_string(self.root.join("server.log")).unwrap_or_default()
    }

    pub fn open(&self, method: &str, path: &str, body: &Value) -> TcpStream {
        self.open_with(method, path, "", body)
    }

    /// `headers`: whole lines, each with its line end.
    pub fn open_with(&self, method: &str, path: &str, headers: &str, body: &Value) -> TcpStream {
        let body = body.to_string();
        let mut stream = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        stream.set_read_timeout(Some(WAIT)).unwrap();
        write!(stream, "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\n{headers}Content-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        stream
    }

    /// A command of this computer that takes no signature, with its token.
    #[allow(dead_code)]
    pub fn api_daemon(&self, path: &str, body: Value) -> Value {
        self.daemon("POST", path, body)
    }

    /// `losslessRestart` as `/__daemon/healthz` says it now.
    #[allow(dead_code)]
    pub fn lossless(&self) -> bool {
        self.daemon("GET", "/__daemon/healthz", Value::Null)["losslessRestart"].as_bool().expect("losslessRestart")
    }

    fn daemon(&self, method: &str, path: &str, body: Value) -> Value {
        // Just after a boot the state file is written a second time, with a new token.
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let state: Value = serde_json::from_str(&std::fs::read_to_string(self.root.join("topics/daemon-state.json")).unwrap()).unwrap();
            let owner = format!("Authorization: Bearer {}\r\n", state["token"].as_str().unwrap());
            let mut answer = Vec::new();
            self.open_with(method, path, &owner, &body).read_to_end(&mut answer).unwrap();
            let text = String::from_utf8_lossy(&answer);
            let status = text.split(' ').nth(1).unwrap_or_default();
            if status != "401" || Instant::now() > deadline {
                assert!(status.starts_with('2'), "{path}: {text}");
                return text.find('{').and_then(|at| serde_json::Deserializer::from_str(&text[at..]).into_iter::<Value>().next()?.ok()).unwrap_or_default();
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    pub fn api(&self, method: &str, path: &str, body: Value) -> Value {
        let mut answer = Vec::new();
        self.open(method, path, &body).read_to_end(&mut answer).unwrap();
        let text = String::from_utf8_lossy(&answer);
        let status = text.split(' ').nth(1).unwrap_or_default();
        assert!(status.starts_with('2'), "{method} {path}: {text}");
        text.find('{').and_then(|at| serde_json::Deserializer::from_str(&text[at..]).into_iter::<Value>().next()?.ok()).unwrap_or_default()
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

/// The person of this installation, as the app signs for them.
#[cfg(unix)]
#[allow(dead_code)]
pub mod person {
    use std::os::unix::fs::PermissionsExt as _;
    use std::sync::atomic::{AtomicU64, Ordering};

    use base64::Engine as _;
    use p256::ecdsa::signature::Signer as _;
    use p256::ecdsa::{Signature, SigningKey};
    use sha2::{Digest, Sha256};

    /// The person's key on the computers of these tests; any other scalar is a
    /// key nobody installed.
    pub const PERSON: u8 = 7;

    fn key(scalar: u8) -> SigningKey {
        SigningKey::from_slice(&[scalar; 32]).unwrap()
    }

    pub fn public(scalar: u8) -> String {
        let point = key(scalar).verifying_key().to_encoded_point(false);
        base64::engine::general_purpose::STANDARD.encode(&point.as_bytes()[1..])
    }

    /// Registers their public key as an administrator would: in the folder a
    /// debug build takes for the one only root writes.
    pub fn register(server: &mut super::Server) {
        let folder = server.root.join("anchor");
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join("person-key.pub");
        std::fs::write(&file, public(PERSON) + "\n").unwrap();
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
        server.env.push(("TOPICS_ADMIN_BENCH_PASSKEYS".into(), folder.to_string_lossy().into_owned()));
    }

    /// As an administrator lists the key of another computer of the person.
    pub fn trust(server: &super::Server, scalar: u8) {
        let file = server.root.join("anchor/peer-keys");
        std::fs::write(&file, public(scalar) + "\n").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
    }

    /// The header lines of a signed `POST` of `body` to `target`.
    pub fn signs(target: &str, body: &str) -> String {
        format!("X-Topics-Action-Origin: interface\r\nX-Topics-Person-Signature: {}\r\n", signature(PERSON, target, body))
    }

    /// A signed order, as a server keeps it and shows it to the other computers.
    pub fn order(scalar: u8, target: &str, body: &serde_json::Value) -> topics_server_fleet::primary::order::Order {
        let body = body.to_string();
        let signature = Some(signature(scalar, target, &body));
        topics_server_fleet::primary::order::Order { target: target.into(), body, signature, passkey: None }
    }

    fn signature(scalar: u8, target: &str, body: &str) -> String {
        static USED: AtomicU64 = AtomicU64::new(0);
        let ts = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis();
        let nonce = format!("{:032x}", ts * 1000 + u128::from(USED.fetch_add(1, Ordering::SeqCst)));
        let digest: String = Sha256::digest(body.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
        let signed: Signature = key(scalar).sign(format!("v2\nPOST\n{target}\n{digest}\n{ts}\n{nonce}").as_bytes());
        let signature = base64::engine::general_purpose::STANDARD.encode(signed.to_der().as_bytes());
        format!("{ts}.{nonce}.{signature}")
    }
}
