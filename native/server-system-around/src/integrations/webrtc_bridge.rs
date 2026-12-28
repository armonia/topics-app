//! `server/webrtc-bridge.ts`: the sidecar that carries the screen over WebRTC,
//! spoken to on a Unix socket, one JSON object per line.
//!
//! Unix only: on Windows the original's socket path does not exist either, and
//! the bridge answers "unavailable".

use std::path::{Path, PathBuf};

use md5::{Digest, Md5};
use serde_json::{json, Value};

use super::jsx::{self, Env};

/// `data_dir` is `envDataDir()`.
pub fn socket_path(env: &Env, cwd: &str, data_dir: Option<&str>) -> PathBuf {
    if let Some(path) = jsx::var(env, "TOPICS_WEBRTC_SOCKET") {
        return path.into();
    }
    let basis = match data_dir.filter(|d| !d.is_empty()) {
        Some(dir) => format!("{cwd}\0{dir}"),
        None => cwd.to_string(),
    };
    let hash: String = Md5::digest(basis.as_bytes()).iter().take(4).map(|b| format!("{b:02x}")).collect();
    format!("/tmp/topics-webrtc-{hash}.sock").into()
}

/// The sidecar binary: the variable, else the development build under `root`.
pub fn resolve_bin(env: &Env, root: &Path) -> Option<PathBuf> {
    if env.get("TOPICS_DISABLE_WEBRTC_BRIDGE").is_some_and(|v| v == "1") {
        return None;
    }
    if let Some(bin) = jsx::var(env, "TOPICS_WEBRTC_BRIDGE_BIN").map(PathBuf::from).filter(|p| p.exists()) {
        return Some(bin);
    }
    Some(root.join("desktop-tauri/webrtc-bridge/target/release/webrtc-bridge")).filter(|p| p.exists())
}

/// What the sidecar tells a peer.
#[derive(Debug, Clone, PartialEq)]
pub enum PeerEvent {
    Answer(String),
    Ice { candidate: String, sdp_mid: Value, sdp_m_line_index: Value },
    Error(String),
}

/// A line of the sidecar for a peer: `(peer, event)`.
pub fn parse_line(line: &str) -> Option<(String, PeerEvent)> {
    let msg: Value = serde_json::from_str(jsx::trim(line)).ok()?;
    let text = |key: &str, fallback: &str| match &msg[key] {
        Value::Null => fallback.to_string(),
        v => jsx::string(v),
    };
    let event = match msg["t"].as_str()? {
        "answer" => PeerEvent::Answer(text("sdp", "")),
        "ice" => PeerEvent::Ice { candidate: text("candidate", ""), sdp_mid: msg["sdpMid"].clone(), sdp_m_line_index: msg["sdpMLineIndex"].clone() },
        "error" => PeerEvent::Error(text("message", "webrtc error")),
        _ => return None,
    };
    Some((msg["peer"].as_str()?.to_string(), event))
}

/// The build stamp of a `ready` line.
pub fn ready_stamp(line: &str) -> Option<f64> {
    let msg: Value = serde_json::from_str(jsx::trim(line)).ok()?;
    (msg["t"] == "ready").then(|| match &msg["build"] {
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        Value::String(s) => jsx::trim(s).parse().unwrap_or(f64::NAN),
        _ => 0.0,
    })
}

fn line(value: Value) -> String {
    format!("{}\n", topics_server_core::js::stringify(&value))
}

pub fn offer_line(peer: &str, target: &str, sdp: &str) -> String {
    line(json!({ "t": "offer", "peer": peer, "target": target, "sdp": sdp }))
}

pub fn ice_line(peer: &str, candidate: &str, sdp_mid: &Value, index: &Value) -> String {
    line(json!({ "t": "ice", "peer": peer, "candidate": candidate, "sdpMid": sdp_mid, "sdpMLineIndex": index }))
}

pub fn close_line(peer: &str) -> String {
    line(json!({ "t": "close", "peer": peer }))
}

#[cfg(unix)]
pub use unix::Bridge;

#[cfg(unix)]
mod unix {
    use std::collections::HashMap;
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::net::UnixStream;
    use std::os::unix::process::CommandExt;
    use std::path::PathBuf;
    use std::process::{Child, Command, Stdio};
    use std::sync::{Arc, Mutex, MutexGuard};
    use std::time::{Duration, Instant};

    use serde_json::Value;

    use super::*;

    pub type Handler = Arc<dyn Fn(PeerEvent) + Send + Sync>;

