//! `GET /api/terminal/sessions/:id/buffer`: the scrollback the PTY bridge holds.
//!
//! The bridge serves several clients and answers `buffer` only to the one that
//! asked, so a short connection of our own reads it without touching Bun's.

use std::path::Path;

use md5::{Digest, Md5};
use serde_json::{json, Value};

use crate::{Host, Reply};

/// `isPtyBridgeDisabled`: the standalone bundle answers 503, which is Bun's to say.
pub fn bridge_disabled(host: &Host) -> bool {
    host.var("TOPICS_PTY_BRIDGE_BIN").is_none()
        && ["TOPICS_DISABLE_PTY_BRIDGE", "TOPICS_EMBEDDED"].iter().any(|name| host.var(name).as_deref() == Some("1"))
}

/// `getSocketPath` of `terminal-bridge-socket.ts`.
pub fn socket_path(host: &Host) -> Option<String> {
    if let Some(path) = host.var("TOPICS_PTY_SOCKET") {
        return Some(path);
    }
    let cwd = host.cwd.to_str()?;
    let basis = match host.var("DATA_DIR").or_else(|| host.var("TOPICS_DATA_DIR")) {
        Some(data) => format!("{cwd}\0{data}"),
        None => cwd.to_string(),
    };
    let hash: String = Md5::digest(basis.as_bytes()).iter().take(4).map(|b| format!("{b:02x}")).collect();
    Some(if cfg!(windows) { format!(r"\\.\pipe\topics-pty-bridge-{hash}") } else { format!("/tmp/topics-pty-bridge-{hash}.sock") })
}

/// `agentAuthOk`: the daemon token, from the state file the running server wrote.
pub fn daemon_token_matches(state_file: &Path, authorization: Option<&str>, x_daemon_token: Option<&str>) -> bool {
    let Ok(bytes) = std::fs::read(state_file) else { return false };
    let Ok(state) = serde_json::from_slice::<Value>(&bytes) else { return false };
    let whole = state["pid"].is_number() && state["port"].is_number() && state["startedAt"].is_string();
    let Some(token) = state["token"].as_str().filter(|t| whole && t.len() == 64) else { return false };
    let bearer = authorization.and_then(bearer_of);
    [bearer, x_daemon_token].into_iter().flatten().any(|presented| same(presented.as_bytes(), token.as_bytes()))
}

/// `/^Bearer\s+([0-9a-f]{64})$/i`
fn bearer_of(header: &str) -> Option<&str> {
    let (scheme, rest) = header.split_at_checked(6)?;
    let token = rest.trim_start();
    let ok = scheme.eq_ignore_ascii_case("bearer") && token.len() < rest.len() && token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit());
    ok.then_some(token)
}

/// Constant time over equal lengths.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[cfg(unix)]
mod bridge {
    use std::io::{Read, Write};
    use std::os::unix::net::UnixStream;
    use std::time::{Duration, Instant};

    use base64::Engine;
    use serde_json::{json, Value};

    /// As long as Bun waits for the same answer (`requestBuffer`).
    const ANSWER_WITHIN: Duration = Duration::from_secs(1);
    /// The ring of a session is a few hundred KB; this only stops a runaway peer.
    const MAX_LINE: usize = 16 * 1024 * 1024;

    /// The scrollback in one line of the bridge, when that line is the answer for `id`.
    fn answer_in(line: &[u8], id: &str) -> Option<Option<String>> {
        let frame: Value = serde_json::from_slice(line).ok()?;
        if frame["type"] != "buffer" || frame["id"] != id {
            return None;
        }
        let decoded = frame["data"].as_str().and_then(|data| base64::engine::general_purpose::STANDARD.decode(data).ok());
        Some(decoded.map(|bytes| {
            // `new TextDecoder().decode`: replacement characters, and no leading BOM.
            let text = String::from_utf8_lossy(&bytes);
            text.strip_prefix('\u{feff}').unwrap_or(&text).to_string()
        }))
    }

