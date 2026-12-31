//! `server/services/discord-ipc.ts`: the framed protocol of the Discord
//! desktop socket, the places it can be and the handshake.

use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::jsx::{self, Env};

pub const OP_HANDSHAKE: u32 = 0;
pub const OP_FRAME: u32 = 1;
pub const OP_CLOSE: u32 = 2;

/// A frame announcing more than this is not Discord: the buffer is dropped.
/// Bun has no such cap.
const MAX_FRAME: usize = 1 << 20;

#[derive(Debug, Clone, PartialEq)]
pub struct Frame {
    pub op: u32,
    /// The JSON body when it is an object or an array, else `None`.
    pub payload: Option<Value>,
    pub raw: String,
}

pub fn encode_frame(op: u32, payload: &Value) -> Vec<u8> {
    let body = topics_server_core::js::stringify(payload).into_bytes();
    let mut out = Vec::with_capacity(8 + body.len());
    out.extend_from_slice(&op.to_le_bytes());
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(&body);
    out
}

#[derive(Default)]
pub struct Decoder(Vec<u8>);

impl Decoder {
    pub fn push(&mut self, chunk: &[u8]) -> Vec<Frame> {
        self.0.extend_from_slice(chunk);
        let mut out = Vec::new();
        while self.0.len() >= 8 {
            let word = |at: usize| u32::from_le_bytes([self.0[at], self.0[at + 1], self.0[at + 2], self.0[at + 3]]);
            let (op, len) = (word(0), word(4) as usize);
            if len > MAX_FRAME {
                self.0.clear();
                break;
            }
            if self.0.len() < 8 + len {
                break;
            }
            let raw = String::from_utf8_lossy(&self.0[8..8 + len]).into_owned();
            self.0.drain(..8 + len);
            let payload = serde_json::from_str::<Value>(&raw).ok().filter(|v| v.is_object() || v.is_array());
            out.push(Frame { op, payload, raw });
        }
        out
    }
}

/// `os` is `process.platform`; `darwin_temp` is `getconf DARWIN_USER_TEMP_DIR`.
pub fn candidates(os: &str, env: &Env, system_temp: &str, darwin_temp: Option<&str>) -> Vec<PathBuf> {
    if os == "win32" {
        return (0..10).map(|i| PathBuf::from(format!(r"\\?\pipe\discord-ipc-{i}"))).collect();
    }
    let base = ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"].iter().find_map(|k| jsx::var(env, k)).unwrap_or(system_temp);
    let mut bases = vec![base.trim_end_matches('/').to_string()];
    if os == "darwin" {
        if let Some(temp) = darwin_temp.map(|t| t.trim_end_matches('/')).filter(|t| !t.is_empty()) {
            if !bases.iter().any(|b| b == temp) {
                bases.push(temp.to_string());
            }
        }
    }
    let mut out = Vec::new();
    for base in &bases {
        for sub in ["", "snap.discord", "app/com.discordapp.Discord", ".flatpak/dev.vencord.Vesktop/xdg-run"] {
            let mut root = PathBuf::from(base);
            if !sub.is_empty() {
                root.push(sub);
            }
            out.extend((0..10).map(|i| root.join(format!("discord-ipc-{i}"))));
        }
    }
    out
}

pub fn darwin_user_temp_dir() -> Option<String> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let out = std::process::Command::new("/usr/bin/getconf").arg("DARWIN_USER_TEMP_DIR").output().ok()?;
    let text = jsx::trim(&String::from_utf8_lossy(&out.stdout)).trim_end_matches('/').to_string();
    (out.status.success() && !text.is_empty()).then_some(text)
}

pub fn existing_candidates(env: &Env) -> Vec<PathBuf> {
    let os = if cfg!(windows) { "win32" } else if cfg!(target_os = "macos") { "darwin" } else { "linux" };
    let temp = std::env::temp_dir();
    let mut all = candidates(os, env, &temp.to_string_lossy(), darwin_user_temp_dir().as_deref());
    if os != "win32" {
        all.retain(|p| p.exists());
    }
    all
}

/// One open socket: blocking reads with a deadline.
pub trait Wire: Send {
    fn send(&mut self, bytes: &[u8]) -> io::Result<()>;
    /// Bytes read, `Ok(0)` when the peer closed, `WouldBlock`/`TimedOut` when
    /// nothing came within `wait`.
    fn recv(&mut self, buf: &mut [u8], wait: Duration) -> io::Result<usize>;
}