    struct Peer {
        handler: Handler,
        /// Guards the answer deadline: an answer or an error settles it.
        settled: bool,
        serial: u64,
    }

    #[derive(Default)]
    struct State {
        child: Option<Child>,
        sock: Option<UnixStream>,
        /// Which connection a reader thread belongs to.
        generation: u64,
        connecting: bool,
        stale_reaped: bool,
        peers: HashMap<String, Peer>,
        last_activity: Option<Instant>,
        serial: u64,
    }

    struct Inner {
        bin: Option<PathBuf>,
        sock_path: PathBuf,
        stamp: u128,
        answer_timeout: Duration,
        state: Mutex<State>,
    }

    fn lock(inner: &Inner) -> MutexGuard<'_, State> {
        inner.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn reset(state: &mut State) {
        state.sock.take().inspect(|s| {
            let _ = s.shutdown(std::net::Shutdown::Both);
        });
        state.generation += 1;
        if let Some(mut child) = state.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    #[derive(Clone)]
    pub struct Bridge(Arc<Inner>);

    impl Bridge {
        /// The caller registers `sock_path` in the fleet (`registerFleetSocket`).
        pub fn new(bin: Option<PathBuf>, sock_path: PathBuf) -> Self {
            Self::with_answer_timeout(bin, sock_path, Duration::from_secs(9))
        }

        pub fn with_answer_timeout(bin: Option<PathBuf>, sock_path: PathBuf, answer_timeout: Duration) -> Self {
            let stamp = bin
                .as_ref()
                .and_then(|b| std::fs::metadata(b).and_then(|m| m.modified()).ok())
                .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_millis());
            let bridge = Bridge(Arc::new(Inner { bin, sock_path, stamp, answer_timeout, state: Mutex::default() }));
            if bridge.0.bin.is_some() {
                bridge.try_connect();
            }
            bridge
        }

        pub fn available(&self) -> bool {
            self.0.bin.is_some()
        }

        fn try_connect(&self) -> bool {
            let Ok(sock) = UnixStream::connect(&self.0.sock_path) else { return false };
            let Ok(reader) = sock.try_clone() else { return false };
            let generation = {
                let mut state = lock(&self.0);
                state.generation += 1;
                state.sock = Some(sock);
                state.generation
            };
            let bridge = self.clone();
            std::thread::spawn(move || bridge.read(reader, generation));
            true
        }

        fn read(&self, reader: UnixStream, generation: u64) {
            for line in BufReader::new(reader).lines().map_while(Result::ok) {
                self.on_line(&line);
            }
            let handlers: Vec<Handler> = {
                let mut state = lock(&self.0);
                if state.generation != generation {
                    return;
                }
                state.sock = None;
                state.peers.drain().map(|(_, p)| p.handler).collect()
            };
            for handler in handlers {
                handler(PeerEvent::Error("webrtc bridge disconnected".into()));
            }
        }

        fn on_line(&self, line: &str) {
            lock(&self.0).last_activity = Some(Instant::now());
            if let Some(stamp) = ready_stamp(line) {
                let mut state = lock(&self.0);
                let stale = self.0.stamp != 0 && stamp != self.0.stamp as f64;
                if !stale {
                    state.stale_reaped = false;
                } else if !state.stale_reaped {
                    // Once only: an old sidecar is better than a kill loop.
                    state.stale_reaped = true;
                    eprintln!("[webrtc] orphan sidecar of another build: replacing it");
                    reset(&mut state);
                    drop(state);
                    self.reap_orphans();
                }
                return;
            }
            let Some((peer, event)) = parse_line(line) else { return };
            let handler = {
                let mut state = lock(&self.0);
                state.peers.get_mut(&peer).map(|p| {
                    if !matches!(event, PeerEvent::Ice { .. }) {
                        p.settled = true;
                    }
                    p.handler.clone()
                })
            };
            if let Some(handler) = handler {
                handler(event);
            }
        }

        fn reap_orphans(&self) {
            let pattern = format!("webrtc-bridge --socket {}", self.0.sock_path.display());
            let _ = Command::new("pkill").args(["-f", &pattern]).stdout(Stdio::null()).stderr(Stdio::null()).status();
        }

        fn connected(&self) -> bool {
            lock(&self.0).sock.is_some()
        }

        fn ensure(&self) -> bool {
            let Some(bin) = self.0.bin.clone() else { return false };
            if self.connected() {
                return true;
            }
            if std::mem::replace(&mut lock(&self.0).connecting, true) {
                // Somebody else is starting it: wait as long as they can take.
                while lock(&self.0).connecting {
                    std::thread::sleep(Duration::from_millis(50));
                }
                return self.connected();
            }
            let ok = self.try_connect() || {
                let dead = lock(&self.0).child.as_mut().is_none_or(|c| !matches!(c.try_wait(), Ok(None)));
                if dead {
                    self.reap_orphans();
                    let log = self.0.sock_path.with_extension("log");
                    let stderr = std::fs::OpenOptions::new().create(true).append(true).open(log).map(Stdio::from).unwrap_or_else(|_| Stdio::null());
                    let child = Command::new(&bin).arg("--socket").arg(&self.0.sock_path).stdin(Stdio::null()).stdout(Stdio::null()).stderr(stderr).process_group(0).spawn();
                    lock(&self.0).child = child.ok();
                }
                (0..40).any(|_| {
                    std::thread::sleep(Duration::from_millis(100));
                    self.try_connect()
                })
            };
            lock(&self.0).connecting = false;
            ok
        }

        fn send(&self, text: &str) {
            if let Some(sock) = &mut lock(&self.0).sock {
                let _ = sock.write_all(text.as_bytes());
            }
        }

        /// Removes a peer if it is still the one of `serial`, and tells it.
        fn fail(&self, peer: &str, serial: u64, message: &str, only_unsettled: bool) -> bool {
            let handler = {
                let mut state = lock(&self.0);
                let matches = state.peers.get(peer).is_some_and(|p| p.serial == serial && !(only_unsettled && p.settled));
                matches.then(|| state.peers.remove(peer)).flatten().map(|p| p.handler)
            };
            let found = handler.is_some();
            if let Some(handler) = handler {
                handler(PeerEvent::Error(message.into()));
            }
            found
        }

        pub fn offer(&self, peer: &str, target: &str, sdp: &str, handler: Handler) {
            let serial = {
                let mut state = lock(&self.0);
                state.serial += 1;
                let serial = state.serial;
                state.peers.insert(peer.into(), Peer { handler, settled: false, serial });
                serial
            };
            let (bridge, name) = (self.clone(), peer.to_string());
            std::thread::spawn(move || {
                std::thread::sleep(bridge.0.answer_timeout);
                if bridge.fail(&name, serial, "webrtc bridge timeout", true) {
                    let mut state = lock(&bridge.0);
                    if state.peers.is_empty() && state.last_activity.is_none_or(|at| at.elapsed() >= bridge.0.answer_timeout) {
                        reset(&mut state);
                    }
                }
            });
            let (bridge, name, line) = (self.clone(), peer.to_string(), offer_line(peer, target, sdp));
            std::thread::spawn(move || {
                if bridge.ensure() {
                    bridge.send(&line);
                } else {
                    bridge.fail(&name, serial, "webrtc bridge unavailable", false);
                }
            });
        }

        pub fn ice(&self, peer: &str, candidate: &str, sdp_mid: &Value, index: &Value) {
            if lock(&self.0).peers.contains_key(peer) {
                self.send(&ice_line(peer, candidate, sdp_mid, index));
            }
        }

        pub fn close(&self, peer: &str) {
            if lock(&self.0).peers.remove(peer).is_some() {
                self.send(&close_line(peer));
            }
        }

        pub fn shutdown(&self) {
            let mut state = lock(&self.0);
            state.peers.clear();
            reset(&mut state);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_from_outside_never_panics() {
        for line in ["", "null", "[1]", "{\"t\":\"answer\"}", "{\"t\":5,\"peer\":\"p\"}"] {
            assert_eq!(parse_line(line), None);
        }
        assert_eq!(parse_line("{\"t\":\"error\",\"peer\":\"p\"}"), Some(("p".into(), PeerEvent::Error("webrtc error".into()))));
    }
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[test]
    fn the_variable_turns_the_sidecar_off_even_with_a_binary_named() {
        let here = std::env::current_exe().unwrap();
        let mut env = Env::new();
        env.insert("TOPICS_WEBRTC_BRIDGE_BIN".into(), here.to_string_lossy().into_owned());
        assert_eq!(resolve_bin(&env, Path::new("/nowhere")), Some(here));
        env.insert("TOPICS_DISABLE_WEBRTC_BRIDGE".into(), "1".into());
        assert_eq!(resolve_bin(&env, Path::new("/nowhere")), None);
    }
}
