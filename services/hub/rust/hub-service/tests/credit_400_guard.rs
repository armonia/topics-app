//! A 400 "credit balance is too low" must never reach the client, whatever branch of the proxy produced it:
//! clients read it as a bad request and the turn dies (21/11: 183 of them reached Topics through branches that
//! logged nothing). The single exit guard turns it into the 429 with a retry-after; any other 400 passes untouched.
mod common;
use common::*;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::process::{Command, Stdio};

struct Reply {
    status: u16,
    head: String,
    body: String,
}

/// Raw HTTP/1.0 POST with an Authorization header (the shared `http` helper cannot set headers).
fn post(port: u16, token: &str) -> Reply {
    let body = r#"{"model":"m","messages":[{"role":"user","content":"x"}],"max_tokens":8}"#;
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    s.set_read_timeout(Some(std::time::Duration::from_secs(30))).ok();
    write!(s, "POST /v1/messages HTTP/1.0\r\nhost: 127.0.0.1\r\nauthorization: Bearer {token}\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}", body.len()).unwrap();
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).unwrap();
    let text = String::from_utf8_lossy(&raw).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap();
    Reply { status: head.split_whitespace().nth(1).unwrap().parse().unwrap(), head: head.to_lowercase(), body: body.to_string() }
}

/// A service with the proxy switched off: every request takes the "proxy-disabled" passthrough branch, the one
/// that forwards the caller's own token and gives back whatever Anthropic answered.
fn rig(name: &str) -> (u16, std::path::PathBuf, Vec<Proc>) {
    let tmp = tmp_dir(name);
    let (f, fake) = fake_anthropic();
    write(&tmp.join("config.json"), r#"{"proxyEnabled":false}"#);
    write(&tmp.join("account-state.json"), "{}");
    let port = free_port();
    let s = Proc(
        Command::new(env!("CARGO_BIN_EXE_hub-service"))
            .args(["--port", &port.to_string(), "--state"])
            .arg(&tmp)
            .args(["--upstream", &format!("http://127.0.0.1:{fake}"), "--oauth-url", &format!("http://127.0.0.1:{fake}/v1/oauth/token")])
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    wait_up(port);
    (port, tmp, vec![f, s])
}

#[test]
fn credit_400_from_a_passthrough_branch_becomes_a_429_with_retry_after() {
    let (port, tmp, _procs) = rig("credit-guard-a");
    let r = post(port, "tok-nocredit");
    assert_eq!(r.status, 429, "the client must get a quota it can wait out: {} {}", r.status, r.body);
    assert!(r.head.contains("retry-after:"), "retry-after is missing: {}", r.head);
    assert!(r.body.contains("rate_limit_error"), "{}", r.body);
    assert!(!r.body.to_lowercase().contains("credit balance"), "{}", r.body);
    let log = std::fs::read_to_string(tmp.join("activity-log.json")).unwrap_or_default();
    assert!(log.contains("credit-400-to-429") && log.contains("passthrough:proxy-disabled"), "the conversion must say which branch it came from: {log}");
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn a_400_that_is_not_about_credit_passes_unchanged() {
    let (port, tmp, _procs) = rig("credit-guard-b");
    let r = post(port, "tok-badreq");
    assert_eq!(r.status, 400, "{} {}", r.status, r.body);
    assert!(r.body.contains("messages: field required"), "{}", r.body);
    let _ = std::fs::remove_dir_all(&tmp);
}
