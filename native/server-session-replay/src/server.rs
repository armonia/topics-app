//! The real server, on folders and a port of its own, with nothing of the person
//! who runs it: no home, no sign-in, no Keychain.

use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

const WAIT: Duration = Duration::from_secs(90);

/// The folders of one run, removed at the end.
pub struct Scratch {
    pub root: PathBuf,
    tag: String,
}

impl Scratch {
    pub fn new(name: &str) -> Result<Self, String> {
        // The same length on every run: the paths are in the prompt, and its size is what is compared.
        let tag = format!("sr-{name}-{:07}", std::process::id());
        let root = std::env::temp_dir().join(&tag);
        let _ = fs::remove_dir_all(&root);
        for dir in ["home/.claude", "home/.local/bin", "topics", "data", "app", "public", "trees"] {
            fs::create_dir_all(root.join(dir)).map_err(|e| format!("{dir}: {e}"))?;
        }
        // `/var` of macOS is a link and git answers with where it leads.
        let root = fs::canonicalize(&root).map_err(|e| e.to_string())?;
        let year_2100_ms = 4_102_444_800_000u64;
        let sign_in = json!({ "claudeAiOauth": { "accessToken": "replay", "refreshToken": "replay", "expiresAt": year_2100_ms, "scopes": ["user:inference", "user:profile"], "subscriptionType": "max" } });
        fs::write(root.join("home/.claude/.credentials.json"), sign_in.to_string()).map_err(|e| e.to_string())?;
        Ok(Self { root, tag })
    }

    fn socket(&self, kind: &str) -> PathBuf {
        PathBuf::from(format!("/tmp/{}-{kind}.sock", self.tag))
    }

    /// The environment every process of the run gets, and nothing else.
    pub fn command(&self, program: &Path, model: &str) -> Command {
        let mut command = Command::new(program);
        command.env_clear();
        let path = std::env::var_os("PATH").unwrap_or_default();
        let mut dirs = vec![self.root.join("home/.local/bin")];
        dirs.extend(std::env::split_paths(&path));
        command
            .env("PATH", std::env::join_paths(dirs).unwrap_or(path))
            .env("SHELL", "/bin/sh")
            .env("LANG", "en_US.UTF-8")
            .env("HOME", self.root.join("home"))
            .env("ANTHROPIC_BASE_URL", model)
            // Named here so that no engine looks for a sign-in on the machine.
            .env("CLAUDE_CODE_OAUTH_TOKEN", "replay")
            .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
            .env("DISABLE_AUTOUPDATER", "1");
        command
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        // The broker sees its server gone and ends with every engine it kept, removing its socket.
        let socket = self.socket("ai");
        let deadline = Instant::now() + Duration::from_secs(10);
        while socket.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        for kind in ["ai", "pty"] {
            for ext in ["sock", "pid", "log"] {
                let _ = fs::remove_file(self.socket(kind).with_extension(ext));
            }
        }
        let _ = fs::remove_dir_all(&self.root);
    }
}

pub struct Server {
    child: Child,
    port: u16,
    log: PathBuf,
    pub scratch: Scratch,
}

impl Server {
    /// `checkout`: where the server finds `runtime/bridges/ai-bridge.mjs`, the daemon that keeps the engines.
    pub fn start(program: &Path, checkout: &Path, scratch: Scratch, model: &str) -> Result<Self, String> {
        let root = &scratch.root;
        let path = root.join("server.log");
        let log = fs::File::create(&path).map_err(|e| e.to_string())?;
        let mut command = scratch.command(program, model);
        for name in ["TOPICS_TURN_HOST_BIN"] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        let child = command
            .env("TOPICS_RUST_SOLO", "1")
            .env("TOPICS_E2E", "1")
            .env("TOPICS_AUTOMATION_GATE", "off")
            .env("TOPICS_HEAVY_SLOT_PRESSURE", "off")
            .env("TOPICS_CREDENTIALS_KEYCHAIN", "0")
            .env("NO_TLS", "1")
            .env("SERVER_HOST", "127.0.0.1")
            .env("PORT", "0")
            .env("TOPICS_HOME", root.join("topics"))
            .env("DATA_DIR", root.join("data"))
            .env("APP_DATA_DIR", root.join("app"))
            .env("TOPICS_PUBLIC_DIR", root.join("public"))
            .env("TOPICS_WORKTREES_DIR", root.join("trees"))
            .env("TOPICS_FRONT_ROOT", checkout)
            .env("TOPICS_AI_BRIDGE_SOCKET", scratch.socket("ai"))
            .env("TOPICS_PTY_SOCKET", scratch.socket("pty"))
            .env("TOPICS_AI_BRIDGE_ORPHAN_GRACE_MS", "100")
            .env("TOPICS_AI_BRIDGE_MONITOR_TICK_MS", "100")
            .stdin(Stdio::null())
            .stdout(Stdio::from(log.try_clone().map_err(|e| e.to_string())?))
            .stderr(Stdio::from(log))
            .spawn()
            .map_err(|e| format!("{}: {e}", program.display()))?;
        let state = root.join("topics/daemon-state.json");
        let mut server = Self { child, port: 0, log: path, scratch };
        let deadline = Instant::now() + WAIT;
        loop {
            let written = fs::read_to_string(&state).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok());
            if let Some(port) = written.and_then(|v| v["port"].as_u64()) {
                server.port = port as u16;
                return Ok(server);
            }
            if server.child.try_wait().map_err(|e| e.to_string())?.is_some() || Instant::now() > deadline {
                return Err(format!("the server did not start:\n{}", server.log_tail()));
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    pub fn log_tail(&self) -> String {
        let log = fs::read_to_string(&self.log).unwrap_or_default();
        let lines: Vec<&str> = log.lines().collect();
        lines[lines.len().saturating_sub(40)..].join("\n")
    }

    /// The whole answer, once the server has closed it: for a chat, the end of the turn.
    pub fn ask(&self, method: &str, path: &str, body: &Value) -> Result<String, String> {
        let body = body.to_string();
        let run = || -> std::io::Result<Vec<u8>> {
            let mut stream = TcpStream::connect(("127.0.0.1", self.port))?;
            stream.set_read_timeout(Some(WAIT))?;
            write!(stream, "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len())?;
            let mut answer = Vec::new();
            stream.read_to_end(&mut answer)?;
            Ok(answer)
        };
        let answer = run().map_err(|e| format!("{method} {path}: {e}\n{}", self.log_tail()))?;
        let text = String::from_utf8_lossy(&answer).into_owned();
        if !text.split(' ').nth(1).unwrap_or_default().starts_with('2') {
            return Err(format!("{method} {path}: {}", text.chars().take(600).collect::<String>()));
        }
        Ok(text)
    }

    pub fn json(&self, method: &str, path: &str, body: Value) -> Result<Value, String> {
        let text = self.ask(method, path, &body)?;
        let found = text.find('{').and_then(|at| serde_json::Deserializer::from_str(&text[at..]).into_iter::<Value>().next()?.ok());
        Ok(found.unwrap_or_default())
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
