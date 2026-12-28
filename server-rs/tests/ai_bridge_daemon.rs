//! The server's own program is the ai-bridge daemon: started with the flag it
//! listens, answers, and leaves on SIGTERM without a server around.
#![cfg(unix)]

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[test]
fn the_server_program_runs_the_daemon_under_its_flag() {
    let dir = std::env::temp_dir().join(format!("aib-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let socket = dir.join("b.sock");
    let mut daemon = Command::new(env!("CARGO_BIN_EXE_topics-server-rs"))
        .arg("--ai-bridge-daemon")
        .arg("--socket")
        .arg(&socket)
        .arg("--store-dir")
        .arg(dir.join("store"))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let until = Instant::now() + Duration::from_secs(20);
    let stream = loop {
        if let Ok(stream) = UnixStream::connect(&socket) {
            break stream;
        }
        assert!(Instant::now() < until, "the daemon never listened");
        std::thread::sleep(Duration::from_millis(50));
    };
    stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    (&stream).write_all(b"{\"type\":\"ping\"}\n").unwrap();
    let mut line = String::new();
    BufReader::new(&stream).read_line(&mut line).unwrap();
    let pid = daemon.id();
    let _ = Command::new("kill").arg(pid.to_string()).status();
    daemon.wait().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    assert!(line.contains("\"pong\""), "{line}");
}
