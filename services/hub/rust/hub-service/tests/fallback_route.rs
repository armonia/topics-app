//! With the direct way to Anthropic closed (the home router blocks the Mac), a request goes through the fallback proxy
//! and is answered; without a configured proxy it is a 503, as before.
mod common;
use common::*;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

/// A SOCKS5 proxy that is also the upstream: it accepts any destination and answers 200 itself.
fn socks_upstream() -> (u16, Arc<AtomicUsize>) {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let served = Arc::new(AtomicUsize::new(0));
    let seen = served.clone();
    std::thread::spawn(move || {
        for s in l.incoming() {
            let Ok(mut s) = s else { continue };
            let seen = seen.clone();
            std::thread::spawn(move || {
                let mut hello = [0u8; 2];
                s.read_exact(&mut hello).unwrap();
                s.read_exact(&mut vec![0u8; hello[1] as usize]).unwrap();
                s.write_all(&[5, 0]).unwrap();
                let mut req = [0u8; 4];
                s.read_exact(&mut req).unwrap();
                let addr = match req[3] {
                    1 => 4,
                    4 => 16,
                    _ => {
                        let mut n = [0u8; 1];
                        s.read_exact(&mut n).unwrap();
                        n[0] as usize
                    }
                };
                s.read_exact(&mut vec![0u8; addr + 2]).unwrap();
                s.write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0]).unwrap();
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                while !String::from_utf8_lossy(&buf).contains("max_tokens") {
                    match s.read(&mut chunk) {
                        Ok(n) if n > 0 => buf.extend_from_slice(&chunk[..n]),
                        _ => return,
                    }
                }
                seen.fetch_add(1, Ordering::SeqCst);
                let body = r#"{"id":"msg_1","type":"message","role":"assistant","content":[{"type":"text","text":"ok"}],"model":"m","stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}"#;
                let _ = write!(s, "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
            });
        }
    });
    (port, served)
}

fn start(tmp: &Path, closed: u16) -> (Proc, u16) {
    let far = far_ms();
    write(&tmp.join("accounts/acct-a.json"), &creds("tok-a", Some("rt-a"), far));
    write(&tmp.join("active-credentials.json"), &creds("tok-a", Some("rt-a"), far));
    write(&tmp.join("config.json"), "{}");
    write(&tmp.join("account-state.json"), "{}");
    let port = free_port();
    let hub = Proc(
        Command::new(env!("CARGO_BIN_EXE_hub-service"))
            .args(["--port", &port.to_string(), "--state"])
            .arg(tmp)
            .args(["--upstream", &format!("http://127.0.0.1:{closed}"), "--oauth-url", &format!("http://127.0.0.1:{closed}/v1/oauth/token")])
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    wait_up(port);
    (hub, port)
}

fn ask(port: u16) -> u16 {
    let body = r#"{"model":"m","messages":[{"role":"user","content":"fallback-marker"}],"max_tokens":8}"#;
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    s.set_read_timeout(Some(std::time::Duration::from_secs(30))).ok();
    write!(s, "POST /v1/messages HTTP/1.0\r\nhost: 127.0.0.1\r\nauthorization: Bearer client\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}", body.len()).unwrap();
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).unwrap();
    String::from_utf8_lossy(&raw).split_whitespace().nth(1).and_then(|c| c.parse().ok()).unwrap_or(0)
}

#[test]
fn a_closed_direct_way_goes_through_the_fallback_proxy() {
    let tmp = tmp_dir("fallback-on");
    let (proxy, served) = socks_upstream();
    write(&tmp.join("fallback-proxy"), &format!("socks5h://127.0.0.1:{proxy}\n"));
    let (_hub, port) = start(&tmp, free_port());
    assert_eq!(ask(port), 200);
    assert_eq!(ask(port), 200);
    assert!(served.load(Ordering::SeqCst) >= 2);
    let log = std::fs::read_to_string(tmp.join("switchboard.log")).unwrap_or_default();
    assert_eq!(log.matches("going through the fallback proxy").count(), 1, "the switch is logged once: {log}");
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn without_a_fallback_proxy_a_closed_way_is_a_503() {
    let tmp = tmp_dir("fallback-off");
    let (_hub, port) = start(&tmp, free_port());
    assert_eq!(ask(port), 503);
    let _ = std::fs::remove_dir_all(&tmp);
}