    /// Asks the bridge at `path`. `None`: no answer, which is not an empty scrollback.
    pub(super) fn ask(path: &str, id: &str) -> Option<String> {
        let deadline = Instant::now() + ANSWER_WITHIN;
        let mut stream = UnixStream::connect(path).ok()?;
        stream.set_write_timeout(Some(ANSWER_WITHIN)).ok()?;
        stream.write_all(format!("{}\n", json!({ "type": "buffer", "id": id })).as_bytes()).ok()?;
        let mut pending: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 64 * 1024];
        loop {
            // Output of other terminals is broadcast on every connection: skip it.
            stream.set_read_timeout(Some(deadline.checked_duration_since(Instant::now())?.max(Duration::from_millis(1)))).ok()?;
            let read = stream.read(&mut chunk).ok().filter(|n| *n > 0)?;
            let from = pending.len();
            pending.extend_from_slice(&chunk[..read]);
            let mut start = 0;
            for (offset, byte) in pending.iter().enumerate().skip(from) {
                if *byte != b'\n' {
                    continue;
                }
                if let Some(answer) = answer_in(&pending[start..offset], id) {
                    return answer;
                }
                start = offset + 1;
            }
            pending.drain(..start);
            if pending.len() > MAX_LINE {
                return None;
            }
        }
    }
}

/// A named pipe has no read timeout in `std`: on Windows Bun keeps answering.
#[cfg(not(unix))]
mod bridge {
    pub(super) fn ask(_path: &str, _id: &str) -> Option<String> {
        None
    }
}

/// Blocking: at most a second on the bridge.
pub fn read(socket: &str, id: &str) -> Option<Reply> {
    let buffer = bridge::ask(socket, id)?;
    Some(Reply::json(200, &json!({ "id": id, "buffer": buffer })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host<'a>(var: &'a dyn Fn(&str) -> Option<String>) -> Host<'a> {
        Host { cwd: "/srv/app".into(), var }
    }

    #[test]
    fn the_socket_is_the_one_bun_derives() {
        let none = |_: &str| None;
        let data = |name: &str| (name == "DATA_DIR").then(|| "/srv/data".to_string());
        // `createHash('md5').update(basis).digest('hex').slice(0, 8)` in Bun.
        if cfg!(unix) {
            assert_eq!(socket_path(&host(&none)).unwrap(), "/tmp/topics-pty-bridge-8d9fbf10.sock");
            assert_eq!(socket_path(&host(&data)).unwrap(), "/tmp/topics-pty-bridge-77022687.sock");
        }
    }

    #[test]
    fn only_the_daemon_token_opens() {
        let dir = std::env::temp_dir().join(format!("s5-token-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("daemon-state.json");
        let token = "a".repeat(64);
        std::fs::write(&file, json!({ "pid": 1, "port": 2, "startedAt": "x", "token": token }).to_string()).unwrap();
        assert!(daemon_token_matches(&file, Some(&format!("bearer  {token}")), None));
        assert!(daemon_token_matches(&file, None, Some(&token)));
        assert!(!daemon_token_matches(&file, Some(&format!("Bearer{token}")), None));
        assert!(!daemon_token_matches(&file, Some("Bearer é"), Some("no")));
        assert!(!daemon_token_matches(&dir.join("missing"), None, Some(&token)));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn the_answer_is_found_among_the_output_of_others() {
        use std::io::{BufRead, BufReader, Write};
        let path = std::env::temp_dir().join(format!("s5-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let listener = std::os::unix::net::UnixListener::bind(&path).unwrap();
        let bridge = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut asked = String::new();
            BufReader::new(&stream).read_line(&mut asked).unwrap();
            // "hi" behind a BOM, after a frame of another terminal.
            (&stream).write_all(b"{\"type\":\"data\",\"id\":\"b\",\"data\":\"x\"}\n{\"type\":\"buffer\",\"id\":\"a\",\"data\":\"77u/aGk=\"}\n").unwrap();
            asked
        });
        assert_eq!(read(path.to_str().unwrap(), "a").unwrap().body, r#"{"id":"a","buffer":"hi"}"#);
        assert_eq!(bridge.join().unwrap(), "{\"type\":\"buffer\",\"id\":\"a\"}\n");
        std::fs::remove_file(&path).unwrap();
        assert_eq!(read(path.to_str().unwrap(), "a"), None);
    }
}
