//! A request whose upstream connection is dropped before any answer must be retried once, not answered 503 straight
//! away. The dropped case is not a connect error (the connection was open), so it used to skip the retry, and every
//! occurrence became a failed turn for the agent behind the proxy (card eb410d92: 147 of them on 12/12 alone).
mod common;
use common::*;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

const MARKER: &str = "drop-me-once";

/// Reads one HTTP/1 request (head plus content-length body) and returns it as text.
fn read_request(s: &mut TcpStream) -> String {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let n = s.read(&mut chunk).unwrap_or(0);
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        let text = String::from_utf8_lossy(&buf).into_owned();
        if let Some((head, body)) = text.split_once("\r\n\r\n") {
            let len = head
                .lines()
                .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                .unwrap_or(0);
            if body.len() >= len {
                return text;
            }
        }
    }
    String::from_utf8_lossy(&buf).into_owned()
}

/// An upstream that closes the first marked /v1/messages request without answering, and answers 200 to the rest.
fn flaky_upstream() -> (u16, Arc<AtomicUsize>) {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let marked = Arc::new(AtomicUsize::new(0));
    let seen = marked.clone();
    std::thread::spawn(move || {
        for s in l.incoming() {
            let Ok(mut s) = s else { continue };
            let seen = seen.clone();
            std::thread::spawn(move || {
                let req = read_request(&mut s);
                if req.contains(MARKER) && seen.fetch_add(1, Ordering::SeqCst) == 0 {
                    // the connection dies with the request on the wire: no status line, no headers
                    let _ = s.shutdown(std::net::Shutdown::Both);
                    return;
                }
                let body = r#"{"id":"msg_1","type":"message","role":"assistant","content":[{"type":"text","text":"ok"}],"model":"m","stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}"#;
                let _ = write!(s, "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
            });
        }
    });
    (port, marked)
}

#[test]
fn a_connection_dropped_before_the_answer_is_retried_once() {
    let tmp = tmp_dir("dropped-retry");
    let far = far_ms();
    let (up, marked) = flaky_upstream();
    write(&tmp.join("accounts/acct-a.json"), &creds("tok-a", Some("rt-a"), far));
    write(&tmp.join("active-credentials.json"), &creds("tok-a", Some("rt-a"), far));
    write(&tmp.join("config.json"), "{}");
    write(&tmp.join("account-state.json"), "{}");
    let port = free_port();
    let _hub = Proc(
        Command::new(env!("CARGO_BIN_EXE_hub-service"))
            .args(["--port", &port.to_string(), "--state"])
            .arg(&tmp)
            .args(["--upstream", &format!("http://127.0.0.1:{up}"), "--oauth-url", &format!("http://127.0.0.1:{up}/v1/oauth/token")])
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    wait_up(port);

    let body = format!(r#"{{"model":"m","messages":[{{"role":"user","content":"{MARKER}"}}],"max_tokens":8}}"#);
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    s.set_read_timeout(Some(std::time::Duration::from_secs(30))).ok();
    write!(s, "POST /v1/messages HTTP/1.0\r\nhost: 127.0.0.1\r\nauthorization: Bearer client\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}", body.len()).unwrap();
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).unwrap();
    let text = String::from_utf8_lossy(&raw).into_owned();
    let status: u16 = text.split_whitespace().nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);

    assert_eq!(status, 200, "the dropped request must be retried and answered: {text}");
    assert_eq!(marked.load(Ordering::SeqCst), 2, "exactly one retry after the drop");
    let log = std::fs::read_to_string(tmp.join("switchboard.log")).unwrap_or_default();
    assert!(log.contains("retrying once"), "the retry must be logged with its cause: {log}");
    let _ = std::fs::remove_dir_all(&tmp);
}