pub type Connector = Box<dyn Fn(&PathBuf) -> io::Result<Box<dyn Wire>> + Send>;

#[cfg(unix)]
pub fn net_connector() -> Connector {
    use std::os::unix::net::UnixStream;
    struct Unix(UnixStream);
    impl Wire for Unix {
        fn send(&mut self, bytes: &[u8]) -> io::Result<()> {
            self.0.write_all(bytes)
        }
        fn recv(&mut self, buf: &mut [u8], wait: Duration) -> io::Result<usize> {
            self.0.set_read_timeout(Some(wait.max(Duration::from_millis(1))))?;
            self.0.read(buf)
        }
    }
    Box::new(|path| Ok(Box::new(Unix(UnixStream::connect(path)?)) as Box<dyn Wire>))
}

#[cfg(windows)]
pub fn net_connector() -> Connector {
    // A named pipe opened as a file has no read deadline: a thread reads it.
    struct Pipe(std::fs::File, std::sync::mpsc::Receiver<Vec<u8>>, Vec<u8>);
    impl Wire for Pipe {
        fn send(&mut self, bytes: &[u8]) -> io::Result<()> {
            self.0.write_all(bytes)
        }
        fn recv(&mut self, buf: &mut [u8], wait: Duration) -> io::Result<usize> {
            use std::sync::mpsc::RecvTimeoutError;
            if self.2.is_empty() {
                match self.1.recv_timeout(wait) {
                    Ok(chunk) => self.2 = chunk,
                    Err(RecvTimeoutError::Timeout) => return Err(io::ErrorKind::TimedOut.into()),
                    Err(RecvTimeoutError::Disconnected) => return Ok(0),
                }
            }
            let n = self.2.len().min(buf.len());
            buf[..n].copy_from_slice(&self.2[..n]);
            self.2.drain(..n);
            Ok(n)
        }
    }
    Box::new(|path| {
        let file = std::fs::OpenOptions::new().read(true).write(true).open(path)?;
        let mut reader = file.try_clone()?;
        let (send, recv) = std::sync::mpsc::channel();
        std::thread::Builder::new().name("discord-read".into()).spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 || send.send(buf[..n].to_vec()).is_err() {
                    break;
                }
            }
        }).expect("a thread starts");
        Ok(Box::new(Pipe(file, recv, Vec::new())) as Box<dyn Wire>)
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IpcError {
    /// `no_socket`, `handshake_refused`, `timeout` or `socket_error`.
    pub code: &'static str,
    pub message: String,
}

impl IpcError {
    fn new(code: &'static str, message: String) -> Self {
        IpcError { code, message }
    }
}

pub struct Connection {
    wire: Box<dyn Wire>,
    decoder: Decoder,
    pending: VecDeque<Frame>,
    pub path: PathBuf,
    /// Discord's `data.user` from the READY frame, or null.
    pub user: Value,
}

/// What has arrived since the last look.
#[derive(Debug, Default)]
pub struct Drained {
    pub frames: Vec<Frame>,
    /// Why the wire is gone, if it is: the raw CLOSE frame or `close`.
    pub closed: Option<String>,
}

impl Connection {
    pub fn send(&mut self, op: u32, payload: &Value) -> io::Result<()> {
        self.wire.send(&encode_frame(op, payload))
    }

    pub fn send_activity(&mut self, pid: u32, activity: &Value, nonce: &str) -> io::Result<()> {
        self.send(OP_FRAME, &json!({ "cmd": "SET_ACTIVITY", "args": { "pid": pid, "activity": activity }, "nonce": nonce }))
    }

    pub fn drain(&mut self, wait: Duration) -> Drained {
        let mut out = Drained { frames: self.pending.drain(..).collect(), closed: None };
        let deadline = Instant::now() + wait;
        let mut buf = [0u8; 4096];
        loop {
            match self.wire.recv(&mut buf, deadline.saturating_duration_since(Instant::now())) {
                Ok(0) => {
                    out.closed = Some("close".into());
                    break;
                }
                Ok(n) => out.frames.extend(self.decoder.push(&buf[..n])),
                Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => break,
                Err(e) => {
                    out.closed = Some(e.to_string());
                    break;
                }
            }
            if Instant::now() >= deadline {
                break;
            }
        }
        if let Some(close) = out.frames.iter().find(|f| f.op == OP_CLOSE) {
            out.closed = Some(close.raw.clone());
        }
        out
    }
}

