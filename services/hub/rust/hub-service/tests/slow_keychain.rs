//! A Keychain that hangs (a fake `security`, 30 s on every write) while the active account is being written: the service
//! keeps answering, and does not write again. Debug builds only: a release binary ignores the fake and would write to
//! the real Keychain.
#![cfg(all(target_os = "macos", debug_assertions))]
mod common;
use common::*;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::process::Command;
use std::time::{Duration, Instant};

const BODY: &str = r#"{"model":"claude-sonnet-4-5","max_tokens":8,"messages":[{"role":"user","content":"ciao"}]}"#;

fn timed(port: u16, method: &str, path: &str, body: &str) -> (Duration, String) {
    let start = Instant::now();
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(60))).unwrap();
    write!(s, "{method} {path} HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\ncontent-type: application/json\r\nauthorization: Bearer tok-a\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}", body.len()).unwrap();
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).unwrap();
    (start.elapsed(), String::from_utf8_lossy(&raw).into_owned())
}

#[test]
fn a_hung_keychain_write_holds_nobody_and_is_not_repeated() {
    let dir = tmp_dir("slow-keychain");
    write(&dir.join("state/accounts/auto-1.json"), &creds("tok-a", Some("rt-a"), far_ms()));
    write(&dir.join("state/accounts/auto-1.label"), "a@example.test");
    write(&dir.join("state/config.json"), r#"{"rotationStrategy":"sticky","usageCapHoldMin":0}"#);
    // No item to read (the night's "none"), and every write hangs.
    let (fake_security, calls) = (dir.join("security"), dir.join("security.calls"));
    write(&fake_security, &format!("#!/bin/sh\necho \"$1\" >> '{}'\ncase $1 in find-*) exit 44;; add-*) exec sleep 30;; esac\n", calls.display()));
    assert!(Command::new("chmod").arg("+x").arg(&fake_security).status().unwrap().success());
    let (_fake, fake_port) = fake_anthropic();
    let port = free_port();
    let log = std::fs::File::create(dir.join("service.log")).unwrap();
    let _service = Proc(
        Command::new(env!("CARGO_BIN_EXE_hub-service"))
            .args(["--port", &port.to_string(), "--keychain", "--state"])
            .arg(dir.join("state"))
            .args(["--upstream", &format!("http://127.0.0.1:{fake_port}"), "--oauth-url", &format!("http://127.0.0.1:{fake_port}/v1/oauth/token")])
            .env("HUB_SECURITY_BIN", &fake_security)
            .env("USAGE_HUB_DIR", &dir)
            .env("HOME", &dir)
            .stdout(log.try_clone().unwrap())
            .stderr(log)
            .spawn()
            .unwrap(),
    );
    wait_up(port);
    let writes = || std::fs::read_to_string(&calls).unwrap_or_default().lines().filter(|l| l.starts_with("add-")).count();
    let quick = |what: &str, method: &str, path: &str, body: &str| {
        let (took, answer) = timed(port, method, path, body);
        assert!(answer.starts_with("HTTP/1.1 200"), "{what}: {answer}");
        assert!(took < Duration::from_secs(1), "{what} took {took:?}");
        eprintln!("{what}: {took:?}, writes so far {}", writes());
    };
    quick("request that starts the write", "POST", "/v1/messages", BODY);
    assert_eq!(writes(), 1);
    quick("health during the write", "GET", "/health", "");
    quick("request during the write", "POST", "/v1/messages", BODY);
    std::thread::sleep(Duration::from_secs(6)); // past the 5 s cap on `security`: the write has failed
    for _ in 0..3 {
        quick("request after the failure", "POST", "/v1/messages", BODY);
        std::thread::sleep(Duration::from_millis(400));
    }
    quick("health after the failure", "GET", "/health", "");
    let said = std::fs::read_to_string(dir.join("service.log")).unwrap();
    assert_eq!(writes(), 1, "the next rounds write again:\n{said}");
    assert!(said.contains("add-generic-password failed (-1)"), "{said}");
}
