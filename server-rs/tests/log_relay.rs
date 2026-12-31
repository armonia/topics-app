//! The server outlives whoever reads its log: with the reader of its pipe gone it still
//! answers. Every line used to panic, and a request closed its connection with no answer.
//!
//! @covers RUSTSRV-32
#![cfg(unix)]

use std::io::{PipeReader, Read, Write};
use std::net::TcpStream;
use std::os::fd::AsRawFd;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

struct Server {
    child: Child,
    root: PathBuf,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// Reads the log until told to go, then drops its end of the pipe.
fn read_until(gone: Arc<AtomicBool>, mut log: PipeReader) -> std::thread::JoinHandle<String> {
    std::thread::spawn(move || {
        let (mut text, mut chunk) = (String::new(), [0_u8; 8192]);
        while !gone.load(Ordering::SeqCst) {
            let mut asked = libc::pollfd { fd: log.as_raw_fd(), events: libc::POLLIN, revents: 0 };
            if unsafe { libc::poll(&mut asked, 1, 50) } > 0 {
                match log.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => text.push_str(&String::from_utf8_lossy(&chunk[..n])),
                }
            }
        }
        text
    })
}

fn status(port: u16) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    stream.write_all(b"GET /api/topics HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").unwrap();
    let mut answer = String::new();
    let _ = stream.read_to_string(&mut answer);
    answer.lines().next().unwrap_or("no answer").to_string()
}

#[test]
fn the_server_answers_after_its_log_lost_the_reader() {
    let root = std::env::temp_dir().join(format!("log-relay-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    for dir in ["home", "topics", "data", "app", "public"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    let (log, writer) = std::io::pipe().unwrap();
    let child = Command::new(env!("CARGO_BIN_EXE_topics-server-rs"))
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("TOPICS_RUST_SOLO", "1")
        .env("TOPICS_E2E", "1")
        .env("NO_TLS", "1")
        .env("SERVER_HOST", "127.0.0.1")
        .env("PORT", "0")
        .env("HOME", root.join("home"))
        .env("TOPICS_HOME", root.join("topics"))
        .env("DATA_DIR", root.join("data"))
        .env("APP_DATA_DIR", root.join("app"))
        .env("TOPICS_PUBLIC_DIR", root.join("public"))
        .env("TOPICS_FRONT_ROOT", &root)
        .stdout(writer.try_clone().unwrap())
        .stderr(writer)
        .spawn()
        .unwrap();
    let mut server = Server { child, root };
    let gone = Arc::new(AtomicBool::new(false));
    let reader = read_until(gone.clone(), log);
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut port = 0;
    while port == 0 {
        assert!(server.child.try_wait().unwrap().is_none() && Instant::now() < deadline, "the server did not start");
        std::thread::sleep(Duration::from_millis(100));
        let state = std::fs::read(server.root.join("topics/daemon-state.json")).ok();
        let state = state.and_then(|raw| serde_json::from_slice::<serde_json::Value>(&raw).ok());
        port = state.and_then(|s| u16::try_from(s["port"].as_u64()?).ok()).unwrap_or(0);
    }
    let before = status(port);
    assert!(before.starts_with("HTTP/1.1 "), "{before}");

    std::thread::sleep(Duration::from_millis(200));
    gone.store(true, Ordering::SeqCst);
    let text = reader.join().unwrap();
    assert!(text.contains("[HTTP]"), "the lines reach the reader while it is there:\n{text}");

    for _ in 0..5 {
        assert_eq!(status(port), before);
    }
}