/// `onActivityAck`: the `(application name, error)` of a SET_ACTIVITY answer.
pub fn activity_ack(frame: &Frame) -> Option<(Option<String>, Option<String>)> {
    let p = frame.payload.as_ref()?;
    if p["cmd"] != "SET_ACTIVITY" {
        return None;
    }
    if p["evt"] == "ERROR" {
        let message = p["data"]["message"].as_str().unwrap_or("SET_ACTIVITY rifiutato");
        return Some((None, Some(message.to_string())));
    }
    Some((p["data"]["name"].as_str().map(str::to_string), None))
}

fn try_one(path: &PathBuf, client_id: &str, connect: &Connector, timeout: Duration) -> Result<Connection, IpcError> {
    let at = path.display();
    let socket_error = |e: io::Error| IpcError::new("socket_error", format!("{at}: {e}"));
    let mut wire = connect(path).map_err(socket_error)?;
    wire.send(&encode_frame(OP_HANDSHAKE, &json!({ "v": 1, "client_id": client_id }))).map_err(socket_error)?;
    let deadline = Instant::now() + timeout;
    let timed_out = || IpcError::new("timeout", format!("{at}: nessun READY entro {}ms", timeout.as_millis()));
    let mut decoder = Decoder::default();
    let mut buf = [0u8; 4096];
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(timed_out());
        }
        match wire.recv(&mut buf, left) {
            Ok(0) => return Err(IpcError::new("socket_error", format!("{at}: chiuso prima del READY"))),
            Ok(n) => {
                let mut frames: VecDeque<Frame> = decoder.push(&buf[..n]).into();
                while let Some(frame) = frames.pop_front() {
                    let payload = frame.payload.clone().unwrap_or(Value::Null);
                    if frame.op == OP_FRAME && payload["evt"] == "READY" {
                        let user = payload["data"]["user"].clone();
                        return Ok(Connection { wire, decoder, pending: frames, path: path.clone(), user });
                    }
                    if frame.op == OP_CLOSE || payload["evt"] == "ERROR" {
                        return Err(IpcError::new("handshake_refused", format!("Discord ha rifiutato il collegamento: {}", jsx::head16(&frame.raw, 200))));
                    }
                }
            }
            Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => return Err(timed_out()),
            Err(e) => return Err(socket_error(e)),
        }
    }
}

/// Tries each candidate in turn; the error is the one of the last.
pub fn handshake(client_id: &str, candidates: &[PathBuf], connect: &Connector, timeout: Duration) -> Result<Connection, IpcError> {
    let mut last = IpcError::new("no_socket", "nessun socket discord-ipc-N: Discord desktop non è in esecuzione".into()); // allow-italian: the status Bun shows
    for path in candidates {
        match try_one(path, client_id, connect, timeout) {
            Ok(connection) => return Ok(connection),
            Err(error) => last = error,
        }
    }
    Err(last)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_survive_any_split_and_an_absurd_length_is_dropped() {
        let bytes = encode_frame(OP_FRAME, &json!({ "evt": "READY" }));
        let mut decoder = Decoder::default();
        assert!(decoder.push(&bytes[..3]).is_empty());
        assert_eq!(decoder.push(&bytes[3..]).len(), 1);
        assert!(decoder.push(&[1, 0, 0, 0, 0xff, 0xff, 0xff, 0x7f]).is_empty());
        assert_eq!(decoder.push(&bytes).len(), 1);
    }

    #[test]
    fn no_candidate_means_no_discord() {
        let connect: Connector = Box::new(|_| Err(io::ErrorKind::NotFound.into()));
        assert_eq!(handshake("app", &[], &connect, Duration::from_millis(10)).err().map(|e| e.code), Some("no_socket"));
        assert_eq!(handshake("app", &["/x".into()], &connect, Duration::from_millis(10)).err().map(|e| e.code), Some("socket_error"));
    }

    #[test]
    fn windows_uses_the_named_pipes() {
        assert_eq!(candidates("win32", &Env::new(), "", None)[9].to_string_lossy(), r"\\?\pipe\discord-ipc-9");
    }
}
